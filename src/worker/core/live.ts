// Live execution (opt-in). Only called when settings.mode === 'live'.
//
// Two venues share one live pipeline:
//  - Kraken spot adapter (EXCHANGE=kraken, default), cash and spot margin:
//      Long at 1x: buys with free USD/USDT/USDC cash (volume in quote cash, viqc). Above 1x:
//      AddOrder with `leverage` (Kraken spot margin). Exits are market orders on the opposite
//      side; at 1x the sell is capped at the free coin balance, above 1x Kraken nets the tracked
//      quantity against the margin position (FIFO).
//  - Bybit USDT linear perpetuals (EXCHANGE=bybit):
//      Long = Buy, short = Sell, 1x to 20x leverage, quantity always in base units. Exits are
//      reduce-only market orders on the opposite side, capped at the live position size.
//      Funding is booked to live positions by core/funding.ts.
//  - A failed market entry is handed to the AI fill rescue (core/rescue.ts) by the caller (owner desk).
//  - Members who go live bring their own encrypted keys (core/keys.ts) for the site's venue and
//    their orders go only to their own account. The owner's env keys are never reachable from a
//    member desk.

import { round } from '../../lib/engine';
import type { PositionRow, Settings } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, addLiveLog, getJsonMeta, loadSettings, safeJson, saveSettings, setMeta } from '../db';
import { exchangeVenue, getExchange, getExchangeInfo, isPerpVenue, venueLabel } from '../exchange/registry';
import type { ExchangeAdapter } from '../exchange/types';
import { totalCash, type CashRead } from './cash';
import { ActionError } from './common';
import { getUserExchangeCreds } from './keys';
import { OWNER_ID } from './alerts';
import type { Member } from './people';
import { flushLiveStopCleanups, refreshLiveStopForPosition, syncLiveStop } from './protect';
import type { MarketRef } from '../prices';

/** Log one live step: the owner's live_log table, or the member's own position log. */
async function logLive(env: Env, userId: string, action: string, ok: boolean, detail: string): Promise<void> {
  if (userId === OWNER_ID) await addLiveLog(env, action, ok, detail);
}

async function appendMemberLog(env: Env, userId: string, posId: number, type: string, message: string, extra: { price?: number | null; qty?: number | null } = {}): Promise<void> {
  const raw = await env.DB.prepare(`SELECT log FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<{ log: string }>();
  if (!raw) return;
  const entries = safeJson<Array<Record<string, unknown>>>(raw.log, []);
  entries.push({ ts: new Date().toISOString(), type, price: extra.price ?? null, qty: extra.qty ?? null, pnl: null, message });
  await env.DB.prepare(`UPDATE member_positions SET log = ? WHERE id = ? AND user_id = ?`).bind(JSON.stringify(entries.slice(-20)), posId, userId).run();
}

/** The live-venue adapter for a member's own saved keys, or null when they have no keys for this venue. */
export async function memberExchange(env: Env, userId: string): Promise<ExchangeAdapter | null> {
  if (userId === OWNER_ID) return getExchange(env);
  const creds = await getUserExchangeCreds(env, userId);
  return creds ? getExchange(env, creds) : null;
}

/** Free cash in a member's own live account, cached for a few seconds. */
export async function loadMemberLiveCash(env: Env, userId: string, maxAgeMs = 15_000): Promise<CashRead> {
  const venue = exchangeVenue(env) ?? ((env.EXCHANGE || 'kraken').trim().toLowerCase() || 'kraken');
  const label = venueLabel(env);
  const key = `${venue}_cash:${userId}`;
  if (maxAgeMs > 0) {
    const cached = await getJsonMeta<{ at: number; cash: { USD: number; USDT: number; USDC: number } }>(env, key);
    if (cached && cached.cash && Number.isFinite(cached.at) && Date.now() - cached.at < maxAgeMs) {
      return { ok: true, cash: cached.cash, at: new Date(cached.at).toISOString() };
    }
  }
  const ex = await memberExchange(env, userId);
  if (!ex) return { ok: false, error: `${label} API keys are not set` };
  const res = await ex.getCash();
  if (!res.ok || !res.data) return { ok: false, error: res.error || `${label} balance request failed` };
  const at = Date.now();
  await setMeta(env, key, JSON.stringify({ at, cash: res.data }));
  return { ok: true, cash: res.data, at: new Date(at).toISOString() };
}

/** Old name kept for callers and tests; loads the member's cash on the configured live venue. */
export function loadMemberKrakenCash(env: Env, userId: string, maxAgeMs = 15_000): Promise<CashRead> {
  return loadMemberLiveCash(env, userId, maxAgeMs);
}

export async function rejectLivePosition(env: Env, pos: PositionRow, reason: string, userId: string = OWNER_ID): Promise<void> {
  const now = new Date().toISOString();
  if (userId === OWNER_ID) {
    await env.DB.prepare(`UPDATE positions SET status = 'rejected', closed_at = ?, close_reason = 'live_rejected', note = ?, updated_at = ? WHERE id = ?`)
      .bind(now, reason.slice(0, 500), now, pos.id)
      .run();
    await addEvent(env, pos.id, 'live_error', { ts: now, message: reason });
    if (pos.signal_id) {
      await env.DB.prepare(`UPDATE signals SET follow_status = 'live_failed', follow_note = ? WHERE id = ?`).bind(reason.slice(0, 300), pos.signal_id).run();
    }
  } else {
    await env.DB.prepare(`UPDATE member_positions SET status = 'rejected', closed_at = ?, close_reason = 'live_rejected', note = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
      .bind(now, reason.slice(0, 500), now, pos.id, userId)
      .run();
    await appendMemberLog(env, userId, pos.id, 'live_error', reason);
  }
  await logLive(env, userId, `entry ${pos.pair}`, false, reason);
}

