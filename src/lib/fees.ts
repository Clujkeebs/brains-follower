// Perp fee simulator. Margin x leverage = notional, and every fee is charged on the notional:
//   - entry: maker fee for a limit entry, taker fee for a market entry
//   - exit: always taker (a market close)
//   - slippage: the fill is worse than the shown price on market orders
//   - funding: paid (or received) on the notional every 8 hours while the trade is open
// The simulator never trades. Paper trades use the same slippage helper and maker fee.

import { round } from './engine';

export type FeeSide = 'long' | 'short';
export type FeeOrderType = 'market' | 'limit';
export type FillPhase = 'entry' | 'exit';

/** Worst fill price for a paper market order. Entry: long pays more, short sells lower. Exit: the reverse. */
export function worseFill(price: number, side: FeeSide, slippageBps: number, phase: FillPhase = 'entry'): number {
  const s = Math.max(0, Math.min(500, Number(slippageBps) || 0)) / 10_000;
  if (!(price > 0) || s === 0) return price;
  const up = (side === 'long') === (phase === 'entry');
  return round(price * (up ? 1 + s : 1 - s), 8);
}

export interface FeeSimInput {
  side: FeeSide;
  /** Cash used as margin (USD). */
  margin: number;
  /** Leverage on the position (1 = no leverage). */
  leverage: number;
  /** Price when the position opens. */
  entry: number;
  /** Price when the position closes. */
  exit: number;
  /** Taker fee in percent per side. */
  feePct: number;
  /** Maker fee in percent per side (limit entry). Defaults to feePct. */
  makerFeePct?: number;
  orderType?: FeeOrderType;
  /** Worse fill on market orders, in basis points (0.01% = 1 bps). */
  slippageBps?: number;
  /** Funding per 8 hours in percent of notional. Positive = longs pay, shorts receive. */
  fundingRatePct8h?: number;
  /** Hours the position is held (for funding). */
  holdHours?: number;
}

export interface FeeSimResult {
  ok: boolean;
  error?: string;
  side: FeeSide;
  leverage: number;
  margin: number;
  notional: number;
  qty: number;
  entry: number;
  exit: number;
  entryFill: number;
  exitFill: number;
  entryFeePct: number;
  exitFeePct: number;
  entryFee: number;
  exitFee: number;
  feesTotal: number;
  slippageCost: number;
  fundingCost: number;
  grossPnl: number;
  netPnl: number;
  /** Net result as a percent of the margin (return on equity). */
  netPnlPct: number;
  /** Price where the trade, after fees and funding, makes zero (before exit slippage). */
  breakevenPrice: number;
  /** Favorable move to the breakeven price, in percent of the entry price. */
  breakevenMovePct: number;
  /** Rough liquidation price with isolated margin (before fees). Null at 1x. */
  liquidationPrice: number | null;
}

/**
 * Simulate the full cost and result of one leveraged (perp style) trade.
 * Never throws: bad input returns { ok: false, error }.
 */
