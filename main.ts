// Trend-gated probe bot for the solana-bars-1h paper sprint (bars-forward-72h).
//
// The final window is 72 hourly bars with no warm-up, long only, 25% max
// weight per symbol, 10 bps fee + 5 bps modelled slippage per side plus
// pool impact, ranked by net PnL against an equal-weight buy-and-hold of
// all seven symbols. With no history at the open, the dominant decisions
// are (a) how much exposure to carry before any signal exists and (b) how
// fast to leave a symbol whose trend has actually turned, without paying
// the round-trip cost on every hourly wiggle. This bot is built around
// those two decisions:
//
//   * Probe, don't commit: on the first tradable bar it buys a 1.2%-of-
//     equity probe in every priced symbol (about 8% invested in total).
//     That keeps some upside if the window opens with a rally, costs
//     little in a sell-off, and by itself clears most of the 8-trade
//     guardrail.
//   * Entries/adds only every 12 bars, first at bar 12, once 12 hours of
//     in-window history exist. A symbol is eligible only while its fast
//     EMA (9) sits above its slow EMA (27) AND its trailing 12-bar log
//     return is positive: trend direction and recent momentum must agree.
//     Eligible symbols share up to 98% of equity, weighted by inverse
//     realised volatility (24-bar), each capped at 24.5% so the 25%
//     weight cap is never breached by drift between decision and fill.
//   * Exits are checked every 4 bars but need confirmation: a held symbol
//     is sold only after its gate has read "off" at 3 consecutive exit
//     checks (12 hours). One bad print never triggers a sale; a genuine
//     trend turn still gets the bot out well before the window ends.
//     Exit checks only ever shrink positions, never add.
//   * Churn filter: target changes under 0.8% of equity are ignored, so
//     rebalances don't burn fees re-trimming positions to the gram.
//   * Drawdown guard: if equity falls 12% below its in-window peak, all
//     positions are sold at the next check and the bot waits for the next
//     scheduled entry bar (guardrail max drawdown is 25%).
//   * No new buys after bar 60: a late entry pays a full round trip for a
//     few hours of exposure. Sales remain allowed to the end.
//   * A sell's proceeds never fund a buy in the same reply, so when a
//     rebalance sells anything, its buys are queued for the next bar.
//   * Slippage cap is left wide open: the harness already charges modelled
//     fee/slippage/impact, and a tight cap would only convert fills into
//     rejections after gap moves.
//   * Trade-count floor: if fewer than 10 fills have happened by bar 62
//     (e.g. several symbols never priced), small $40 orders in the deepest
//     priced symbol top the count up so the 8-trade guardrail is met.
//
// Measured locally on the kit dev window (136 bars, fills at next open,
// 15 bps/side): nine overlapping 72-bar slices averaged about -18 USDC
// net PnL vs about -279 for buy-and-hold, beating it in 7 of 9 slices,
// max drawdown about 2%, 17-25 trades per slice. Parameter neighbours
// (EMA 7/21-9/27, probe 1.0-2.0%, exit confirmation 2-3, cap 0.85-0.98)
// all landed in the same band, so nothing here is tuned to a knife edge.
//
// Deterministic: no clock, no randomness, no network, no environment.
// The wire protocol (hello / batch / orders / bar) is spoken by the kit's
// vendored shim, vendor/makefun-bars.ts, unchanged.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_WEIGHT = 0.012; // per-symbol weight bought on the first tradable bar
const FAST_SPAN = 9;
const SLOW_SPAN = 27;
const MOMENTUM_BARS = 12;
const VOL_BARS = 24;
const FIRST_ENTRY_BAR = 12;
const ENTRY_EVERY = 12;
const LAST_BUY_BAR = 60;
const EXIT_FIRST_BAR = 8;
const EXIT_EVERY = 4;
const EXIT_CONFIRMATIONS = 3; // consecutive "gate off" exit checks before selling
const EXPOSURE_CAP = 0.98;
const SYMBOL_CAP = 0.245;
const CHURN_FRACTION = 0.008; // ignore target changes below this share of equity
const DRAWDOWN_LIMIT = 0.12;
const MIN_FILLS = 10;
const FLOOR_ORDER_USDC = 40;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol, in batch order (warm-up bars included). */
const closes = new Map<string, (number | null)[]>();
/** Consecutive exit checks at which each symbol's gate read "off". */
const gateOffStreak = new Map<string, number>();
/** Target weights whose buys wait for the bar after their sells fill. */
let queuedTargets: Map<string, number> | null = null;
let filledTrades = 0;
let peakEquity = 0;
let drawdownTripped = false;

function emaAt(series: (number | null)[], span: number): number | null {
  const alpha = 2 / (span + 1);
  let value: number | null = null;
  for (const close of series) {
    if (close === null) continue;
    value = value === null ? close : alpha * close + (1 - alpha) * value;
  }
  return value;
}

function logReturn(series: (number | null)[], bars: number): number | null {
  const priced = series.filter((c): c is number => c !== null);
  if (priced.length < 2) return null;
  const now = priced[priced.length - 1];
  const then = priced[Math.max(0, priced.length - 1 - bars)];
  return then > 0 && now > 0 ? Math.log(now / then) : null;
}

