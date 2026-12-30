// Live Bybit reconciliation: make the desk match what the exchange really did.
//
// 1. Entry fills. A live entry is booked with the desk's price and the configured fee estimate
//    until Bybit reports the real fills. This reads /v5/execution/list for the entry order once
//    and books the real average fill price, quantity and fee (in USDT). The desk's estimate
//    (fee_pct) is usually higher than Bybit's taker fee, so this makes the PnL honest.
// 2. Positions closed on the venue. A close done on Bybit itself (by hand in the Bybit app, a
//    liquidation, ADL or an exchange-side stop not seen by the desk) leaves the desk holding a
//    position that no longer exists. When /v5/position/list shows no position for a symbol the
//    desk still holds, the matching /v5/position/closed-pnl record closes the desk position
//    with Bybit's result.
//
// Only runs on a Bybit site (EXCHANGE=bybit) for live positions whose price source is Bybit.
// Best effort: a failed read changes nothing and is retried on the next check; every change is
// written to the position's event log (owner) or log entries (member) with Bybit's numbers.
// Exit fees of desk-sent closes are still the configured estimate (fee_pct).

import { round } from '../../lib/engine';
import type { PositionRow } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, addLiveLog, getJsonMeta, mapPosition, safeJson, setMeta } from '../db';
import { getExchange, isPerpVenue, venueLabel } from '../exchange/registry';
import type { ExchangeAdapter, OrderFill } from '../exchange/types';
import { OWNER_ID } from './alerts';
import { getUserExchangeCreds } from './keys';
import { cancelLiveStop, flushLiveStopCleanups, verifyLiveStop } from './protect';
import { notifyTools } from './tools';

const DAY_MS = 24 * 60 * 60 * 1000;
const filledKey = (userId: string, posId: number): string => `bybit_fill:${userId}:${posId}`;
const warnKey = (userId: string, posId: number): string => `bybit_close_warn:${userId}:${posId}`;
const usedKey = (userId: string): string => `bybit_closed_used:${userId}`;
const unreduced = (pos: PositionRow): boolean => Math.abs(pos.qty - pos.initial_qty) <= Math.max(1e-12, pos.initial_qty * 1e-9);

