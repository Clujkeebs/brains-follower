import type { Direction, EquityPoint, PositionRow, Stats, TakeProfit } from './types';

/** Pure trading math shared by the follower worker and the tests. */

export interface SizeInput {
  /** Free cash in the account (quote currency). Default: one trade uses the whole amount. */
  cash: number;
  entryPrice: number;
  stopLoss: number;
  direction: Direction;
  feePct?: number;
  /** Percent of free cash to use (1-100). Default 100 = all free cash. */
  positionSizePct?: number;
  /** Max % of free cash that may be lost at the stop (0.1-100). Default 100 = no extra cap. */
  riskCapPct?: number;
  /** Leverage for the trade: 1 = cash only, 2-20 = Kraken spot margin. Default 1. */
  leverage?: number;
}

export interface SizeResult {
  ok: boolean;
  reason?: string;
  qty: number;
  notional: number;
  margin: number;
  leverageUsed: number;
  riskAmount: number;
  riskPerUnit: number;
  entryFee: number;
  /** Price at which Kraken would liquidate the margin position (approximate). Undefined at 1x. */
  liquidationPrice?: number;
}

/** Highest leverage the desk accepts (Kraken spot margin tops out at 20x on BTC/USD). */
export const MAX_LEVERAGE = 20;
/** A stop must sit inside this share of the liquidation distance, leaving room for fees and slippage. */
export const LIQUIDATION_BUFFER = 0.9;

/**
 * Highest leverage, up to the pair maximum and the desk limit, that keeps the stop loss before
 * the liquidation price. At 10x a 10% adverse move wipes the margin, so a 9% stop only gets 10x
 * with buffer; a 2% stop can use the full 20x.
 */
