// Exchange-side protective stop on Bybit perpetuals (live positions only).
//
// When a live Bybit position opens (market entry or a filled limit order), the desk places a
// conditional reduce-only stop-market order on Bybit at the position's stop loss. It protects
// the position even when the worker or the scheduler is down. The desk still tracks the stop
// itself and sends its own reduce-only market order when the stop hits: whichever order fills
// first reduces the position, and the other one is harmless (reduce-only never flips a position).
//
//  - Editing the stop moves the exchange stop (cancel the old order, place a new one).
//  - A partial close resizes it to the remaining quantity.
//  - A close (stop, target, manual or reconciliation) cancels it. A cancel that fails with a
//    network or HTTP error goes on a small retry list and is flushed with the exit queue.
//  - One record per position in meta: live_stop:<userId>:<posId> = { orderId, symbol, trigger, qty, at }.
//  - Best effort: a failed stop order is logged on the position (and in the owner's live log)
//    and never fails the trade. syncLiveStop runs again after every change to the position.
//  - Only runs on a Bybit site (EXCHANGE=bybit); Kraken sites and paper desks do nothing here.

import { round } from '../../lib/engine';
import type { PositionRow } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, addLiveLog, getJsonMeta, mapPosition, safeJson, setMeta } from '../db';
import { getExchange, isPerpVenue, venueLabel } from '../exchange/registry';
import type { ExchangeAdapter } from '../exchange/types';
import { makePriceContext } from '../prices';
import { OWNER_ID } from './alerts';
import { getUserExchangeCreds } from './keys';

export interface LiveStopState {
  orderId: string;
  symbol: string;
  trigger: number;
  qty: number;
  at: string;
}

interface StopCleanup {
  posId: number;
  orderId: string;
  symbol: string;
  at: string;
}

const stopKey = (userId: string, posId: number): string => `live_stop:${userId}:${posId}`;
const cleanupKey = (userId: string): string => `live_stop_cleanup:${userId}`;
const sameQty = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-12, Math.max(Math.abs(a), Math.abs(b)) * 1e-6);
const samePrice = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-12, Math.max(Math.abs(a), Math.abs(b)) * 1e-9);

async function adapterFor(env: Env, userId: string): Promise<ExchangeAdapter | null> {
  if (userId === OWNER_ID) return getExchange(env);
  const creds = await getUserExchangeCreds(env, userId);
  return creds ? getExchange(env, creds) : null;
}