/** Write one reconciliation message to the owner's position events (or the member's own log). */
async function logReconcile(
  env: Env,
  userId: string,
  posId: number,
  type: string,
  message: string,
  extra: { price?: number | null; qty?: number | null; pnl?: number | null } = {},
): Promise<void> {
  const ts = new Date().toISOString();
  if (userId === OWNER_ID) {
    await addEvent(env, posId, type, { ts, price: extra.price ?? null, qty: extra.qty ?? null, pnl: extra.pnl ?? null, message });
    return;
  }
  const raw = await env.DB.prepare(`SELECT log FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<{ log: string }>();
  if (!raw) return;
  const entries = safeJson<Array<Record<string, unknown>>>(raw.log, []);
  entries.push({ ts, type, price: extra.price ?? null, qty: extra.qty ?? null, pnl: extra.pnl ?? null, message });
  await env.DB.prepare(`UPDATE member_positions SET log = ? WHERE id = ? AND user_id = ?`).bind(JSON.stringify(entries.slice(-20)), posId, userId).run();
}

/**
 * Total filled quantity, volume-weighted average price and net fee across fills.
 * Fees count only when charged in USDT (linear USDT perpetuals); a fee in another currency is
 * left out of the fee total. The adapter returns the documented sign: positive = paid,
 * negative = rebate received (a net rebate reduces the fee total).
 */
export function summarizeFills(fills: OrderFill[]): { qty: number; avgPrice: number; fee: number } | null {
  let qty = 0;
  let value = 0;
  let fee = 0;
  for (const f of fills) {
    if (!(f.qty > 0) || !(f.price > 0)) continue;
    qty += f.qty;
    value += f.price * f.qty;
    const cur = String(f.feeCurrency || 'USDT').toUpperCase();
    if (cur === 'USDT' || cur === '') fee += Number.isFinite(f.fee) ? f.fee : 0;
  }
  if (!(qty > 0)) return null;
  return { qty, avgPrice: value / qty, fee };
}

/**
 * Book the real Bybit fill price, quantity and fee of one entry order. Runs once per position
 * (the meta marker keeps later checks free). Returns true when the position row changed.
 */
async function reconcileFills(env: Env, userId: string, ex: ExchangeAdapter, pos: PositionRow): Promise<boolean> {
  if (!ex.getOrderFills || !pos.exchange_order_id) return false;
  const key = filledKey(userId, pos.id);
  if (await getJsonMeta(env, key)) return false;
  const filledMs = Date.parse(pos.filled_at ?? pos.created_at);
  // Bybit keeps executions for 7 days. An old open position gets no further fill lookups.
  if (!Number.isFinite(filledMs) || Date.now() - filledMs > DAY_MS) {
    await setMeta(env, key, JSON.stringify({ at: Date.now(), skipped: 'old' }));
    return false;
  }
  const r = await ex.getOrderFills(pos.exchange_order_id, pos.symbol ?? undefined);
  if (!r.ok || !Array.isArray(r.data) || r.data.length === 0) return false; // no answer or no fills yet: retry next check
  const sum = summarizeFills(r.data);
  if (!sum) return false;

  const label = venueLabel(env);
  const lev = Math.max(1, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1));
  const oldPrice = pos.entry_price ?? 0;
  const oldQty = pos.qty;
  const oldFee = Number(pos.fees ?? 0);
  // Only rewrite the entry while the trade still has its original size. Once a target or stop
  // has partly closed it, the desk's qty already reflects the exchange fills and is kept.
  const keepSize = unreduced(pos);
  const newQty = keepSize ? round(sum.qty, 8) : oldQty;
  const newPrice = round(sum.avgPrice, 8);
  const newNotional = round(newQty * newPrice, 8);
  const newMargin = round(newNotional / lev, 8);
  const newFee = round(sum.fee, 8);
  const feeDelta = round(oldFee - newFee, 8); // realized_pnl carries -fee: the estimate is replaced by the real fee
  const priceChanged = Math.abs(newPrice - oldPrice) > Math.max(1e-9, oldPrice * 1e-9);
  const qtyChanged = Math.abs(newQty - oldQty) > Math.max(1e-12, oldQty * 1e-9);
  const feeChanged = Math.abs(feeDelta) > 1e-9;

  if (!priceChanged && !qtyChanged && !feeChanged) {
    await setMeta(env, key, JSON.stringify({ at: Date.now(), price: newPrice, qty: newQty, fee: newFee }));
    return false;
  }

  const newRisk = round(newQty * Math.abs(newPrice - pos.stop_loss), 8);
  const newRealized = round(pos.realized_pnl + feeDelta, 8);
  const now = new Date().toISOString();
  if (userId === OWNER_ID) {
    await env.DB.prepare(
      `UPDATE positions SET entry_price = ?, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, fees = ?, realized_pnl = ?, updated_at = ? WHERE id = ? AND status = 'open'`,
    )
      .bind(newPrice, newQty, newQty, newNotional, newMargin, newRisk, newFee, newRealized, now, pos.id)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE member_positions SET entry_price = ?, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, fees = ?, realized_pnl = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'open'`,
    )
      .bind(newPrice, newQty, newQty, newNotional, newMargin, newRisk, newFee, newRealized, now, pos.id, userId)
      .run();
  }
  // Marker after the row was updated: a failed write is retried on the next check.
  await setMeta(env, key, JSON.stringify({ at: Date.now(), price: newPrice, qty: newQty, fee: newFee }));
  const msg = `${label} fill reconciled: ${round(newQty, 8)} ${pos.pair} at ${newPrice} (desk had ${oldPrice}), fee ${round(newFee, 6)} USDT (desk estimate ${round(oldFee, 6)} USDT).`;
  await logReconcile(env, userId, pos.id, 'fill_reconciled', msg, { price: newPrice, qty: newQty, pnl: feeDelta });
  return true;
}

/**
 * Close a desk position that Bybit has already closed (manual close in the Bybit app,
 * liquidation, ADL or an exchange stop). Needs both facts: no position on Bybit AND a matching
 * closed-PnL record that no earlier reconciliation has used. Returns true when it closed the row.
 */
