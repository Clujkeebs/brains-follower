// Position tracking (stop / target hits, AI fill rescue for old pending orders) and manual actions on positions and signals.

import { allocateTakeProfits, evaluateCandle, feeFor, pnlForQty, round, type Candle, type PositionLike } from '../../lib/engine';
import { worseFill } from '../../lib/fees';
import type { PositionRow, Settings, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, addLiveLog, ensureSchema, getJsonMeta, loadSettings, mapPosition, mapSignal, setMeta } from '../db';
import { getExchange, isPerpVenue, venueLabel } from '../exchange/registry';
import { makePriceContext, type MarketRef, type PriceContext } from '../prices';
import { OWNER_ID } from './alerts';
import { ActionError, PENDING_TTL_MS } from './common';
import { followSignal } from './follow';
import { syncOwnerFunding } from './funding';
import { processLiveExitQueue, queueLiveExit } from './live';
import { cancelLiveStop, syncLiveStop } from './protect';
import { reconcileOwnerLive } from './reconcile';
import { rescuePendingEntry } from './rescue';
import { notifyTools } from './tools';
import { checkShadows } from './shadow';
import { cancelPendingManual, checkManualPending } from './trade';

/** With no dashboard open, an unchanged trade is saved at most this often. Each check still evaluates every candle. */
export const QUIET_SAVE_MS = 5 * 60_000;

/**
 * Check every open and pending position once, then flush the live sell queue.
 * `background` = called by the scheduler. Unchanged positions then skip the save, which keeps a trade
 * held around the clock inside the monthly D1 write limit. A stop or target hit is always saved.
 */
export async function checkPositions(env: Env, settings: Settings, opts: { background?: boolean } = {}): Promise<number> {
  const now = Date.now();
  // Perpetual funding (Bybit live): runs first, so it also covers recently closed live positions
  // when no trade is open. Best effort; never breaks the position check.
  try {
    await syncOwnerFunding(env);
  } catch {
    /* funding sync is best effort */
  }
  // Live Bybit: reconcile real entry fills and positions that Bybit closed itself (a close on
  // the venue or a liquidation) before the candle check, so the desk works from what the
  // exchange really did. Best effort.
  try {
    await reconcileOwnerLive(env);
  } catch {
    /* reconciliation is best effort */
  }
  const ctx = makePriceContext(env);
  const rows = (await env.DB.prepare(`SELECT * FROM positions WHERE status IN ('open', 'pending') ORDER BY id`).all<Record<string, unknown>>()).results.map(mapPosition);
  let checked = 0;
  const errors: string[] = [];
  for (const pos of rows) {
    try {
      if (pos.status === 'pending') await checkPending(env, pos, ctx, now, settings);
      else await checkOpen(env, pos, ctx, settings, now, opts.background === true);
      checked++;
    } catch (e) {
      errors.push(`#${pos.id} ${pos.pair}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // The shadow book is checked on every position check, also when no trade is open. It is
  // paper only and writes only on a stop or target hit, a window end, or every 5 minutes.
  try {
    const shadows = await checkShadows(env, settings, ctx, now);
    for (const e of shadows.errors) errors.push(`Shadow book: ${e}`);
  } catch (e) {
    errors.push(`Shadow book: ${e instanceof Error ? e.message : String(e)}`);
  }
  await processLiveExitQueue(env);
  // One meta row holds the last check time and error. Save it when the error changes or at
  // most once a minute (every 5 minutes in the background), so price checks stay cheap in D1 writes.
  const error = errors.join(' | ');
  const prev = await getJsonMeta<{ at?: string; error?: string }>(env, 'last_position_check');
  const prevError = prev?.error ?? '';
  const prevAt = prev?.at ? Date.parse(prev.at) : NaN;
  if (error !== prevError || !Number.isFinite(prevAt) || now - prevAt >= (opts.background ? QUIET_SAVE_MS : 60_000)) {
    await setMeta(env, 'last_position_check', JSON.stringify({ at: new Date(now).toISOString(), error }));
  }
  return checked;
}

async function refForPosition(env: Env, pos: PositionRow, ctx: PriceContext): Promise<MarketRef | null> {
  const source: 'kraken' | 'bybit' | null = pos.price_source === 'bybit' ? 'bybit' : pos.price_source === 'kraken' ? 'kraken' : null;
  if (pos.symbol && source) {
    const known = await ctx.bySymbol(pos.symbol, source);
    if (known) return { ...known, pair: pos.pair };
  }
  // Unknown or legacy symbol: resolve the pair again (Bybit market for live perpetual positions, else Kraken) and store it.
  const ref = pos.mode === 'live' && isPerpVenue(env) ? await ctx.resolvePerp(pos.pair) : await ctx.resolve(pos.pair);
  if (ref) {
    await env.DB.prepare(`UPDATE positions SET symbol = ?, price_source = ? WHERE id = ?`).bind(ref.symbol, ref.source, pos.id).run();
  }
  return ref;
}

async function checkPending(env: Env, pos: PositionRow, ctx: PriceContext, now: number, settings: Settings): Promise<void> {
  const ref = await refForPosition(env, pos, ctx);
  if (!ref) return;
  // A limit order placed by hand on the desk: fill when the price crosses it (paper) or when
  // Kraken reports the fill (live). It is cancelled after 24 hours (on Kraken too).
  if (pos.signal_id === null) {
    await checkManualPending(env, pos, ref, ctx, now, settings);
    return;
  }
  // Old pending rows from when signal entries could be limit orders: the AI fill rescue decides.
  const nowIso = new Date(now).toISOString();
  const created = Date.parse(pos.created_at);
  if (Number.isFinite(created) && now - created > PENDING_TTL_MS) {
    await env.DB.prepare(`UPDATE positions SET status = 'cancelled', closed_at = ?, close_reason = 'expired', updated_at = ? WHERE id = ?`)
      .bind(nowIso, nowIso, pos.id)
      .run();
    await addEvent(env, pos.id, 'cancelled', { ts: nowIso, message: 'Pending order was not filled within 24 hours. Order cancelled.' });
    if (pos.signal_id) {
      await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`).bind(`Pending position #${pos.id} expired after 24 hours without a fill`, pos.signal_id).run();
    }
    return;
  }
  await rescuePendingEntry(env, settings, pos, ref, ctx, now);
}