/** Number of live positions or live limit orders still open on a member's desk. */
export async function memberOpenLive(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = ? AND mode = 'live' AND status IN ('open', 'pending')`).bind(userId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** `rejected` = the exchange definitely refused the order (no order exists). False = outcome unknown. */
export type LiveEntryResult = { ok: true; orderId: string | null } | { ok: false; error: string; rejected: boolean };

/**
 * Send the real market order for one new live position. Long = buy, short = sell.
 * Kraken: at leverage 1 a buy spends `notional` quote cash (viqc); above 1 (or any sell) the order
 * uses the base quantity and the position's leverage.
 * Bybit: always the base quantity at the position's leverage (1-20x) and the symbol's qtyStep.
 */
export async function executeLiveEntry(env: Env, pos: PositionRow, ref: MarketRef, exOverride?: ExchangeAdapter | null, userId: string = OWNER_ID): Promise<LiveEntryResult> {
  const ex = exOverride === undefined ? getExchange(env) : exOverride;
  const perp = ref.source === 'bybit';
  const venueName = perp ? 'Bybit' : 'Kraken';
  if (!ex) return { ok: false, error: `Live mode is on but ${venueName} keys are missing`, rejected: true };
  const leverage = Math.max(1, Math.min(20, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)));
  const isLong = pos.direction === 'long';
  const side: 'BUY' | 'SELL' = isLong ? 'BUY' : 'SELL';
  const spend = pos.notional ?? 0;
  const order = await ex.placeMarketOrder({
    symbol: ref.symbol,
    side,
    qty: pos.qty,
    ...(side === 'BUY' && leverage === 1 && !perp ? { quoteAmount: spend } : {}),
    base: ref.base,
    lotDecimals: ref.lotDecimals,
    qtyStep: ref.qtyStep,
    leverage,
  });
  if (!order.ok) return { ok: false, error: order.error || `${venueName} rejected the order`, rejected: order.rejected === true };
  const now = new Date().toISOString();
  const orderId = order.data?.orderId || null;
  const levText = leverage > 1 ? `${leverage}x leverage` : perp ? '1x leverage' : 'cash, 1x';
  const exitNote = perp
    ? ` A reduce-only stop order rests on ${venueName} at the stop loss; the desk also sends the opposite order when a stop or target is hit.`
    : ' The desk sends the opposite order when a stop or target is hit.';
  const note = `LIVE ${venueName} market ${side} ${pos.pair} (${isLong ? 'long' : 'short'}) with ${round(spend, 2)} ${ref.quote} notional, ${levText}. Order ${orderId || '(no id)'}.${exitNote}`;
  if (userId === OWNER_ID) {
    await env.DB.prepare(`UPDATE positions SET exchange_order_id = ?, note = ?, updated_at = ? WHERE id = ?`).bind(orderId, note, now, pos.id).run();
    await addEvent(env, pos.id, 'live_order', { ts: now, qty: pos.qty, message: note });
  } else {
    await env.DB.prepare(`UPDATE member_positions SET exchange_order_id = ?, note = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(orderId, note, now, pos.id, userId).run();
    await appendMemberLog(env, userId, pos.id, 'live_order', note, { qty: pos.qty });
  }
  await logLive(env, userId, `${isLong ? 'buy' : 'short'} ${pos.pair}`, true, note);
  // Perpetual venue: place the exchange-side protective stop at the position's stop loss. It
  // protects the position even when the desk is offline. Best effort: a failure is logged on the
  // position and never fails the entry.
  if (perp) {
    try {
      await syncLiveStop(env, userId, { ...pos, mode: 'live', status: 'open', symbol: ref.symbol, price_source: ref.source, exchange_order_id: orderId });
    } catch {
      /* the exchange-side stop is best effort; the desk still tracks the stop itself */
    }
  }
  return { ok: true, orderId };
}

