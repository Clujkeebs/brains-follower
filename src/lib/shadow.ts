// Shadow book math: paper results of clean signals the desk skipped (AI skip, owner rule, no AI
// answer). Shared by the worker and the tests. No exchange or database code lives here.
//
// A shadow trade opens at the price the desk saw when it skipped the signal, uses the same
// stop, targets, leverage and size the desk would have used, and pays the paper fee on entry
// and exit. Its 1-minute candles are judged with the same rules as a real paper position
// (stop first when a candle touches both). A shadow trade that reaches neither its stop nor
// all its targets is closed at the last price when its window ends (SHADOW_MAX_AGE_DAYS).

import { evaluateCandle, feeFor, pnlForQty, type Candle, type PositionLike } from './engine';
import type { Direction, ShadowReason, TakeProfit } from './types';

/** Days a shadow trade stays open before it closes at the last price. */
export const SHADOW_MAX_AGE_DAYS = 7;
export const SHADOW_MAX_AGE_MS = SHADOW_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
/** Closed shadow trades kept in the table (newest first). */
export const SHADOW_KEEP_CLOSED = 60;
/** Most shadow trades allowed open at once. */
export const SHADOW_MAX_OPEN = 30;

export type ShadowCategory = 'ai' | 'rules' | 'no_ai';

/** Which headline group a skip reason belongs to. */
export function shadowCategory(reason: ShadowReason): ShadowCategory {
  if (reason === 'ai_skip') return 'ai';
  if (reason === 'ai_unavailable') return 'no_ai';
  return 'rules';
}

export interface ShadowLike {
  direction: Direction;
  entry_price: number;
  stop_loss: number;
  take_profits: TakeProfit[];
  qty: number;
  initial_qty: number;
  realized_pnl: number;
  fees: number;
  risk_amount: number;
  current_price: number | null;
  opened_at: string;
}

export interface ShadowEval {
  state: PositionLike;
  currentPrice: number;
  /** True when a candle touched the stop or a target. */
  touched: boolean;
  closed: boolean;
  closedAt: string | null;
  closeReason: 'take_profit' | 'stop_loss' | 'stop_after_partial' | 'expired' | null;
}

/**
 * Run the unseen candles over one shadow trade. Changes nothing itself: the caller saves the
 * result. A stop or target hit closes the shadow trade; otherwise the window end closes what
 * is left at the last price with the exit fee.
 */
export function evaluateShadow(s: ShadowLike, candles: Candle[], sinceMs: number, feePct: number, now: number): ShadowEval {
  const state: PositionLike = {
    direction: s.direction,
    entryPrice: s.entry_price,
    stopLoss: s.stop_loss,
    qty: Math.max(0, s.qty),
    initialQty: s.initial_qty,
    takeProfits: s.take_profits.map((t) => ({ ...t })),
    realizedPnl: s.realized_pnl,
    fees: s.fees,
    initialRisk: s.risk_amount,
  };
  let slHit = false;
  let tpHit = false;
  for (const candle of candles) {
    if (candle.time + 60_000 <= sinceMs) continue;
    for (const ev of evaluateCandle(state, candle, feePct)) {
      if (ev.type === 'sl') slHit = true;
      else tpHit = true;
    }
  }
  const last = candles.length > 0 ? candles[candles.length - 1].close : null;
  const currentPrice = last !== null && Number.isFinite(last) && last > 0 ? last : s.current_price !== null && s.current_price > 0 ? s.current_price : s.entry_price;
  const dust = Math.max(1e-12, s.initial_qty * 1e-9);
  let closed = state.qty <= dust;
  let closedAt: string | null = null;
  let closeReason: ShadowEval['closeReason'] = null;
  if (closed) {
    state.qty = 0;
    // A target hit earlier (saved on the row) still counts: the rest closed at the stop.
    const anyTpHit = tpHit || state.takeProfits.some((t) => !!t.hitAt);
    closeReason = slHit ? (anyTpHit ? 'stop_after_partial' : 'stop_loss') : 'take_profit';
    closedAt = new Date(now).toISOString();
  } else {
    const opened = Date.parse(s.opened_at);
    if (Number.isFinite(opened) && now - opened >= SHADOW_MAX_AGE_MS) {
      // Window ended: close what is left at the last price, with the exit fee.
      const exitFee = feeFor(currentPrice * state.qty, feePct);
      state.realizedPnl += pnlForQty(s.direction, s.entry_price, currentPrice, state.qty) - exitFee;
      state.fees += exitFee;
      state.qty = 0;
      closed = true;
      closedAt = new Date(now).toISOString();
      closeReason = 'expired';
    }
  }
  return { state, currentPrice, touched: slHit || tpHit, closed, closedAt, closeReason };
}