export interface LogEntry {
  ts: string;
  type: string;
  price: number | null;
  qty: number | null;
  pnl: number | null;
  message: string;
}

/**
 * Run the unseen candles over one open trade. Changes nothing itself: the caller saves the result.
 * `filledMs` is the fill time: a candle that started before the fill can still hit the stop or a
 * target (conservative, as before), but it must never feed the trailing stop — its high or low
 * may have happened before the trade existed, which would book profit the trade never made.
 */
export function evaluatePosition(pos: PositionRow, candles: Candle[], sinceMs: number, feePct: number, now: number, filledMs = 0) {
  const nowIso = new Date(now).toISOString();
  const state: PositionLike = {
    direction: pos.direction,
    entryPrice: pos.entry_price as number,
    stopLoss: pos.stop_loss,
    qty: pos.qty,
    initialQty: pos.initial_qty,
    takeProfits: pos.take_profits.map((t) => ({ ...t })),
    realizedPnl: pos.realized_pnl,
    fees: pos.fees,
    initialRisk: pos.risk_amount,
  };
  const events: LogEntry[] = [];
  const exits: Array<{ qty: number; reason: string }> = [];
  let slHit = false;
  let tpHit = false;
  // Trailing stop: the stop ratchets with favorable extremes and only moves in the profit
  // direction. Each candle is first judged with the stop and targets that existed before it
  // (stop-first, conservative). Then the trail moves from the candle's extreme; if the rest of
  // the candle comes back through the new trail, the stop fills at the trail price itself —
  // never at the candle open, which traded before the trail existed.
  const trailPct = Math.max(0, Math.min(90, Number(pos.trailing_stop_pct ?? 0) || 0));
  const dust = Math.max(1e-12, pos.initial_qty * 1e-9);
  const long = pos.direction === 'long';
  let trailed = false;
  for (const candle of candles) {
    if (candle.time + 60_000 <= sinceMs) continue;
    for (const ev of evaluateCandle(state, candle, feePct)) {
      const n = (ev.tpIndex ?? 0) + 1;
      const base = { ts: new Date(Math.min(ev.ts, now)).toISOString(), price: ev.price, qty: ev.qty, pnl: round(ev.pnl, 6) };
      if (ev.type === 'sl') {
        slHit = true;
        exits.push({ qty: ev.qty, reason: 'stop_loss' });
        events.push({ ...base, type: 'sl_hit', message: `Stop loss hit at ${ev.price}. Closed ${ev.qty.toFixed(8)} ${pos.pair} for ${round(ev.pnl, 4)}.` });
      } else {
        tpHit = true;
        exits.push({ qty: ev.qty, reason: `tp${n}` });
        events.push({ ...base, type: 'tp_hit', message: `TP${n} hit at ${ev.price}. Closed ${ev.qty.toFixed(8)} ${pos.pair} (${state.takeProfits[n - 1]?.allocation ?? 0}%) for ${round(ev.pnl, 4)}.` });
      }
    }
    if (trailPct > 0 && state.qty > dust && candle.time >= filledMs) {
      const extreme = long ? candle.high : candle.low;
      if (Number.isFinite(extreme) && extreme > 0) {
        const candidate = round(long ? extreme * (1 - trailPct / 100) : extreme * (1 + trailPct / 100), 8);
        if (long ? candidate > state.stopLoss : candidate < state.stopLoss) {
          state.stopLoss = candidate;
          trailed = true;
          const touched = long ? candle.low <= candidate : candle.high >= candidate;
          if (touched) {
            const qty = state.qty;
            const fill = candidate;
            const pnl = pnlForQty(pos.direction, state.entryPrice, fill, qty);
            const fee = feeFor(fill * qty, feePct);
            state.qty = 0;
            state.realizedPnl += pnl - fee;
            state.fees += fee;
            slHit = true;
            exits.push({ qty, reason: 'stop_loss' });
            events.push({
              ts: new Date(Math.min(candle.time + 60_000, now)).toISOString(),
              price: fill,
              qty,
              pnl: round(pnl - fee, 6),
              type: 'sl_hit',
              message: `Trailing stop (${trailPct}%) hit at ${fill}. Closed ${qty.toFixed(8)} ${pos.pair} for ${round(pnl - fee, 4)}.`,
            });
            break;
          }
        }
      }
    }
  }
  const last = candles[candles.length - 1];
  const currentPrice = last ? last.close : pos.current_price;
  const closed = state.qty <= dust;
  let closeReason: string | null = null;
  if (closed) {
    state.qty = 0;
    closeReason = slHit ? (tpHit ? 'stop_after_partial' : 'stop_loss') : tpHit ? 'take_profit' : 'closed';
    events.push({
      ts: nowIso,
      type: 'closed',
      price: currentPrice ?? null,
      qty: null,
      pnl: round(state.realizedPnl, 6),
      message: `Position closed (${closeReason.replace(/_/g, ' ')}). Total PnL ${round(state.realizedPnl, 4)}.`,
    });
  } else if (trailed) {
    events.push({
      ts: nowIso,
      type: 'trailed',
      price: currentPrice ?? null,
      qty: null,
      pnl: null,
      message: `Trailing stop (${trailPct}%) moved the stop to ${state.stopLoss}.`,
    });
  }
  return { state, events, exits, hit: slHit || tpHit, closed, closedAt: closed ? nowIso : null, closeReason, currentPrice, trailed };
}

