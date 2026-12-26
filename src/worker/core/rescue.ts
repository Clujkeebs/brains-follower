// AI fill rescue: what to do when an entry order does not fill.
//
// Entries are always market orders (follow.ts). Two cases can still leave an entry unfilled:
//   1. Live: Kraken clearly rejected the market buy. The AI picks "retry" or "cancel".
//      An unclear failure (timeout, network error, bad HTTP reply) is never retried because the
//      first order may exist; the position is rejected and the owner is told to check Kraken.
//   2. An old pending order (from before entries became market-only) is still unfilled.
//      The AI picks "market" (fill now), "wait" (check again later) or "cancel".
//
// The AI works in two passes like the entry trade call: pass 1 locks an action, pass 2 re-checks
// it with the same facts. The final action is applied. If no model answers either pass, the
// caller's safe fallback is used (live: cancel; pending: wait when allowed, else cancel).
// The AI only picks the action. This module applies it and keeps every desk rule: the signal's
// direction (long or short), the maximum Kraken leverage for the pair (same as the position was
// sized with), no invented prices, and the stop loss and take profits from the signal (only
// targets already on the wrong side of the market price are dropped).

import { allocateTakeProfits, feeFor, maxLeverageForStop, round, sizePosition } from '../../lib/engine';
import type { AiProvider, PositionRow, Settings, TakeProfit } from '../../lib/types';
import {
  LIVE_FILL_ACTIONS,
  buildFillPrompt,
  buildFillRecheckPrompt,
  completeJsonWithAi,
  parseFillDecision,
  type FillAction,
  type FillContext,
} from '../ai';
import type { Env } from '../env';
import { addEvent, addLiveLog, getJsonMeta, mapPosition, setMeta } from '../db';
import { loadLiveCash, paperCash } from './cash';
import { executeLiveEntry, rejectLivePosition } from './live';
import { makePriceContext, type MarketRef, type PriceContext } from '../prices';
import { floorToStep } from '../exchange/bybit';

/** Wait before the next AI fill-rescue check of a pending order the AI kept waiting. */
export const FILL_RESCUE_RETRY_MS = 15 * 60 * 1000;
/** AI "wait" decisions allowed for one pending order before only market/cancel are offered. */
export const FILL_RESCUE_MAX_WAITS = 3;

interface RescueState {
  waits: number;
  nextAt: number;
  lastAction?: string;
  lastAt?: number;
  lastReason?: string;
}

const rescueKey = (positionId: number) => `fill_rescue:${positionId}`;

interface RescueDecision {
  action: FillAction;
  confidence: number;
  reason: string;
  provider: AiProvider;
  model: string | null;
  /** false = AI unavailable or reply invalid; action is the safe fallback. */
  aiAvailable: boolean;
  error: string | null;
}

async function askFillAi(env: Env, ctx: FillContext, allowed: FillAction[], fallback: FillAction): Promise<RescueDecision> {
  // Pass 1: lock in an action. A model with an unusable reply counts as a failure and the next model is tried.
  const r = await completeJsonWithAi(env, buildFillPrompt(ctx, allowed), (text) => parseFillDecision(text, allowed));
  if (!r.ok) {
    return { action: fallback, confidence: 0, reason: 'AI unavailable', provider: r.provider, model: r.model, aiAvailable: false, error: r.error || 'No AI model is configured' };
  }
  const locked = r.value;
  // Pass 2: re-check the locked action.
  const r2 = await completeJsonWithAi(env, buildFillRecheckPrompt(ctx, allowed, locked), (text) => parseFillDecision(text, allowed));
  if (!r2.ok) {
    return { action: fallback, confidence: 0, reason: 'AI re-check unavailable', provider: r.provider, model: r.model, aiAvailable: false, error: `AI re-check unavailable: ${r2.error || 'No answer'}` };
  }
  const checked = r2.value;
  return { action: checked.action, confidence: checked.confidence, reason: checked.reason, provider: r2.provider, model: r2.model, aiAvailable: true, error: null };
}

function decisionLabel(d: RescueDecision): string {
  if (!d.aiAvailable) return `AI unavailable (${(d.error ?? 'no answer').slice(0, 160)})`;
  const reason = d.reason.replace(/[.\s]+$/, '');
  return `${d.action.toUpperCase()} (${Math.round(d.confidence * 100)}% · ${d.provider}${d.model ? ` · ${d.model}` : ''}) — ${reason}`;
}