export interface LiveExitItem {
  posId: number;
  pair: string;
  symbol: string;
  base: string;
  /** Kraken asset key from AssetPairs (e.g. XXBT) for the balance lookup at 1x. */
  baseAsset?: string;
  qty: number;
  lotDecimals: number;
  /** Bybit lot step (perpetual exits). */
  qtyStep?: number;
  /** Bybit price tick (perpetual exits). */
  priceTick?: number;
  reason: string;
  at: string;
  /** Order side that closes the position: SELL closes a long, BUY closes a short. */
  side?: 'BUY' | 'SELL';
  /** Leverage the position was opened with. Above 1 on Kraken the close is a margin close; on Bybit every close is reduce-only. */
  leverage?: number;
  logged?: boolean;
}

/** Queue meta key: the owner's queue keeps its old name; each member has their own. */
export const liveQueueKey = (userId: string = OWNER_ID): string => (userId === OWNER_ID ? 'live_exit_queue' : `live_exit_queue:${userId}`);

export async function queueLiveExit(env: Env, item: LiveExitItem, userId: string = OWNER_ID): Promise<void> {
  const key = liveQueueKey(userId);
  const q = (await getJsonMeta<LiveExitItem[]>(env, key)) ?? [];
  q.push(item);
  await setMeta(env, key, JSON.stringify(q.slice(-50)));
}