export function simulateFees(input: Partial<FeeSimInput>): FeeSimResult {
  const side: FeeSide = input.side === 'short' ? 'short' : 'long';
  const margin = Number(input.margin);
  const entry = Number(input.entry);
  const exit = Number(input.exit);
  const feePct = Number(input.feePct);
  const makerFeePct = input.makerFeePct === undefined ? feePct : Number(input.makerFeePct);
  const leverageRaw = Number(input.leverage);
  const leverage = Number.isFinite(leverageRaw) ? Math.round(leverageRaw) : 0;
  const orderType: FeeOrderType = input.orderType === 'limit' ? 'limit' : 'market';
  const slipBps = Number.isFinite(Number(input.slippageBps)) ? Math.min(500, Math.max(0, Number(input.slippageBps))) : 0;
  const fundingPct = Number.isFinite(Number(input.fundingRatePct8h)) ? Math.min(5, Math.max(-5, Number(input.fundingRatePct8h))) : 0;
  const holdHours = Number.isFinite(Number(input.holdHours)) ? Math.min(24 * 365, Math.max(0, Number(input.holdHours))) : 0;

  const fail = (error: string): FeeSimResult => ({
    ok: false,
    error,
    side,
    leverage,
    margin: 0,
    notional: 0,
    qty: 0,
    entry: 0,
    exit: 0,
    entryFill: 0,
    exitFill: 0,
    entryFeePct: 0,
    exitFeePct: 0,
    entryFee: 0,
    exitFee: 0,
    feesTotal: 0,
    slippageCost: 0,
    fundingCost: 0,
    grossPnl: 0,
    netPnl: 0,
    netPnlPct: 0,
    breakevenPrice: 0,
    breakevenMovePct: 0,
    liquidationPrice: null,
  });

  if (!Number.isFinite(margin) || margin <= 0) return fail('Enter a margin above 0');
  if (!Number.isFinite(entry) || entry <= 0) return fail('Enter an entry price above 0');
  if (!Number.isFinite(exit) || exit <= 0) return fail('Enter an exit price above 0');
  if (!Number.isFinite(feePct) || feePct < 0 || feePct > 5) return fail('Fee must be between 0% and 5%');
  if (!Number.isFinite(makerFeePct) || makerFeePct < 0 || makerFeePct > 5) return fail('Maker fee must be between 0% and 5%');
  if (leverage < 1 || leverage > 50) return fail('Leverage must be between 1x and 50x');

  const entryFeePct = orderType === 'limit' ? makerFeePct : feePct;
  const exitFeePct = feePct;
  // A limit entry does not pay slippage: it rests at its price. A market entry does.
  const entryFill = orderType === 'limit' ? entry : worseFill(entry, side, slipBps, 'entry');
  const exitFill = worseFill(exit, side, slipBps, 'exit');
  const notional = margin * leverage;
  const qty = notional / entryFill;
  const entryFee = notional * (entryFeePct / 100);
  const exitNotional = exitFill * qty;
  const exitFee = exitNotional * (exitFeePct / 100);
  const feesTotal = entryFee + exitFee;
  const slippageCost = Math.abs(entryFill - entry) * qty + Math.abs(exitFill - exit) * qty;
  const fundingCost = notional * (fundingPct / 100) * (holdHours / 8) * (side === 'long' ? 1 : -1);
  const grossPnl = side === 'long' ? (exitFill - entryFill) * qty : (entryFill - exitFill) * qty;
  const netPnl = grossPnl - feesTotal - fundingCost;
  const netPnlPct = (netPnl / margin) * 100;

  // Breakeven: price where gross PnL after fees and funding is zero (exit before slippage).
  const fixed = entryFee + fundingCost;
  const f = exitFeePct / 100;
  const beFill = side === 'long' ? (entryFill * qty + fixed) / (qty * (1 - f)) : (entryFill * qty - fixed) / (qty * (1 + f));
  const slip = slipBps / 10_000;
  const breakevenPrice = round(side === 'long' ? beFill / (1 - slip) : beFill / (1 + slip), 8);
  const breakevenMovePct = round(side === 'long' ? (breakevenPrice / entry - 1) * 100 : (1 - breakevenPrice / entry) * 100, 4);

  return {
    ok: true,
    side,
    leverage,
    margin: round(margin, 6),
    notional: round(notional, 6),
    qty: round(qty, 10),
    entry,
    exit,
    entryFill,
    exitFill,
    entryFeePct,
    exitFeePct,
    entryFee: round(entryFee, 6),
    exitFee: round(exitFee, 6),
    feesTotal: round(feesTotal, 6),
    slippageCost: round(slippageCost, 6),
    fundingCost: round(fundingCost, 6),
    grossPnl: round(grossPnl, 6),
    netPnl: round(netPnl, 6),
    netPnlPct: round(netPnlPct, 4),
    breakevenPrice,
    breakevenMovePct,
    liquidationPrice: leverage > 1 ? round(side === 'long' ? entryFill * (1 - 1 / leverage) : entryFill * (1 + 1 / leverage), 8) : null,
  };
}