async function postTextFor(env: Env, pos: PositionRow): Promise<string> {
  if (pos.message_id === null) return '';
  const channel = pos.channel || 'brainssignals';
  const row = await env.DB.prepare(`SELECT text FROM posts WHERE uid = ?`).bind(`${channel}:${pos.message_id}`).first<{ text: string }>();
  return row?.text ?? '';
}

function ageMinutesOf(pos: PositionRow, now: number): number {
  const created = Date.parse(pos.created_at);
  return Number.isFinite(created) ? Math.max(0, Math.round((now - created) / 60_000)) : 0;
}

async function setSignalNote(env: Env, signalId: number | null, note: string): Promise<void> {
  if (!signalId) return;
  await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`).bind(note.slice(0, 300), signalId).run();
}

/** Targets still on the profit side of the market price (above for a long, below for a short). */
function marketTargets(tps: TakeProfit[], price: number, direction: PositionRow['direction']): TakeProfit[] {
  return tps.filter((tp) => (direction === 'short' ? tp.price < price : tp.price > price));
}

/**
 * A live Kraken market buy failed. Ask the AI whether to retry the market buy or cancel.
 * Ends in an open position (retry filled) or a rejected one; never pretends an order worked.
 * `rejected` = Kraken clearly refused the first buy (no order exists). When false, the order
 * state is unknown and the buy is never retried.
 */
export async function rescueLiveBuyFailure(
  env: Env,
  settings: Settings,
  pos: PositionRow,
  ref: MarketRef,
  ctx: PriceContext,
  errorMsg: string,
  nowIso: string,
  rejected: boolean,
): Promise<void> {
  const now = Date.parse(nowIso);
  const verb = pos.direction === 'long' ? 'buy' : 'short sell';
  const lev = Math.max(1, Math.min(20, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)));
  // The venue that holds this position: Bybit for live perpetuals, Kraken for spot margin.
  const venue = pos.price_source === 'bybit' ? 'Bybit' : 'Kraken';
  if (!rejected) {
    // Timeout, network error or a bad HTTP reply: the exchange may have accepted the first order.
    // Never send a second market order in that case; reject and tell the owner to check the venue.
    const why = `${venue} ${verb} failed: ${errorMsg}. ${venue} did not clearly reject the order (network or HTTP error), so the order state is unknown and no second order was sent. Check ${venue} open orders and trades before trading ${pos.pair} again.`;
    await addEvent(env, pos.id, 'ai_fill_rescue', {
      ts: nowIso,
      message: `AI fill rescue skipped: the ${venue} API answer was unclear (${errorMsg.slice(0, 160)}). No retry was sent because the first order may exist.`,
    });
    await rejectLivePosition(env, pos, why);
    return;
  }
  const price = await ctx.price(ref);
  const fresh = await loadLiveCash(env, 0);
  const freeCash = fresh.ok ? Number(fresh.cash[ref.quote] ?? 0) : 0;
  const validTps = price !== null ? marketTargets(pos.take_profits, price, pos.direction).length : 0;
  const stopOk = price !== null && (pos.direction === 'short' ? price < pos.stop_loss : price > pos.stop_loss);
  const canMarket = price !== null && stopOk && validTps > 0;
  const decision = await askFillAi(
    env,
    {
      trigger: 'live_buy_failed',
      mode: 'live',
      venue: pos.price_source === 'bybit' ? 'bybit' : 'kraken',
      pair: pos.pair,
      symbol: ref.symbol,
      postText: await postTextFor(env, pos),
      entryType: pos.entry_type,
      limitPrice: null,
      stopLoss: pos.stop_loss,
      takeProfits: pos.take_profits.map((t) => t.price),
      marketPrice: price,
      freeCash: fresh.ok ? freeCash : 0,
      problem: `${venue} rejected the market ${verb}: ${errorMsg}`,
      direction: pos.direction,
      leverage: lev,
      ageMinutes: ageMinutesOf(pos, now),
      waits: 0,
      canMarket,
    },
    LIVE_FILL_ACTIONS,
    'cancel',
  );
  const label = decisionLabel(decision);

  if (decision.action !== 'retry') {
    await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: `AI fill rescue: ${label}. ${venue} ${verb} failed: ${errorMsg}` });
    await rejectLivePosition(env, pos, `${venue} ${verb} failed: ${errorMsg}. AI fill rescue: ${label}`);
    return;
  }

  // AI chose retry: read the price and cash again, size with the same rules, then buy at market once more.
  const retryAt = new Date().toISOString();
  const failRetry = async (why: string): Promise<void> => {
    await addEvent(env, pos.id, 'ai_fill_rescue', { ts: retryAt, message: `AI fill rescue: ${label}. Retry was not sent: ${why}` });
    await rejectLivePosition(env, pos, `${venue} ${verb} failed: ${errorMsg}. AI fill rescue: ${label}. Retry was not sent: ${why}`);
  };
  // Read a current price after the AI call, not the cached price from before it.
  const retryPrice = await makePriceContext(env).price(ref);
  if (retryPrice === null || !(retryPrice > 0)) return failRetry(`no ${venue} price`);
  const retryCash = await loadLiveCash(env, 0);
  if (!retryCash.ok) return failRetry(`${venue} balance could not be read: ${retryCash.error}`);
  const cash = Number(retryCash.cash[ref.quote] ?? 0);
  // Live perpetuals keep the perp rules on a retry too: the leverage is capped again by the
  // stop distance at the new price (so liquidation stays beyond the stop), and the quantity is
  // rounded down to the venue lot step before it is saved and sent.
  const perpRetry = pos.price_source === 'bybit';
  const retryPairMax = Math.max(1, Math.floor(Number((pos.direction === 'long' ? ref.maxLeverageLong : ref.maxLeverageShort) ?? 1) || 1));
  const retryLev = perpRetry ? maxLeverageForStop(retryPairMax, settings.max_leverage, retryPrice, pos.stop_loss) : lev;
  let size = sizePosition({
    cash,
    entryPrice: retryPrice,
    stopLoss: pos.stop_loss,
    direction: pos.direction,
    feePct: settings.fee_pct,
    positionSizePct: settings.position_size_pct,
    riskCapPct: settings.risk_cap_pct,
    leverage: retryLev,
  });
  if (!size.ok) return failRetry(size.reason || 'sizing failed');
  if (perpRetry && ref.qtyStep) {
    const stepQty = floorToStep(size.qty, ref.qtyStep);
    if (!(stepQty > 0)) return failRetry(`order is below the ${venue} minimum`);
    const stepNotional = round(stepQty * retryPrice, 8);
    size = {
      ...size,
      qty: stepQty,
      notional: stepNotional,
      margin: round(stepNotional / retryLev, 8),
      riskAmount: round(stepQty * Math.abs(retryPrice - pos.stop_loss), 8),
      entryFee: feeFor(stepNotional, settings.fee_pct),
    };
  }
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) {
    return failRetry(`order ${round(size.notional, 2)} ${ref.quote} is below the ${venue} minimum`);
  }
  const keepTps = marketTargets(pos.take_profits, retryPrice, pos.direction);
  if (keepTps.length === 0) return failRetry('all take profits are at or below the market price');
  const alloc = allocateTakeProfits(keepTps.length, settings.tp_weights);
  const tps: TakeProfit[] = keepTps.map((tp, i) => ({ price: tp.price, allocation: alloc[i], hitAt: null, hitPrice: null }));
  const entryFee = size.entryFee;
  await env.DB.prepare(
    `UPDATE positions SET entry_price = ?, leverage = ?, leverage_used = ?, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, realized_pnl = ?, fees = ?, current_price = ?, take_profits = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      retryPrice,
      retryLev,
      retryLev,
      size.qty,
      size.qty,
      size.notional,
      size.margin,
      round(size.qty * Math.abs(retryPrice - pos.stop_loss), 8),
      round(-entryFee, 8),
      entryFee,
      retryPrice,
      JSON.stringify(tps),
      retryAt,
      pos.id,
    )
    .run();
  const raw = await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(pos.id).first<Record<string, unknown>>();
  const updated = raw ? mapPosition(raw) : { ...pos, entry_price: retryPrice, qty: size.qty, notional: size.notional, leverage_used: retryLev };
  const retried = await executeLiveEntry(env, updated, ref);
  if (retried.ok) {
    // The first "opened" event was written before the buy; show the retry price and size on it.
    const openedMsg = `Entered ${pos.direction} ${pos.pair} at market ${retryPrice} with ${round(size.notional, 2)} ${ref.quote} notional on the AI fill rescue retry (${retryLev > 1 ? `${retryLev}x max leverage` : perpRetry ? 'max leverage 1x' : 'max leverage 1x, cash only'}).`;
    await env.DB.prepare(`UPDATE events SET message = ?, price = ?, qty = ?, pnl = ? WHERE position_id = ? AND type = 'opened'`)
      .bind(openedMsg, retryPrice, size.qty, round(-entryFee, 8), pos.id)
      .run();
    await addEvent(env, pos.id, 'ai_fill_rescue', {
      ts: retryAt,
      price: retryPrice,
      qty: size.qty,
      message: `AI fill rescue: ${label}. ${venue} market ${verb} went through at ${retryPrice} on the retry (order ${retried.orderId || '(no id)'}).`,
    });
    await env.DB.prepare(`UPDATE positions SET note = COALESCE(note, '') || ?, updated_at = ? WHERE id = ?`)
      .bind(` AI fill rescue: retried the market buy after: ${errorMsg.slice(0, 160)}.`, new Date().toISOString(), pos.id)
      .run();
    await setSignalNote(env, pos.signal_id, `Live position #${pos.id}. ${venue} ${verb} failed once (${errorMsg.slice(0, 140)}); AI chose retry and the market ${verb} went through.`);
    await addLiveLog(env, `rescue ${pos.pair}`, true, `AI fill rescue: ${label}. Retry ${verb} filled at ${retryPrice}.`);
    return;
  }
  const unknown = retried.rejected ? '' : ` ${venue} did not clearly reject this order either, so check ${venue} open orders and trades before trading again.`;
  await addEvent(env, pos.id, 'ai_fill_rescue', {
    ts: retryAt,
    message: `AI fill rescue: ${label}. The retry market ${verb} failed again: ${retried.error}`,
  });
  await rejectLivePosition(env, pos, `${venue} ${verb} failed again after the AI retry: ${retried.error}. AI fill rescue: ${label}.${unknown}`);
  await addLiveLog(env, `rescue ${pos.pair}`, false, `AI fill rescue: ${label}. Retry failed: ${retried.error}`);
}