async function reconcileVenueClosed(env: Env, userId: string, ex: ExchangeAdapter, pos: PositionRow): Promise<boolean> {
  if (!ex.getPosition || !ex.getClosedPnl || !pos.symbol) return false;
  const snap = await ex.getPosition(pos.symbol);
  if (!snap.ok || !snap.data) return false;
  if ((snap.data.size ?? 0) > 0) return false; // still open on Bybit
  const filledMs = Date.parse(pos.filled_at ?? pos.created_at);
  if (!Number.isFinite(filledMs)) return false;
  const now = Date.now();
  const label = venueLabel(env);
  const records = await ex.getClosedPnl(pos.symbol, filledMs - 60_000, now);
  if (!records.ok || !Array.isArray(records.data)) return false;

  const used = ((await getJsonMeta<string[]>(env, usedKey(userId))) ?? []).filter((x) => typeof x === 'string');
  const closeSide = pos.direction === 'long' ? 'SELL' : 'BUY';
  const tol = Math.max(1e-12, pos.initial_qty * 1e-9);
  const candidates = records.data
    .filter((r) => (r.updatedTime === null || r.updatedTime >= filledMs - 5_000) && (r.side === null || r.side === closeSide) && (!r.orderId || !used.includes(r.orderId)))
    .sort((a, b) => (b.updatedTime ?? 0) - (a.updatedTime ?? 0));
  const match = candidates.find((r) => Math.abs(r.qty - pos.qty) <= Math.max(pos.qty * 0.05, tol));
  if (!match) {
    // Bybit closed a position on this symbol, but no record has the size the desk tracks (for
    // example part of it was closed by hand on Bybit). Never guess at the PnL: tell the user
    // once, keep the size guard, and let them close the desk position by hand.
    if (candidates.length > 0) {
      const wk = warnKey(userId, pos.id);
      if (!(await getJsonMeta(env, wk))) {
        await setMeta(env, wk, JSON.stringify({ at: Date.now() }));
        const c = candidates[0];
        await logReconcile(
          env,
          userId,
          pos.id,
          'live_error',
          `${label} shows no open ${pos.symbol} position, but the closed PnL record is for ${round(c.qty, 8)} ${pos.pair} and the desk trade size is ${round(pos.qty, 8)}. The desk left the trade open so it does not book a wrong result. Check ${label}, then close the trade by hand.`,
        );
      }
    }
    return false;
  }

  const avgExit = match.avgExitPrice && match.avgExitPrice > 0 ? match.avgExitPrice : null;
  const exitPrice = avgExit ?? pos.current_price ?? pos.entry_price ?? null;
  const venueNet = round(match.closedPnl, 8);
  const closedMs = match.updatedTime && Number.isFinite(match.updatedTime) ? Math.min(match.updatedTime, now) : now;
  const closedAt = new Date(closedMs).toISOString();
  const nowIso = new Date(now).toISOString();
  // With no earlier partial exit, Bybit's closed PnL is the whole result of this trade (fees and
  // funding included), so the desk books exactly that. After partial exits the desk keeps what
  // it already booked and adds Bybit's result for the remaining size.
  const keepEarlier = !unreduced(pos);
  const newRealized = keepEarlier ? round(pos.realized_pnl + venueNet, 8) : venueNet;

  if (userId === OWNER_ID) {
    await env.DB.prepare(
      `UPDATE positions SET status = 'closed', qty = 0, realized_pnl = ?, current_price = ?, closed_at = ?, close_reason = 'closed_on_exchange', last_checked_at = ?, updated_at = ? WHERE id = ? AND status = 'open'`,
    )
      .bind(newRealized, exitPrice, closedAt, nowIso, nowIso, pos.id)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE member_positions SET status = 'closed', qty = 0, realized_pnl = ?, current_price = ?, closed_at = ?, close_reason = 'closed_on_exchange', last_checked_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'open'`,
    )
      .bind(newRealized, exitPrice, closedAt, nowIso, nowIso, pos.id, userId)
      .run();
  }
  // Mark the closed-PnL record as used only after the row was closed: a failed write is retried.
  if (match.orderId) {
    used.push(match.orderId);
    await setMeta(env, usedKey(userId), JSON.stringify(used.slice(-100)));
  }
  const msg = `${label} closed this position on the exchange (a close on ${label} itself or a liquidation, not a desk exit). Exit price ${exitPrice ?? 'n/a'}, size ${round(match.qty, 8)} ${pos.pair}, ${label} closed PnL ${venueNet} USDT. The desk closed the position to match ${label}.`;
  await logReconcile(env, userId, pos.id, 'venue_closed', msg, { price: exitPrice, qty: match.qty, pnl: venueNet });
  await cancelLiveStop(env, userId, pos.id);
  if (userId === OWNER_ID) {
    await addLiveLog(env, `venue close ${pos.pair}`, true, msg);
    await notifyTools(
      env,
      'trade_closed',
      { position_id: pos.id, pair: pos.pair, direction: pos.direction, price: exitPrice, pnl: newRealized, reason: 'closed_on_exchange', mode: 'live' },
      `${pos.pair} ${pos.direction} was closed on ${label} (closed on exchange, live). ${label} closed PnL ${venueNet} USDT.`,
    );
  }
  return true;
}

/** Reconcile every open live Bybit position of one account. Returns the number of changes. */
async function reconcileAccount(env: Env, userId: string, ex: ExchangeAdapter): Promise<number> {
  const rows =
    userId === OWNER_ID
      ? (
          await env.DB.prepare(`SELECT * FROM positions WHERE mode = 'live' AND price_source = 'bybit' AND status = 'open' ORDER BY id`).all<Record<string, unknown>>()
        ).results
      : (
          await env.DB.prepare(`SELECT * FROM member_positions WHERE user_id = ? AND mode = 'live' AND price_source = 'bybit' AND status = 'open' ORDER BY id`)
            .bind(userId)
            .all<Record<string, unknown>>()
        ).results;
  let changed = 0;
  // Retry exchange-side stop cancels that failed earlier (manual closes, venue closes).
  try {
    await flushLiveStopCleanups(env, userId, ex);
  } catch {
    /* best effort */
  }
  const bySymbol = new Map<string, PositionRow[]>();
  for (const raw of rows ?? []) {
    const pos = mapPosition(raw);
    if (!pos.symbol) continue;
    bySymbol.set(pos.symbol, [...(bySymbol.get(pos.symbol) ?? []), pos]);
  }
  for (const list of bySymbol.values()) {
    // 1. Real entry fills (price, qty, fee) for each open position that still needs them.
    for (const pos of list) {
      try {
        if (await reconcileFills(env, userId, ex, pos)) changed++;
      } catch {
        /* best effort: retry on the next check */
      }
    }
    // 2. Closed on the venue? One position per symbol in one-way mode: check the newest row.
    const newest = list[list.length - 1];
    let closedNewest = false;
    try {
      closedNewest = await reconcileVenueClosed(env, userId, ex, newest);
      if (closedNewest) changed++;
    } catch {
      /* best effort: retry on the next check */
    }
    // 3. Self-healing exchange-side stop for each position that is still open on the desk.
    for (const pos of list) {
      if (closedNewest && pos.id === newest.id) continue;
      try {
        await verifyLiveStop(env, userId, pos, ex);
      } catch {
        /* best effort: retry on the next check */
      }
    }
  }
  return changed;
}

/** Owner desk: reconcile live Bybit entry fills and positions closed on Bybit. */
export async function reconcileOwnerLive(env: Env): Promise<number> {
  if (!isPerpVenue(env)) return 0;
  const ex = getExchange(env);
  if (!ex) return 0;
  return reconcileAccount(env, OWNER_ID, ex);
}

/** Member desks: reconcile each member's own live Bybit positions with their own keys. */
export async function reconcileMemberLive(env: Env): Promise<number> {
  if (!isPerpVenue(env)) return 0;
  const rows = (
    await env.DB.prepare(`SELECT DISTINCT user_id FROM member_positions WHERE mode = 'live' AND price_source = 'bybit' AND status = 'open'`).all<{ user_id: string }>()
  ).results;
  let changed = 0;
  const seen = new Set<string>();
  for (const row of rows ?? []) {
    const userId = String(row.user_id ?? '');
    if (!userId) continue;
    seen.add(userId);
    try {
      const creds = await getUserExchangeCreds(env, userId);
      const ex = creds ? getExchange(env, creds) : null;
      if (!ex) continue;
      changed += await reconcileAccount(env, userId, ex);
    } catch {
      /* one member's failed read must not stop the others */
    }
  }
  // Members with no open live position left can still have a failed exchange-stop cancel to retry.
  const pending = (await env.DB.prepare(`SELECT key FROM meta WHERE key LIKE 'live_stop_cleanup:%'`).all<{ key: string }>()).results;
  for (const row of pending ?? []) {
    const userId = String(row.key ?? '').slice('live_stop_cleanup:'.length);
    if (!userId || seen.has(userId)) continue;
    try {
      const creds = await getUserExchangeCreds(env, userId);
      const ex = creds ? getExchange(env, creds) : null;
      if (ex) await flushLiveStopCleanups(env, userId, ex);
    } catch {
      /* best effort: retry on the next check */
    }
  }
  return changed;
}