async function checkOpen(env: Env, pos: PositionRow, ctx: PriceContext, settings: Settings, now: number, background: boolean): Promise<void> {
  if (pos.entry_price === null || pos.qty <= 0) return;
  const ref = await refForPosition(env, pos, ctx);
  if (!ref) throw new Error('price feed not found');
  const nowIso = new Date(now).toISOString();
  const filledMs = Date.parse(pos.filled_at ?? pos.created_at);
  const lastMs = pos.last_checked_at ? Date.parse(pos.last_checked_at) : NaN;
  // Overlap by 90s so a candle that started before the last check is not missed.
  const sinceMs = Math.max(filledMs, Number.isFinite(lastMs) ? lastMs - 90_000 : 0);
  // After a long gap (the scheduler stopped), read far enough back to see every candle since the last save.
  let candles = await ctx.klines(ref, Math.max(200, Math.ceil((now - sinceMs) / 60_000) + 5));
  if (candles.length === 0) {
    const price = await ctx.price(ref);
    if (price === null) throw new Error('price unavailable');
    candles = [{ time: now, open: price, high: price, low: price, close: price }];
  }
  const r = evaluatePosition(pos, candles, sinceMs, settings.fee_pct, now, filledMs);
  const { state, closed, closedAt, closeReason, currentPrice, hit } = r;
  for (const ev of r.events) await addEvent(env, pos.id, ev.type, ev);
  // Nothing happened: the next check starts from the same saved time and sees these candles again.
  // A moved trailing stop is a change: save it at once (and sync the live stop) even in the background.
  if (background && !hit && !r.trailed && Number.isFinite(lastMs) && now - lastMs < QUIET_SAVE_MS) return;
  await env.DB.prepare(
    `UPDATE positions SET stop_loss = ?, take_profits = ?, qty = ?, realized_pnl = ?, fees = ?, current_price = ?, last_checked_at = ?, updated_at = ?, status = ?, closed_at = ?, close_reason = ? WHERE id = ?`,
  )
    .bind(
      state.stopLoss,
      JSON.stringify(state.takeProfits),
      state.qty,
      round(state.realizedPnl, 8),
      round(state.fees, 8),
      currentPrice,
      nowIso,
      nowIso,
      closed ? 'closed' : 'open',
      closedAt,
      closeReason,
      pos.id,
    )
    .run();
  if (pos.mode === 'live') {
    // The desk owns the exits: a market order on the opposite side for the tracked quantity.
    // 1x long: SELL capped at the free coin balance, so other coins in the account are never sold.
    // Above 1x (or a short): the tracked quantity at the position's leverage; Kraken nets the
    // opposite order against the margin position (FIFO).
    for (const x of r.exits) {
      await queueLiveExit(env, {
        posId: pos.id,
        pair: pos.pair,
        symbol: ref.symbol,
        base: ref.base,
        baseAsset: ref.baseAsset,
        qty: x.qty,
        lotDecimals: ref.lotDecimals,
        qtyStep: ref.qtyStep,
        priceTick: ref.priceTick,
        reason: x.reason,
        at: nowIso,
        side: pos.direction === 'short' ? 'BUY' : 'SELL',
        leverage: Math.max(1, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)),
      });
    }
  }
  // Tell the owner's connected tools when a trade closes (stop, target or full close).
  if (closed) {
    await notifyTools(
      env,
      'trade_closed',
      { position_id: pos.id, pair: pos.pair, direction: pos.direction, price: currentPrice, pnl: round(state.realizedPnl, 4), reason: closeReason, mode: pos.mode },
      `${pos.pair} ${pos.direction} closed at ${currentPrice} (${String(closeReason || 'closed').replace(/_/g, ' ')}, ${pos.mode}). Total PnL ${round(state.realizedPnl, 4)} USD.`,
    );
  }
  // A trailing stop that moved on a live position also moves the exchange-side protective
  // stop (best effort, like a manual edit: the desk tracks the new stop itself either way).
  // The quantity is the remaining size, which can differ from the pre-check size after a target.
  if (pos.mode === 'live' && r.trailed && !closed) {
    try {
      await syncLiveStop(env, OWNER_ID, { ...pos, stop_loss: state.stopLoss, qty: state.qty });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Manual actions
// ---------------------------------------------------------------------------

async function getPosition(env: Env, id: number): Promise<PositionRow> {
  const raw = await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!raw) throw new ActionError(`Position #${id} not found`, 404);
  return mapPosition(raw);
}

/** What closing part of a trade at one price does to it. */
export function planClose(pos: PositionRow, pct: number, price: number, feePct: number) {
  const closeQty = pct >= 100 ? pos.qty : (pos.qty * pct) / 100;
  const fee = feeFor(price * closeQty, feePct);
  const pnl = round(pnlForQty(pos.direction, pos.entry_price as number, price, closeQty) - fee, 8);
  const remaining = round(pos.qty - closeQty, 12);
  const fully = remaining <= Math.max(1e-12, pos.initial_qty * 1e-9) || pct >= 100;
  return { closeQty, pnl, fee, remaining, fully };
}

export async function closePositionManual(env: Env, id: number, percent = 100, reason = 'manual'): Promise<PositionRow> {
  const pos = await getPosition(env, id);
  if (pos.status !== 'open' || pos.entry_price === null) throw new ActionError('Only open positions can be closed');
  const pct = Math.min(100, Math.max(1, Number(percent) || 100));
  const now = new Date().toISOString();
  const ctx = makePriceContext(env);
  const settings = await loadSettings(env);
  // True when the exchange clearly has no position on this market (closed or liquidated on the
  // venue): the desk then closes its own trade at the market price instead of failing.
  let exchangeGone = false;
  if (pos.mode === 'live') {
    const label = venueLabel(env);
    const perp = isPerpVenue(env);
    const ex = getExchange(env);
    if (!ex) throw new ActionError(`${label} API keys are missing`);
    const liveRef = await refForPosition(env, pos, ctx);
    if (!liveRef) throw new ActionError(`No ${label} market is known for this position`);
    const closeQty = pct >= 100 ? pos.qty : (pos.qty * pct) / 100;
    const side: 'BUY' | 'SELL' = pos.direction === 'short' ? 'BUY' : 'SELL';
    const leverage = Math.max(1, Math.min(20, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)));
    const r = await ex.closePosition({
      symbol: liveRef.symbol,
      base: liveRef.base,
      baseAsset: liveRef.baseAsset,
      qty: closeQty,
      side,
      lotDecimals: liveRef.lotDecimals,
      leverage,
      qtyStep: liveRef.qtyStep,
      priceTick: liveRef.priceTick,
    });
    exchangeGone = !r.ok && perp && r.rejected === true && /no open .* position/i.test(String(r.error));
    await addLiveLog(
      env,
      `manual close ${pos.pair}`,
      r.ok || exchangeGone,
      r.ok
        ? `${label} market ${side} sent for ${pct}% of position #${pos.id}${leverage > 1 ? ` at ${leverage}x` : perp ? ' at 1x' : ''}. Order ${r.data?.orderId || '(no id)'}`
        : exchangeGone
          ? `${label} shows no open ${liveRef.symbol} position; the desk closes position #${pos.id} at the market price to match.`
          : r.error || 'failed',
    );
    if (!r.ok && !exchangeGone) throw new ActionError(`${label} ${side === 'BUY' ? 'buy (short close)' : 'sell'} failed: ${r.error}`, 502);
    // Keep the exchange-side stop in step: cancel it on a full close, resize it on a partial one.
    if (perp) {
      try {
        if (pct >= 100 || exchangeGone) await cancelLiveStop(env, OWNER_ID, pos.id);
        else await syncLiveStop(env, OWNER_ID, { ...pos, qty: Math.max(0, round(pos.qty - closeQty, 12)) });
      } catch {
        /* best effort: the desk still tracks the exit */
      }
    }
  }
  const ref = await refForPosition(env, pos, ctx);
  const marketPrice = ref ? (await ctx.price(ref)) ?? pos.current_price ?? pos.entry_price : pos.current_price ?? pos.entry_price;
  // Paper manual closes fill a little worse than the shown price when slippage is set.
  const price = pos.mode === 'live' ? marketPrice : worseFill(marketPrice, pos.direction, settings.slippage_bps, 'exit');
  const { closeQty, pnl, fee, remaining, fully } = planClose(pos, pct, price, settings.fee_pct);
  await env.DB.prepare(
    `UPDATE positions SET qty = ?, realized_pnl = ?, fees = ?, current_price = ?, status = ?, closed_at = ?, close_reason = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      fully ? 0 : remaining,
      round(pos.realized_pnl + pnl, 8),
      round(pos.fees + fee, 8),
      price,
      fully ? 'closed' : 'open',
      fully ? now : null,
      fully ? (exchangeGone ? 'closed_on_exchange' : reason) : null,
      now,
      pos.id,
    )
    .run();
  const closeReason = exchangeGone ? 'closed_on_exchange' : reason;
  await addEvent(env, pos.id, fully ? 'manual_close' : 'partial_close', {
    ts: now,
    price,
    qty: closeQty,
    pnl,
    message: `${fully ? 'Closed' : `Closed ${pct}%`} at ${price} (${closeReason.replace(/_/g, ' ')}). PnL ${round(pnl, 4)}.`,
  });
  await notifyTools(
    env,
    'trade_closed',
    { position_id: pos.id, pair: pos.pair, direction: pos.direction, price, pnl: round(pnl, 4), reason: closeReason, partial: !fully, percent: pct, mode: pos.mode },
    `${fully ? 'Closed' : `Closed ${pct}% of`} ${pos.pair} ${pos.direction} at ${price} (${closeReason.replace(/_/g, ' ')}, ${pos.mode}). PnL ${round(pnl, 4)} USD.`,
  );
  return getPosition(env, id);
}

/** Check new levels for an open trade and work out its targets. Throws a readable error. */
export function planEdit(pos: PositionRow, patch: { stopLoss?: unknown; takeProfits?: unknown }, weights: number[]): { stopLoss: number; takeProfits: TakeProfit[] } {
  if (pos.status !== 'open' || pos.entry_price === null) throw new ActionError('Only open positions can be edited');
  const long = pos.direction === 'long';
  const entry = pos.entry_price;
  let newSl = pos.stop_loss;
  if (patch.stopLoss !== undefined && patch.stopLoss !== null) {
    const v = Number(patch.stopLoss);
    if (!Number.isFinite(v) || v <= 0) throw new ActionError('Stop loss must be a positive number');
    // Break-even (stop at entry) is allowed.
    if (long ? v > entry : v < entry) throw new ActionError(long ? 'Stop loss must be at or below the long entry' : 'Stop loss must be at or above the short entry');
    newSl = v;
  }
  let tps = pos.take_profits;
  if (patch.takeProfits !== undefined && patch.takeProfits !== null) {
    const prices = (Array.isArray(patch.takeProfits) ? patch.takeProfits : []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
    if (prices.length === 0) throw new ActionError('Give at least one take profit price');
    const valid = prices.filter((p) => (long ? p > entry && p > newSl : p < entry && p < newSl)).filter((p) => (long ? p > newSl : p < newSl));
    if (valid.length !== prices.length) throw new ActionError('Each take profit must be on the correct side of entry and stop');
    const sorted = [...new Set(valid)].sort((a, b) => (long ? a - b : b - a));
    const alloc = allocateTakeProfits(sorted.length, weights);
    tps = sorted.map((price, i) => {
      const old = pos.take_profits.find((t) => t.price === price);
      return old ? { ...old, allocation: old.hitAt ? old.allocation : alloc[i] } : { price, allocation: alloc[i], hitAt: null, hitPrice: null };
    });
    // Keep allocations consistent if some targets were already hit.
    const openTps = tps.filter((t) => !t.hitAt);
    if (openTps.length > 0) {
      const openAlloc = allocateTakeProfits(openTps.length, weights);
      let k = 0;
      tps = tps.map((t) => (t.hitAt ? t : { ...t, allocation: openAlloc[k++] }));
    }
  }
  if (newSl === pos.stop_loss && JSON.stringify(tps) === JSON.stringify(pos.take_profits)) {
    throw new ActionError('Nothing changed');
  }
  return { stopLoss: newSl, takeProfits: tps };
}

export async function editPositionManual(env: Env, id: number, patch: { stopLoss?: unknown; takeProfits?: unknown }): Promise<PositionRow> {
  const pos = await getPosition(env, id);
  // Live exits are market sells sent by the desk, so editing a live position's levels works the same way.
  const { stopLoss: newSl, takeProfits: tps } = planEdit(pos, patch, (await loadSettings(env)).tp_weights);
  const now = new Date().toISOString();
  // Restart the candle window at the edit, so older candles are not judged against the new levels.
  await env.DB.prepare(`UPDATE positions SET stop_loss = ?, take_profits = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`).bind(newSl, JSON.stringify(tps), now, now, pos.id).run();
  await addEvent(env, pos.id, 'edited', {
    ts: now,
    message: `Manual edit. SL ${pos.stop_loss} -> ${newSl}. Targets: ${tps.map((t) => `${t.price} (${t.allocation}%${t.hitAt ? ', hit' : ''})`).join(', ')}.`,
  });
  const updated = await getPosition(env, id);
  // A live Bybit position moves its exchange-side protective stop to the new stop loss.
  if (updated.mode === 'live' && updated.status === 'open') {
    try {
      await syncLiveStop(env, OWNER_ID, updated);
    } catch {
      /* best effort: the desk still tracks the new stop itself */
    }
  }
  return updated;
}

export async function cancelPositionManual(env: Env, id: number): Promise<PositionRow> {
  const pos = await getPosition(env, id);
  if (pos.status !== 'pending') throw new ActionError('Only pending orders can be cancelled');
  // A limit order placed by hand: a live order is cancelled on Kraken first (cancelPendingManual).
  if (pos.signal_id === null) {
    await cancelPendingManual(env, pos);
    return getPosition(env, id);
  }
  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE positions SET status = 'cancelled', closed_at = ?, close_reason = 'cancelled_manual', updated_at = ? WHERE id = ?`).bind(now, now, pos.id).run();
  await addEvent(env, pos.id, 'cancelled', { ts: now, message: 'Pending order cancelled manually.' });
  if (pos.signal_id) {
    await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`).bind(`Pending position #${pos.id} was cancelled manually`, pos.signal_id).run();
  }
  return getPosition(env, id);
}