/** Send closing orders for tracked live exits. A failed order stays in the queue and is retried. */
export async function processLiveExitQueue(env: Env, exOverride?: ExchangeAdapter | null, userId: string = OWNER_ID): Promise<number> {
  const key = liveQueueKey(userId);
  const q = (await getJsonMeta<LiveExitItem[]>(env, key)) ?? [];
  if (q.length === 0) return 0;
  const ex = exOverride === undefined ? getExchange(env) : exOverride;
  if (!ex) return 0;
  const label = venueLabel(env);
  const perpVenue = isPerpVenue(env);
  const remaining: LiveExitItem[] = [];
  let done = 0;
  for (const item of q) {
    const side: 'BUY' | 'SELL' = item.side ?? 'SELL';
    const leverage = Math.max(1, Math.floor(Number(item.leverage ?? 1) || 1));
    const r = await ex.closePosition({
      symbol: item.symbol,
      base: item.base,
      baseAsset: item.baseAsset,
      qty: item.qty,
      side,
      lotDecimals: item.lotDecimals,
      leverage,
      qtyStep: item.qtyStep,
      priceTick: item.priceTick,
    });
    if (r.ok) {
      done++;
      const levText = leverage > 1 ? ` at ${leverage}x` : perpVenue ? ' at 1x' : '';
      const note = `${label} market ${side} sent (${item.reason.replace(/_/g, ' ')}): ${round(item.qty, 8)} ${item.base}${levText}. Order ${r.data?.orderId || '(no id)'}.`;
      await logLive(env, userId, `${side === 'SELL' ? 'sell' : 'buy'} ${item.pair}`, true, note);
      if (userId === OWNER_ID) await addEvent(env, item.posId, 'live_exit', { message: note });
      else await appendMemberLog(env, userId, item.posId, 'live_exit', note, { qty: item.qty });
      // Keep the exchange-side stop in step: cancel it on a full close, resize it after a partial
      // exit (a target that closed only part of the position).
      try {
        await refreshLiveStopForPosition(env, userId, item.posId);
      } catch {
        /* best effort: a failed cancel goes on the cleanup list */
      }
    } else if (perpVenue && r.rejected === true && /no open .* position/i.test(String(r.error))) {
      // The venue already has no position on this symbol (liquidated, or closed by hand on the
      // venue). Retrying the close can never succeed, so report it once and drop it from the queue.
      const note = `${label} reports no open ${item.symbol} position (${item.reason.replace(/_/g, ' ')}). No close order was sent; check ${label} for a liquidation or a manual close.`;
      await logLive(env, userId, `${side === 'SELL' ? 'sell' : 'buy'} ${item.pair}`, false, note);
      if (userId === OWNER_ID) await addEvent(env, item.posId, 'live_error', { message: note });
      else await appendMemberLog(env, userId, item.posId, 'live_error', note);
      // No position left on the venue: remove any exchange-side stop that is still resting.
      try {
        await refreshLiveStopForPosition(env, userId, item.posId);
      } catch {
        /* best effort */
      }
    } else {
      remaining.push(item);
      if (!item.logged) {
        item.logged = true;
        const note = `${label} ${side} failed (${item.reason.replace(/_/g, ' ')}): ${r.error}. It will be retried on the next check.`;
        await logLive(env, userId, `${side === 'SELL' ? 'sell' : 'buy'} ${item.pair}`, false, note);
        if (userId === OWNER_ID) await addEvent(env, item.posId, 'live_error', { message: note });
        else await appendMemberLog(env, userId, item.posId, 'live_error', note);
      }
    }
  }
  await setMeta(env, key, JSON.stringify(remaining));
  // Retry exchange-side stop cancels that failed earlier.
  try {
    await flushLiveStopCleanups(env, userId, ex);
  } catch {
    /* best effort */
  }
  return done;
}