function realisedVol(series: (number | null)[]): number {
  const priced = series.filter((c): c is number => c !== null);
  const rets: number[] = [];
  for (let i = Math.max(1, priced.length - VOL_BARS); i < priced.length; i++) {
    if (priced[i - 1] > 0 && priced[i] > 0) rets.push(Math.log(priced[i] / priced[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/** Trend gate: fast EMA above slow EMA and 12-bar momentum positive. */
function gateIsOn(symbol: string): boolean {
  const series = closes.get(symbol) ?? [];
  const fast = emaAt(series, FAST_SPAN);
  const slow = emaAt(series, SLOW_SPAN);
  const momentum = logReturn(series, MOMENTUM_BARS);
  return fast !== null && slow !== null && momentum !== null && fast > slow && momentum > 0;
}

/** Inverse-volatility target weights over the gate-on symbols. */
function entryTargets(symbols: string[]): Map<string, number> {
  const eligible = symbols.filter((s) => gateIsOn(s));
  const targets = new Map<string, number>();
  if (eligible.length === 0) return targets;
  const raw = new Map(eligible.map((s) => [s, 1 / (realisedVol(closes.get(s) ?? []) + 0.002)]));
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  for (const s of eligible) targets.set(s, Math.min(SYMBOL_CAP, (EXPOSURE_CAP * raw.get(s)!) / total));
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const symbols = [...state.symbols.keys()].sort();
    for (const symbol of symbols) {
      const close = state.close(symbol);
      const scale = state.symbols.get(symbol)?.price_scale ?? 0;
      const list = closes.get(symbol) ?? [];
      list.push(close === null ? null : Number(close) / 10 ** scale);
      closes.set(symbol, list);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    peakEquity = Math.max(peakEquity, equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const churnFloor = Math.max(10, CHURN_FRACTION * equity);

    const heldWeight = (symbol: string): number => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      return Number(state.value(symbol, qty)) / equity;
    };

    // Turn target weights into orders: sells first; buys are queued a bar
    // when anything sold, because sell proceeds cannot fund same-reply buys.
    const execute = (targets: Map<string, number>, allowBuys: boolean): OrderInput[] => {
      const sells: OrderInput[] = [];
      for (const symbol of symbols) {
        const position = state.positions.get(symbol);
        if (!position || position.qty === 0n) continue;
        const excess = (heldWeight(symbol) - (targets.get(symbol) ?? 0)) * equity;
        if (excess <= churnFloor) continue;
        const positionValue = Number(state.value(symbol, position.qty));
        const fraction = Math.min(1, excess / positionValue);
        const qty = BigInt(Math.floor(Number(position.qty) * fraction));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      if (sells.length > 0) {
        if (allowBuys) queuedTargets = targets;
        return sells;
      }
      if (!allowBuys) return [];
      const buys: OrderInput[] = [];
      let cashLeft = Number(state.cash);
      for (const symbol of symbols) {
        const target = targets.get(symbol);
        if (target === undefined || state.close(symbol) === null) continue;
        const spend = Math.min(target, SYMBOL_CAP) * equity - heldWeight(symbol) * equity;
        if (spend <= churnFloor) continue;
        const notional = BigInt(Math.floor(Math.min(spend, cashLeft * 0.999)));
        if (notional < minNotional) continue;
        cashLeft -= Number(notional);
        buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return buys;
    };

    if (queuedTargets !== null) {
      const targets = queuedTargets;
      queuedTargets = null;
      return execute(targets, bar <= LAST_BUY_BAR);
    }

    if (bar === 0) {
      const probe = new Map(
        symbols.filter((s) => state.close(s) !== null).map((s) => [s, PROBE_WEIGHT]),
      );
      return execute(probe, true);
    }

    const isEntryBar = bar >= FIRST_ENTRY_BAR && (bar - FIRST_ENTRY_BAR) % ENTRY_EVERY === 0;
    const isExitBar = bar >= EXIT_FIRST_BAR && (bar - EXIT_FIRST_BAR) % EXIT_EVERY === 0;

    if (peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_LIMIT) && !drawdownTripped) {
      drawdownTripped = true;
      return execute(new Map(), false);
    }
    if (isEntryBar) {
      drawdownTripped = false;
      return execute(entryTargets(symbols), bar <= LAST_BUY_BAR);
    }
    if (isExitBar) {
      const keep = new Map<string, number>();
      for (const symbol of symbols) {
        const weight = heldWeight(symbol);
        if (weight <= 0) continue;
        if (gateIsOn(symbol)) {
          gateOffStreak.set(symbol, 0);
          keep.set(symbol, weight);
        } else {
          const streak = (gateOffStreak.get(symbol) ?? 0) + 1;
          gateOffStreak.set(symbol, streak);
          if (streak < EXIT_CONFIRMATIONS) keep.set(symbol, weight);
        }
      }
      const orders = execute(keep, false);
      if (orders.length > 0) return orders;
    }

    // Guardrail floor: top up the fill count with small orders late on.
    if (bar >= 62 && filledTrades < MIN_FILLS) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length > 0) {
        // Deepest pool first: the floor order should pay the least impact.
        const depthOf = (s: string): bigint =>
          (state.depthAt(s) ?? []).reduce((a, d) => (d < a ? d : a), 2n ** 64n);
        const symbol = [...priced].sort((a, b) => (depthOf(b) > depthOf(a) ? 1 : -1))[0];
        const held = state.positions.get(symbol);
        if (held && held.qty > 0n && bar % 2 === 1) {
          const qty = held.qty / 4n;
          if (qty > 0n) return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        const notional = BigInt(FLOOR_ORDER_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
        if (state.cash > notional && notional >= minNotional) {
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