export async function approveSignal(env: Env, signalId: number): Promise<void> {
  await ensureSchema(env.DB);
  const raw = await env.DB.prepare(`SELECT s.* FROM signals s WHERE s.id = ?`).bind(signalId).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Signal not found', 404);
  const sig = mapSignal(raw);
  const existing = await env.DB.prepare(`SELECT id, status FROM positions WHERE signal_id = ? AND status IN ('open', 'pending')`).bind(sig.id).first();
  if (existing) throw new ActionError('This signal already has an active position');
  const settings = await loadSettings(env);
  const ctx = makePriceContext(env);
  await followSignal(env, settings, sig, ctx, true);
  const updated = await env.DB.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).bind(sig.id).first<{ follow_status: string; follow_note: string | null }>();
  if (updated && updated.follow_status !== 'followed') {
    throw new ActionError(updated.follow_note || 'Could not follow this signal');
  }
}

/**
 * Apply a management notice (a reply like "Close 50% profits" or "Break even") to the open
 * position of the signal it replies to. Never automatic: the owner presses the button.
 */
export async function applyManagementSignal(env: Env, signalId: number, action: string, percent: unknown): Promise<void> {
  await ensureSchema(env.DB);
  const raw = await env.DB.prepare(
    `SELECT s.*, p.reply_to_message_id AS reply_to, p.channel AS post_channel FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.id = ?`,
  )
    .bind(signalId)
    .first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Notice not found', 404);
  const replyTo = raw.reply_to === null || raw.reply_to === undefined ? null : Number(raw.reply_to);
  if (!replyTo) throw new ActionError('This post is not a reply to a signal, so there is no position to update');
  const channel = String(raw.post_channel ?? 'brainssignals');
  let posRaw = await env.DB.prepare(`SELECT * FROM positions WHERE message_id = ? AND channel = ? AND status = 'open' ORDER BY id DESC LIMIT 1`)
    .bind(replyTo, channel)
    .first<Record<string, unknown>>();
  if (!posRaw) {
    // Positions created before multi-channel support have no channel yet: fall back to message id only.
    posRaw = await env.DB.prepare(`SELECT * FROM positions WHERE message_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`)
      .bind(replyTo)
      .first<Record<string, unknown>>();
  }
  if (!posRaw) throw new ActionError(`No open position for post #${replyTo}`, 404);
  const pos = mapPosition(posRaw);
  if (action === 'close_all') {
    await closePositionManual(env, pos.id, 100, 'management_notice');
  } else if (action === 'close_partial') {
    const pct = Math.min(99, Math.max(1, Number(percent) || 50));
    await closePositionManual(env, pos.id, pct, 'management_notice');
  } else if (action === 'break_even') {
    if (pos.entry_price === null) throw new ActionError('Position has no entry price yet');
    await editPositionManual(env, pos.id, { stopLoss: pos.entry_price });
  } else {
    throw new ActionError('Unknown management action');
  }
  await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`)
    .bind(`Applied manually to position #${pos.id} (${action.replace(/_/g, ' ')})`, signalId)
    .run();
}

export async function ignoreSignal(env: Env, signalId: number): Promise<void> {
  const raw = await env.DB.prepare(`SELECT * FROM signals WHERE id = ?`).bind(signalId).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Signal not found', 404);
  const pos = await env.DB.prepare(`SELECT id FROM positions WHERE signal_id = ? AND status IN ('open', 'pending')`).bind(signalId).first();
  if (pos) throw new ActionError('This signal already has an active position');
  await env.DB.prepare(`UPDATE signals SET follow_status = 'ignored_manual', follow_note = 'Ignored manually' WHERE id = ?`).bind(signalId).run();
}