/** Flush every member's live exit queue with that member's own keys. */
export async function processMemberLiveExits(env: Env): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT key FROM meta WHERE key LIKE 'live_exit_queue:%'`).all<{ key: string }>()).results;
  let done = 0;
  for (const row of rows) {
    const userId = String(row.key).slice('live_exit_queue:'.length);
    if (!userId) continue;
    const q = await getJsonMeta<LiveExitItem[]>(env, row.key);
    if (!q || q.length === 0) continue;
    const ex = await memberExchange(env, userId);
    if (!ex) continue;
    done += await processLiveExitQueue(env, ex, userId);
  }
  return done;
}

// ---------------------------------------------------------------------------
// Turning live mode on and off
// ---------------------------------------------------------------------------

/**
 * Owner: turn live mode on. Needs the trade-only confirmation, configured keys, and a working
 * balance read. Reads the cash once right now and stores it for the first trade.
 */
export async function enableLive(env: Env, confirmTradeOnly: unknown): Promise<Settings> {
  if (confirmTradeOnly !== true) {
    throw new ActionError('You must confirm that the exchange API keys are trade-only (no withdrawal permission)');
  }
  const info = getExchangeInfo(env);
  const ex = getExchange(env);
  if (!ex || !info.configured) {
    throw new ActionError(`Live mode needs exchange API keys. Missing: ${info.missing.join(', ') || 'exchange not implemented'}`);
  }
  if (!info.canTrade) throw new ActionError(info.note);
  // Check the keys right now and read the cash the desk will trade with.
  const cash = await ex.getCash();
  if (!cash.ok || !cash.data) throw new ActionError(`${info.name} did not accept the API keys: ${cash.error || 'balance request failed'}`, 502);
  const venueKey = exchangeVenue(env) ?? info.venue;
  await setMeta(env, `${venueKey}_cash`, JSON.stringify({ at: Date.now(), cash: cash.data }));
  const total = totalCash(cash.data);
  const settings = await loadSettings(env);
  const now = new Date().toISOString();
  const next: Settings = {
    ...settings,
    mode: 'live',
    live_confirmed_trade_only: true,
    live_confirmed_at: now,
    live_enabled_at: now,
  };
  const levNote = isPerpVenue(env)
    ? `Trades use ${info.name} perpetual leverage from 1x to ${settings.max_leverage}x, long or short. Funding paid or received is booked to each live position.`
    : `Trades use the most leverage Kraken lists for each coin (at most 10x on any pair), up to ${settings.max_leverage}x.`;
  await addLiveLog(
    env,
    'live_enabled',
    true,
    `Live mode enabled by the owner on ${info.name}. Trade-only keys confirmed. Free cash: ${total.toFixed(2)} USD (USD ${cash.data.USD.toFixed(2)}, USDT ${cash.data.USDT.toFixed(2)}, USDC ${cash.data.USDC.toFixed(2)}). ${levNote}`,
  );
  return saveSettings(env, next);
}

/** Owner: back to paper mode. Never touches open positions or orders. */
export async function disableLive(env: Env): Promise<Settings> {
  const settings = await loadSettings(env);
  const next: Settings = { ...settings, mode: 'paper', live_enabled_at: null, live_confirmed_trade_only: false };
  await addLiveLog(env, 'live_disabled', true, 'Live mode disabled. Back to paper mode.');
  return saveSettings(env, next);
}

async function saveMemberLiveFields(env: Env, userId: string, patch: Record<string, unknown>): Promise<void> {
  const row = await env.DB.prepare(`SELECT settings FROM members WHERE user_id = ?`).bind(userId).first<{ settings: string }>();
  const stored = safeJson<Record<string, unknown>>(row?.settings ?? null, {});
  await env.DB.prepare(`UPDATE members SET settings = ? WHERE user_id = ?`).bind(JSON.stringify({ ...stored, ...patch }), userId).run();
}

/**
 * Member: turn their own live (copy) trading on. Needs their own saved key for the site's venue,
 * the trade-only confirm, and a working balance read from their account. Orders go only to their
 * own account.
 */
export async function enableMemberLive(env: Env, member: Member, confirmTradeOnly: unknown): Promise<Settings> {
  const label = venueLabel(env);
  if (confirmTradeOnly !== true) {
    throw new ActionError(`You must confirm that your ${label} API keys are trade-only (no withdrawal permission)`);
  }
  const ex = await memberExchange(env, member.user_id);
  if (!ex) throw new ActionError(`Add your own ${label} API key and secret in Settings → My keys first.`);
  const cash = await ex.getCash();
  if (!cash.ok || !cash.data) throw new ActionError(`${label} did not accept your API keys: ${cash.error || 'balance request failed'}`, 502);
  const venueKey = exchangeVenue(env) ?? ((env.EXCHANGE || 'kraken').trim().toLowerCase() || 'kraken');
  await setMeta(env, `${venueKey}_cash:${member.user_id}`, JSON.stringify({ at: Date.now(), cash: cash.data }));
  const now = new Date().toISOString();
  await saveMemberLiveFields(env, member.user_id, { mode: 'live', live_confirmed_trade_only: true, live_confirmed_at: now, live_enabled_at: now });
  return { ...member.settings, mode: 'live', live_confirmed_trade_only: true, live_confirmed_at: now, live_enabled_at: now };
}

/** Member: back to paper. Never touches open positions or orders on the exchange. */
export async function disableMemberLive(env: Env, member: Member): Promise<Settings> {
  await saveMemberLiveFields(env, member.user_id, { mode: 'paper', live_enabled_at: null, live_confirmed_trade_only: false });
  return { ...member.settings, mode: 'paper', live_enabled_at: null, live_confirmed_trade_only: false };
}