export function maxLeverageForStop(pairMax: number, cap: number, entryPrice: number, stopLoss: number): number {
  const pm = Number.isFinite(pairMax) ? Math.floor(pairMax) : 1;
  const cp = Number.isFinite(cap) ? Math.floor(cap) : 1;
  const hi = Math.max(1, Math.min(pm, cp, MAX_LEVERAGE));
  const dist = Math.abs(entryPrice - stopLoss);
  if (!(entryPrice > 0) || !(dist > 0)) return 1;
  const byStop = Math.floor((entryPrice / dist) * LIQUIDATION_BUFFER);
  return Math.max(1, Math.min(hi, byStop));
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function round(n: number, dp = 8): number {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/**
 * Split 100% of a position across N take-profit targets.
 * weights = [50, 30] gives: 1 TP -> 100; 2 TPs -> 50/50; 3 TPs -> 50/30/20; 4 TPs -> 50/30/10/10.
 * The last target always closes whatever is left.
 */
export function allocateTakeProfits(n: number, weights: number[]): number[] {
  if (n <= 0) return [];
  if (n === 1) return [100];
  const clean = weights.filter((w) => Number.isFinite(w) && w > 0);
  const lead = Math.min(n - 1, clean.length);
  const leadSum = clean.slice(0, lead).reduce((a, b) => a + b, 0);
  if (lead === 0 || leadSum >= 100) {
    // No usable weights: equal split.
    const each = round(100 / n, 4);
    const out = new Array(n).fill(each);
    out[n - 1] = round(100 - each * (n - 1), 4);
    return out;
  }
  const out: number[] = [];
  for (let i = 0; i < lead; i++) out.push(round(clean[i], 4));
  const restCount = n - lead;
  const restEach = round((100 - leadSum) / restCount, 4);
  for (let i = 0; i < restCount; i++) out.push(restEach);
  out[n - 1] = round(100 - out.slice(0, n - 1).reduce((a, b) => a + b, 0), 4);
  return out;
}

/**
 * Position sizing with the maximum leverage Kraken allows for the trade:
 *   L          = leverage (1 = cash only, 2-20 = Kraken spot margin; shorts need L >= 2)
 *   budget     = cash * positionSizePct / 100   (default 100% = all free cash)
 *   margin     = budget / (1 + fee * L)         (the fee is charged on the full notional)
 *   notional   = margin * L                     (what the position controls)
 *   qty        = notional / entry
 *   riskAmount = qty * |entry - stop|           (what is lost if the stop is hit)
 * Optional risk cap: if riskCapPct < 100 and the stop risk would be more than that percent
 * of the free cash, the quantity is scaled down so the loss at the stop stays inside the cap.
 * A stop beyond the liquidation distance is refused: the position would be liquidated first.
 */
export function sizePosition(input: SizeInput): SizeResult {
  const L = clamp(Math.floor(Number.isFinite(input.leverage) ? (input.leverage as number) : 1), 1, MAX_LEVERAGE);
  const fail = (reason: string): SizeResult => ({
    ok: false,
    reason,
    qty: 0,
    notional: 0,
    margin: 0,
    leverageUsed: L,
    riskAmount: 0,
    riskPerUnit: 0,
    entryFee: 0,
  });
  const { cash, entryPrice, stopLoss, direction } = input;
  if (direction !== 'long' && direction !== 'short') return fail('Direction must be long or short');
  if (direction === 'short' && L < 2) return fail('Short trades need margin (leverage 2x or more). No short was opened.');
  if (!Number.isFinite(cash) || cash <= 0) return fail('No free cash for this trade');
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return fail('Entry price is not valid');
  if (!Number.isFinite(stopLoss) || stopLoss <= 0) return fail('Stop loss is not valid');
  if (direction === 'long' && stopLoss >= entryPrice) return fail('Stop loss must be below the long entry');
  if (direction === 'short' && stopLoss <= entryPrice) return fail('Stop loss must be above the short entry');
  const riskPerUnit = Math.abs(entryPrice - stopLoss);
  if (L > 1 && riskPerUnit >= entryPrice / L) {
    return fail(`Stop loss is too far for ${L}x leverage: liquidation would come first. Use a closer stop or less leverage.`);
  }

  const feePct = Math.max(0, input.feePct ?? 0);
  const sizePct = clamp(Number.isFinite(input.positionSizePct) ? (input.positionSizePct as number) : 100, 1, 100);
  const capPct = clamp(Number.isFinite(input.riskCapPct) ? (input.riskCapPct as number) : 100, 0.1, 100);
  const budget = (cash * sizePct) / 100;
  let margin = budget / (1 + (feePct / 100) * L);
  let notional = margin * L;
  let qty = notional / entryPrice;
  if (capPct < 100) {
    // Use no more cash than needed for the risk cap, but never more than the budget.
    const maxRisk = (cash * capPct) / 100;
    if (qty * riskPerUnit > maxRisk) {
      qty = maxRisk / riskPerUnit;
      notional = qty * entryPrice;
      margin = notional / L;
    }
  }
  if (!Number.isFinite(qty) || qty <= 0) return fail('Computed quantity is zero');
  return {
    ok: true,
    qty,
    notional,
    margin,
    leverageUsed: L,
    riskAmount: qty * riskPerUnit,
    riskPerUnit,
    entryFee: (notional * feePct) / 100,
    ...(L > 1 ? { liquidationPrice: round(direction === 'long' ? entryPrice * (1 - 1 / L) : entryPrice * (1 + 1 / L), 8) } : {}),
  };
}

export function pnlForQty(direction: Direction, entry: number, exit: number, qty: number): number {
  return (direction === 'long' ? exit - entry : entry - exit) * qty;
}

export function feeFor(notional: number, feePct: number): number {
  return (Math.abs(notional) * feePct) / 100;
}

export interface Candle {
  /** Open time, ms epoch. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface PositionLike {
  direction: Direction;
  entryPrice: number;
  stopLoss: number;
  qty: number;
  initialQty: number;
  takeProfits: TakeProfit[];
  realizedPnl: number;
  fees: number;
  initialRisk: number;
}

export interface FillEvent {
  type: 'tp' | 'sl';
  price: number;
  qty: number;
  pnl: number;
  fee: number;
  tpIndex?: number;
  ts: number;
}

/**
 * Evaluate one 1-minute candle against an open position.
 * Safety rule: if a candle touches both the stop and a target, the stop is assumed first.
 * Fills beyond a level (gap through the level at the candle open) use the better/worse open price.
 */
export function evaluateCandle(pos: PositionLike, candle: Candle, feePct: number): FillEvent[] {
  const events: FillEvent[] = [];
  const long = pos.direction === 'long';
  let remaining = pos.qty;
  if (remaining <= 0) return events;

  // 1) Stop loss first (conservative).
  const slTouched = long ? candle.low <= pos.stopLoss : candle.high >= pos.stopLoss;
  if (slTouched) {
    const fill = long ? Math.min(pos.stopLoss, candle.open) : Math.max(pos.stopLoss, candle.open);
    const pnl = pnlForQty(pos.direction, pos.entryPrice, fill, remaining);
    const fee = feeFor(fill * remaining, feePct);
    events.push({ type: 'sl', price: fill, qty: remaining, pnl: pnl - fee, fee, ts: candle.time + 60_000 });
    remaining = 0;
    pos.qty = 0;
  }

  // 2) Targets nearest to farthest.
  if (remaining > 0) {
    for (let i = 0; i < pos.takeProfits.length && remaining > 0; i++) {
      const tp = pos.takeProfits[i];
      if (tp.hitAt) continue;
      const touched = long ? candle.high >= tp.price : candle.low <= tp.price;
      if (!touched) continue;
      const fill = long ? Math.max(tp.price, candle.open) : Math.min(tp.price, candle.open);
      const isLastOpenTarget = pos.takeProfits.slice(i + 1).every((t) => !!t.hitAt);
      let qty = isLastOpenTarget ? remaining : (pos.initialQty * tp.allocation) / 100;
      qty = Math.min(qty, remaining);
      if (qty <= 0) continue;
      const pnl = pnlForQty(pos.direction, pos.entryPrice, fill, qty);
      const fee = feeFor(fill * qty, feePct);
      const ts = candle.time + 60_000;
      tp.hitAt = new Date(ts).toISOString();
      tp.hitPrice = fill;
      remaining = round(remaining - qty, 12);
      events.push({ type: 'tp', price: fill, qty, pnl: pnl - fee, fee, tpIndex: i, ts });
    }
    // Dust: if a fraction is left and no targets remain, keep it open only if above dust threshold.
    if (remaining > 0 && pos.takeProfits.every((t) => !!t.hitAt)) {
      // Should not happen because the last target closes everything, but close dust defensively.
      remaining = 0;
    }
    pos.qty = remaining;
  }

  for (const e of events) {
    pos.realizedPnl += e.pnl;
    pos.fees += e.fee;
  }
  return events;
}

/** Distance progress (0..1) from entry to the first target, for the UI. */
export function targetProgress(pos: Pick<PositionRow, 'direction' | 'entry_price' | 'stop_loss' | 'take_profits' | 'current_price' | 'status'>): number | null {
  if (pos.entry_price === null || pos.current_price === null || pos.take_profits.length === 0) return null;
  const firstOpen = pos.take_profits.find((t) => !t.hitAt) ?? pos.take_profits[pos.take_profits.length - 1];
  const span = Math.abs(firstOpen.price - pos.entry_price);
  if (span <= 0) return null;
  const moved = pos.direction === 'long' ? pos.current_price - pos.entry_price : pos.entry_price - pos.current_price;
  return clamp(moved / span, -1, 1.5);
}

export interface TradeLike {
  status: string;
  mode: string;
  realized_pnl: number;
  risk_amount: number;
  closed_at: string | null;
  fees: number;
}

export function computeStats(rows: TradeLike[], startingEquity: number, accountEquity?: number): Omit<Stats, 'unrealizedPnl' | 'openCount' | 'pendingCount'> {
  const closed = rows.filter((r) => r.status === 'closed');
  const realized = closed.reduce((a, r) => a + r.realized_pnl, 0);
  const feesPaid = closed.reduce((a, r) => a + r.fees, 0);
  const wins = closed.filter((r) => r.realized_pnl > 0).length;
  const losses = closed.filter((r) => r.realized_pnl < 0).length;
  const grossWin = closed.filter((r) => r.realized_pnl > 0).reduce((a, r) => a + r.realized_pnl, 0);
  const grossLoss = Math.abs(closed.filter((r) => r.realized_pnl < 0).reduce((a, r) => a + r.realized_pnl, 0));
  const rMultiples = closed.map((r) => (r.risk_amount > 0 ? r.realized_pnl / r.risk_amount : 0));
  const totalR = rMultiples.length ? rMultiples.reduce((a, b) => a + b, 0) : null;
  const equity = accountEquity ?? startingEquity + realized;
  return {
    equity: round(equity, 4),
    startingEquity,
    totalPnl: round(realized, 4),
    totalPnlPct: startingEquity > 0 ? round((realized / startingEquity) * 100, 2) : 0,
    realizedPnl: round(realized, 4),
    feesPaid: round(feesPaid, 4),
    closedTrades: closed.length,
    wins,
    losses,
    winRate: closed.length ? round((wins / closed.length) * 100, 1) : null,
    avgR: totalR !== null ? round(totalR / rMultiples.length, 2) : null,
    totalR: totalR !== null ? round(totalR, 2) : null,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? null : null,
  };
}

export function buildEquityCurve(rows: TradeLike[], startingEquity: number): EquityPoint[] {
  const closed = rows
    .filter((r) => r.status === 'closed' && r.closed_at)
    .sort((a, b) => (a.closed_at! < b.closed_at! ? -1 : 1));
  const curve: EquityPoint[] = [{ ts: closed[0]?.closed_at ?? new Date(0).toISOString(), equity: startingEquity, label: 'Start' }];
  let equity = startingEquity;
  for (const r of closed) {
    equity += r.realized_pnl;
    curve.push({ ts: r.closed_at!, equity: round(equity, 4), label: '' });
  }
  return curve;
}

/** Key used to avoid stacking the same signal twice (he reposts identical signals often). */
export function duplicateKey(pair: string, direction: string, stopLoss: number): string {
  return `${pair.toUpperCase()}:${direction}:${stopLoss}`;
}