/** Record one stop-order message on the owner's position event log (or the member's own log). */
async function logStop(env: Env, userId: string, posId: number, ok: boolean, type: string, message: string): Promise<void> {
  const ts = new Date().toISOString();
  if (userId === OWNER_ID) {
    await addEvent(env, posId, type, { ts, message });
    await addLiveLog(env, 'exchange stop', ok, message);
    return;
  }
  const raw = await env.DB.prepare(`SELECT log FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<{ log: string }>();
  if (!raw) return;
  const entries = safeJson<Array<Record<string, unknown>>>(raw.log, []);
  entries.push({ ts, type, price: null, qty: null, pnl: null, message });
  await env.DB.prepare(`UPDATE member_positions SET log = ? WHERE id = ? AND user_id = ?`).bind(JSON.stringify(entries.slice(-20)), posId, userId).run();
}

/**
 * Make the exchange-side stop match one live Bybit position: place it, move it when the stop
 * moved, or resize it after a partial close. Safe to call after every entry, fill, edit and exit.
 */
export async function syncLiveStop(env: Env, userId: string, pos: PositionRow, exOverride?: ExchangeAdapter | null): Promise<void> {
  if (!isPerpVenue(env)) return;
  if (pos.mode !== 'live' || pos.price_source !== 'bybit' || pos.status !== 'open' || !(pos.qty > 0) || !pos.symbol) return;
  if (!(pos.stop_loss > 0)) return;
  const ex = exOverride === undefined ? await adapterFor(env, userId) : exOverride;
  if (!ex || !ex.placeStopOrder) return;
  const label = venueLabel(env);
  const key = stopKey(userId, pos.id);
  const prev = await getJsonMeta<LiveStopState>(env, key);
  if (prev && samePrice(prev.trigger, pos.stop_loss) && sameQty(prev.qty, pos.qty)) return;

  if (prev) {
    // Move or resize the existing stop: cancel the old order first, then place the new one.
    if (ex.cancelOrder) {
      const c = await ex.cancelOrder(prev.orderId, prev.symbol || pos.symbol);
      if (!c.ok && c.rejected !== true) {
        await logStop(
          env,
          userId,
          pos.id,
          false,
          'live_error',
          `Could not replace the ${label} exchange-side stop (${c.error || 'unknown error'}). The old stop stays in place and the desk will try again on the next check.`,
        );
        return;
      }
    }
    await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(key).run();
  }

  const ctx = makePriceContext(env);
  const ref = await ctx.bySymbol(pos.symbol, 'bybit');
  const side: 'BUY' | 'SELL' = pos.direction === 'short' ? 'BUY' : 'SELL';
  const r = await ex.placeStopOrder({
    symbol: pos.symbol,
    side,
    qty: pos.qty,
    triggerPrice: pos.stop_loss,
    qtyStep: ref?.qtyStep,
    priceTick: ref?.priceTick,
    clientOrderId: `sd-sl-${userId === OWNER_ID ? 'owner' : 'member'}-${pos.id}-${Date.now().toString(36)}`,
  });
  if (!r.ok) {
    await logStop(
      env,
      userId,
      pos.id,
      false,
      'live_error',
      `${label} exchange-side stop was NOT set at ${pos.stop_loss}: ${r.error || 'unknown error'}. The desk still sends its own close order when the stop hits, if it is running.`,
    );
    return;
  }
  const orderId = String(r.data?.orderId ?? '');
  const state: LiveStopState = { orderId, symbol: pos.symbol, trigger: pos.stop_loss, qty: pos.qty, at: new Date().toISOString() };
  await setMeta(env, key, JSON.stringify(state));
  const verb = prev ? 'moved to' : 'set at';
  await logStop(
    env,
    userId,
    pos.id,
    true,
    'live_stop',
    `${label} exchange-side stop ${verb} ${pos.stop_loss} for ${round(pos.qty, 8)} ${pos.pair} (reduce-only stop-market, order ${orderId || '(no id)'}). It closes the position on ${label} if the desk is offline.`,
  );
}

/**
 * Self-healing check for one open live Bybit position, run with every position check:
 *  - no stored stop (the first placement failed): place it now;
 *  - Bybit reports the stored stop as cancelled, expired or gone while the position is still
 *    open: log it once and place it again at the position's stop loss;
 *  - stop moved or size changed since the stored stop was placed: move or resize it.
 * A failed read changes nothing and is tried again on the next check.
 */
export async function verifyLiveStop(env: Env, userId: string, pos: PositionRow, exOverride?: ExchangeAdapter | null): Promise<void> {
  if (!isPerpVenue(env)) return;
  if (pos.mode !== 'live' || pos.price_source !== 'bybit' || pos.status !== 'open' || !(pos.qty > 0) || !pos.symbol) return;
  if (!(pos.stop_loss > 0)) return;
  const ex = exOverride === undefined ? await adapterFor(env, userId) : exOverride;
  if (!ex || !ex.placeStopOrder) return;
  const key = stopKey(userId, pos.id);
  const state = await getJsonMeta<LiveStopState>(env, key);
  if (!state) {
    await syncLiveStop(env, userId, pos, ex);
    return;
  }
  if (ex.getOrder) {
    const st = await ex.getOrder(state.orderId, state.symbol);
    if (st.ok && st.data) {
      const gone = st.data.status === 'canceled' || st.data.status === 'expired';
      // 'closed' with a fill means the stop order itself closed the position on Bybit: the
      // position check and the closed-PnL reconciliation handle that; nothing to re-place here.
      const filled = st.data.status === 'closed' && st.data.volExec > 0;
      if (gone && !filled) {
        const label = venueLabel(env);
        await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(key).run();
        await logStop(
          env,
          userId,
          pos.id,
          false,
          'live_error',
          `${label} exchange-side stop (order ${state.orderId || '(no id)'}) is no longer active on ${label}, but the position is still open. Placing it again at ${pos.stop_loss}.`,
        );
        await syncLiveStop(env, userId, pos, ex);
        return;
      }
      if (filled) return;
    }
  }
  // Stored stop still active (or the read failed): just make sure it matches the stop and size.
  await syncLiveStop(env, userId, pos, ex);
}

/**
 * After a desk-sent exit: keep the exchange-side stop in step with the position row. A partial
 * exit moves the stop to the remaining quantity; a closed position cancels it.
 */
export async function refreshLiveStopForPosition(env: Env, userId: string, posId: number): Promise<void> {
  if (!isPerpVenue(env)) return;
  const raw =
    userId === OWNER_ID
      ? await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(posId).first<Record<string, unknown>>()
      : await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<Record<string, unknown>>();
  const pos = raw ? mapPosition(raw) : null;
  if (pos && pos.mode === 'live' && pos.status === 'open' && pos.qty > 0) await syncLiveStop(env, userId, pos);
  else await cancelLiveStop(env, userId, posId);
}

/** Cancel the exchange-side stop of a position that is closing or closed. Best effort. */
export async function cancelLiveStop(env: Env, userId: string, posId: number): Promise<void> {
  if (!isPerpVenue(env)) return;
  const key = stopKey(userId, posId);
  const state = await getJsonMeta<LiveStopState>(env, key);
  if (!state) return;
  const ex = await adapterFor(env, userId);
  if (!ex || !ex.cancelOrder) return;
  const label = venueLabel(env);
  const c = await ex.cancelOrder(state.orderId, state.symbol);
  if (c.ok || c.rejected === true) {
    // Cancelled, or already gone (triggered, filled or cancelled on Bybit): nothing left to do.
    await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(key).run();
    await flushLiveStopCleanups(env, userId, ex);
    return;
  }
  // Network or HTTP error: retry from the cleanup list with the next exit queue flush.
  await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(key).run();
  const ck = cleanupKey(userId);
  const list = (await getJsonMeta<StopCleanup[]>(env, ck)) ?? [];
  if (!list.some((x) => x.orderId === state.orderId)) list.push({ posId, orderId: state.orderId, symbol: state.symbol, at: new Date().toISOString() });
  await setMeta(env, ck, JSON.stringify(list.slice(-20)));
  await logStop(
    env,
    userId,
    posId,
    false,
    'live_error',
    `${label} exchange-side stop (order ${state.orderId || '(no id)'}) could not be cancelled right now: ${c.error || 'unknown error'}. It will be retried on the next check.`,
  );
}

/** Retry cancels of exchange-side stops that failed earlier. Best effort. */
export async function flushLiveStopCleanups(env: Env, userId: string = OWNER_ID, exOverride?: ExchangeAdapter | null): Promise<void> {
  if (!isPerpVenue(env)) return;
  const ck = cleanupKey(userId);
  const list = await getJsonMeta<StopCleanup[]>(env, ck);
  if (!list || list.length === 0) return;
  const ex = exOverride === undefined ? await adapterFor(env, userId) : exOverride;
  if (!ex || !ex.cancelOrder) return;
  const remaining: StopCleanup[] = [];
  for (const item of list) {
    const c = await ex.cancelOrder(item.orderId, item.symbol);
    if (!c.ok && c.rejected !== true) remaining.push(item);
  }
  if (remaining.length === 0) await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(ck).run();
  else await setMeta(env, ck, JSON.stringify(remaining));
}