/**
 * An old pending order is still unfilled. Ask the AI whether to fill it at market now,
 * keep waiting, or cancel. Called by checkPositions only when a rescue check is due.
 */
export async function rescuePendingEntry(
  env: Env,
  settings: Settings,
  pos: PositionRow,
  ref: MarketRef,
  ctx: PriceContext,
  now: number,
): Promise<void> {
  const nowIso = new Date(now).toISOString();
  const price = await ctx.price(ref);
  if (price === null || !(price > 0)) {
    await env.DB.prepare(`UPDATE positions SET last_checked_at = ?, updated_at = ? WHERE id = ?`).bind(nowIso, nowIso, pos.id).run();
    return;
  }
  if (pos.mode !== 'paper') {
    // Live entries have always been market-only, so a live pending position is stale data.
    await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: 'Stale live pending order: live entries are market-only. Order cancelled.' });
    await cancelPending(env, pos, nowIso, 'Stale live pending order: live entries are market-only.', 'cancel');
    return;
  }
  const state = await getJsonMeta<RescueState>(env, rescueKey(pos.id));
  if (state && state.nextAt && now < state.nextAt) {
    await env.DB.prepare(`UPDATE positions SET current_price = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`).bind(price, nowIso, nowIso, pos.id).run();
    return;
  }
  const waits = state?.waits ?? 0;
  const plan = pos.planned_entry;
  const lev = Math.max(1, Math.min(20, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)));
  // The cash this order reserved is free again if the order is cancelled, so add it back to the free cash.
  const cash = round((await paperCash(env, settings)) + (pos.margin ?? (plan ?? 0) * pos.qty), 8);
  const size = sizePosition({
    cash,
    entryPrice: price,
    stopLoss: pos.stop_loss,
    direction: pos.direction,
    feePct: settings.fee_pct,
    positionSizePct: settings.position_size_pct,
    riskCapPct: settings.risk_cap_pct,
    leverage: lev,
  });
  const minOk = !((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin));
  const keepTps = marketTargets(pos.take_profits, price, pos.direction);
  const canMarket = size.ok && minOk && keepTps.length > 0;

  const allowed: FillAction[] = [];
  if (canMarket) allowed.push('market');
  if (waits < FILL_RESCUE_MAX_WAITS) allowed.push('wait');
  allowed.push('cancel');
  if (allowed.length === 1) {
    // No valid market fill and no waits left: cancel without another AI call.
    await addEvent(env, pos.id, 'ai_fill_rescue', {
      ts: nowIso,
      message: 'AI fill rescue: no valid market fill at the current price and the wait limit is reached; order cancelled.',
    });
    await cancelPending(env, pos, nowIso, 'AI fill rescue: no valid market fill at the current price and the wait limit is reached.', 'cancel');
    return;
  }
  // Fallback when the AI does not answer: keep waiting while waits are left. Once all waits are
  // used, fill at market if the order passes the code checks, otherwise cancel.
  const fallback: FillAction = allowed.includes('wait') ? 'wait' : allowed.includes('market') ? 'market' : 'cancel';
  const planText = plan !== null ? `Limit ${plan} is not filled. ` : '';
  const decision = await askFillAi(
    env,
    {
      trigger: 'pending_unfilled',
      mode: pos.mode,
      pair: pos.pair,
      symbol: ref.symbol,
      postText: await postTextFor(env, pos),
      entryType: pos.entry_type,
      limitPrice: plan,
      stopLoss: pos.stop_loss,
      takeProfits: pos.take_profits.map((t) => t.price),
      marketPrice: price,
      freeCash: cash,
      problem: `${planText}Old pending order is still unfilled. Current Kraken price is ${price}${plan !== null ? ` (${price <= plan ? 'at or better than the limit' : 'worse than the limit'})` : ''}.`,
      ageMinutes: ageMinutesOf(pos, now),
      waits,
      canMarket,
    },
    allowed,
    fallback,
  );

  if (decision.action === 'market') {
    // AI chose market (or the AI is down after all waits were used and the order is fillable):
    // read a current price after the AI call, then validate and size the fill again at that price.
    const unavailableLabel = (tail: string) => `AI unavailable (${(decision.error ?? 'no answer').slice(0, 140)}); wait limit reached, ${tail}`;
    const marketLabel = decision.aiAvailable ? decisionLabel(decision) : unavailableLabel('market fill applied');
    const marketFailLabel = decision.aiAvailable ? decisionLabel(decision) : unavailableLabel('no valid market fill');
    const fillPrice = await makePriceContext(env).price(ref);
    if (fillPrice === null || !(fillPrice > 0)) {
      const nextAt = now + FILL_RESCUE_RETRY_MS;
      const nextIso = new Date(nextAt).toISOString();
      const note = `AI fill rescue: ${marketFailLabel}. No Kraken price right now; order kept, next check at ${nextIso.slice(11, 16)} UTC.`;
      await setMeta(env, rescueKey(pos.id), JSON.stringify({ waits, nextAt, lastAction: 'wait', lastAt: now, lastReason: 'No Kraken price at fill time' } satisfies RescueState));
      await env.DB.prepare(`UPDATE positions SET note = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`).bind(note.slice(0, 500), nowIso, nowIso, pos.id).run();
      await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: note });
      await setSignalNote(env, pos.signal_id, `Pending position #${pos.id}: ${note}`);
      return;
    }
    const fillSize = sizePosition({
      cash,
      entryPrice: fillPrice,
      stopLoss: pos.stop_loss,
      direction: pos.direction,
      feePct: settings.fee_pct,
      positionSizePct: settings.position_size_pct,
      riskCapPct: settings.risk_cap_pct,
      leverage: lev,
    });
    const fillMinOk = !((ref.costmin > 0 && fillSize.notional < ref.costmin) || (ref.ordermin > 0 && fillSize.qty < ref.ordermin));
    const fillTps = marketTargets(pos.take_profits, fillPrice, pos.direction);
    if (!fillSize.ok || !fillMinOk || fillTps.length === 0) {
      const why = !fillSize.ok ? fillSize.reason || 'sizing failed' : !fillMinOk ? 'order below the Kraken minimum' : 'stop or targets no longer valid at the market price';
      await addEvent(env, pos.id, 'ai_fill_rescue', {
        ts: nowIso,
        message: `AI fill rescue: ${marketFailLabel}. A market fill at ${fillPrice} is not valid now (${why}), so the order was cancelled.`,
      });
      const chose = decision.aiAvailable ? 'AI chose market' : 'AI unavailable and the wait limit is reached';
      await cancelPending(env, pos, nowIso, `${chose}, but a market fill at ${fillPrice} was not valid: ${why}. Order cancelled.`, 'cancel');
      return;
    }
    const alloc = allocateTakeProfits(fillTps.length, settings.tp_weights);
    const tps: TakeProfit[] = fillTps.map((tp, i) => ({ price: tp.price, allocation: alloc[i], hitAt: null, hitPrice: null }));
    const entryFee = fillSize.entryFee;
    const dropped = pos.take_profits.length - fillTps.length;
    await env.DB.prepare(
      `UPDATE positions SET status = 'open', entry_type = 'market', entry_price = ?, planned_entry = NULL, take_profits = ?, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, realized_pnl = ?, fees = ?, current_price = ?, filled_at = ?, last_checked_at = ?, updated_at = ?, note = ? WHERE id = ?`,
    )
      .bind(
        fillPrice,
        JSON.stringify(tps),
        fillSize.qty,
        fillSize.qty,
        fillSize.notional,
        fillSize.margin,
        round(fillSize.riskAmount, 8),
        round(-entryFee, 8),
        entryFee,
        fillPrice,
        nowIso,
        nowIso,
        nowIso,
        dropped > 0 ? `AI fill rescue: filled at market ${fillPrice}; ${dropped} old take profit(s) at or below the market price were dropped` : `AI fill rescue: old pending order filled at market ${fillPrice}`,
        pos.id,
      )
      .run();
    await setMeta(env, rescueKey(pos.id), JSON.stringify({ waits, nextAt: 0, lastAction: 'market', lastAt: now, lastReason: decision.reason.slice(0, 200) } satisfies RescueState));
    await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: `AI fill rescue: ${marketLabel}. Old pending order filled at market ${fillPrice}.` });
    await addEvent(env, pos.id, 'filled', { ts: nowIso, price: fillPrice, qty: fillSize.qty, pnl: round(-entryFee, 8), message: `Market ${pos.direction} ${pos.pair} filled at ${fillPrice} via AI fill rescue.` });
    await setSignalNote(env, pos.signal_id, `AI fill rescue: pending position #${pos.id} filled at market ${fillPrice}`);
    return;
  }

  if (decision.action === 'wait') {
    const nextAt = now + FILL_RESCUE_RETRY_MS;
    const nextIso = new Date(nextAt).toISOString();
    const nextWaits = decision.aiAvailable ? waits + 1 : waits;
    const note = decision.aiAvailable
      ? `AI fill rescue: ${decisionLabel(decision)}. Order kept; next check at ${nextIso.slice(11, 16)} UTC.`
      : `AI fill rescue unavailable (${(decision.error ?? 'no answer').slice(0, 140)}). Order kept; next check at ${nextIso.slice(11, 16)} UTC.`;
    await setMeta(env, rescueKey(pos.id), JSON.stringify({ waits: nextWaits, nextAt, lastAction: decision.aiAvailable ? 'wait' : 'unavailable', lastAt: now, lastReason: decision.reason.slice(0, 200) } satisfies RescueState));
    await env.DB.prepare(`UPDATE positions SET current_price = ?, note = ?, last_checked_at = ?, updated_at = ? WHERE id = ?`).bind(price, note.slice(0, 500), nowIso, nowIso, pos.id).run();
    if (decision.aiAvailable) {
      await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: note });
    }
    await setSignalNote(env, pos.signal_id, `Pending position #${pos.id}: ${note}`);
    return;
  }

  // cancel (AI decision, or the safe fallback when the AI is unavailable and no market fill is allowed)
  const note = decision.aiAvailable
    ? `AI fill rescue: ${decisionLabel(decision)}. Old pending order cancelled.`
    : `AI fill rescue unavailable (${(decision.error ?? 'no answer').slice(0, 140)}). Old pending order cancelled.`;
  await addEvent(env, pos.id, 'ai_fill_rescue', { ts: nowIso, message: note });
  await cancelPending(env, pos, nowIso, note, decision.action);
}

async function cancelPending(env: Env, pos: PositionRow, nowIso: string, message: string, action: string): Promise<void> {
  await env.DB.prepare(`UPDATE positions SET status = 'cancelled', closed_at = ?, close_reason = 'cancelled_ai', last_checked_at = ?, updated_at = ? WHERE id = ?`)
    .bind(nowIso, nowIso, nowIso, pos.id)
    .run();
  await addEvent(env, pos.id, 'cancelled', { ts: nowIso, message: message.slice(0, 500) });
  const state = (await getJsonMeta<RescueState>(env, rescueKey(pos.id))) ?? { waits: 0, nextAt: 0 };
  await setMeta(env, rescueKey(pos.id), JSON.stringify({ ...state, nextAt: 0, lastAction: action, lastAt: Date.parse(nowIso), lastReason: message.slice(0, 200) } satisfies RescueState));
  await setSignalNote(env, pos.signal_id, `Pending position #${pos.id} was cancelled: ${message}`);
}
