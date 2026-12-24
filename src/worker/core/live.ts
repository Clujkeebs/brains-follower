// Live execution (opt-in). Only called when settings.mode === 'live'.
// Kraken cash account rules: buys spend free cash (no leverage, no borrowing); exits are
// market sells of the tracked quantity, capped at the free balance by the adapter.
// A failed market buy is handed to the AI fill rescue (core/rescue.ts) by the caller.

import { round } from '../../lib/engine';
import type { PositionRow, Settings } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, addLiveLog, getJsonMeta, loadSettings, saveSettings, setMeta } from '../db';
import { getExchange, getExchangeInfo } from '../exchange/registry';
import { totalCash } from './cash';
import { ActionError } from './common';
import type { MarketRef } from '../prices';

export async function rejectLivePosition(env: Env, pos: PositionRow, reason: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE positions SET status = 'rejected', closed_at = ?, close_reason = 'live_rejected', note = ?, updated_at = ? WHERE id = ?`)
    .bind(now, reason.slice(0, 500), now, pos.id)
    .run();
  await addEvent(env, pos.id, 'live_error', { ts: now, message: reason });
  if (pos.signal_id) {
    await env.DB.prepare(`UPDATE signals SET follow_status = 'live_failed', follow_note = ? WHERE id = ?`).bind(reason.slice(0, 300), pos.signal_id).run();
  }
  await addLiveLog(env, `entry ${pos.pair}`, false, reason);
}

/** `rejected` = Kraken definitely refused the buy (no order exists). False = outcome unknown. */
export type LiveEntryResult = { ok: true; orderId: string | null } | { ok: false; error: string; rejected: boolean };

/**
 * Send the real Kraken market buy for one new live position (all free cash by default, no leverage).
 * The caller decides what happens when the order fails (core/rescue.ts: AI fill rescue).
 */
export async function executeLiveEntry(env: Env, pos: PositionRow, ref: MarketRef): Promise<LiveEntryResult> {
  const ex = getExchange(env);
  if (!ex) return { ok: false, error: 'Live mode is on but Kraken keys are missing', rejected: true };
  const spend = pos.notional ?? 0;
  // Market buy paid from the cash balance: viqc spends `spend` in the quote currency.
  const order = await ex.placeMarketOrder({
    symbol: ref.symbol,
    side: 'BUY',
    qty: pos.qty,
    quoteAmount: spend,
    base: ref.base,
    lotDecimals: ref.lotDecimals,
  });
  if (!order.ok) return { ok: false, error: order.error || 'Kraken rejected the order', rejected: order.rejected === true };
  const now = new Date().toISOString();
  const settings = await loadSettings(env);
  const cashLabel = settings.position_size_pct >= 100 ? 'all free cash' : `${settings.position_size_pct}% of free cash`;
  const orderId = order.data?.orderId || null;
  const note = `LIVE Kraken market BUY ${pos.pair} with ${round(spend, 2)} ${ref.quote} (${cashLabel}, max leverage 1x, no borrowing). Order ${orderId || '(no id)'}. The desk sends a Kraken market sell when a stop or target is hit.`;
  await env.DB.prepare(`UPDATE positions SET exchange_order_id = ?, note = ?, updated_at = ? WHERE id = ?`)
    .bind(orderId, note, now, pos.id)
    .run();
  await addEvent(env, pos.id, 'live_order', { ts: now, qty: pos.qty, message: note });
  await addLiveLog(env, `buy ${pos.pair}`, true, note);
  return { ok: true, orderId };
}

export interface LiveExitItem {
  posId: number;
  pair: string;
  symbol: string;
  base: string;
  /** Kraken asset key from AssetPairs (e.g. XXBT) for the balance lookup. */
  baseAsset?: string;
  qty: number;
  lotDecimals: number;
  reason: string;
  at: string;
  logged?: boolean;
}

export async function queueLiveExit(env: Env, item: LiveExitItem): Promise<void> {
  const q = (await getJsonMeta<LiveExitItem[]>(env, 'live_exit_queue')) ?? [];
  q.push(item);
  await setMeta(env, 'live_exit_queue', JSON.stringify(q.slice(-50)));
}

/** Send Kraken market sells for tracked live exits. A failed sell stays in the queue and is retried. */
export async function processLiveExitQueue(env: Env): Promise<number> {
  const q = (await getJsonMeta<LiveExitItem[]>(env, 'live_exit_queue')) ?? [];
  if (q.length === 0) return 0;
  const ex = getExchange(env);
  if (!ex) return 0;
  const remaining: LiveExitItem[] = [];
  let done = 0;
  for (const item of q) {
    const r = await ex.closePosition({
      symbol: item.symbol,
      base: item.base,
      baseAsset: item.baseAsset,
      qty: item.qty,
      side: 'SELL',
      lotDecimals: item.lotDecimals,
    });
    if (r.ok) {
      done++;
      const note = `Kraken market SELL sent (${item.reason.replace(/_/g, ' ')}): ${round(item.qty, 8)} ${item.base}. Order ${r.data?.orderId || '(no id)'}.`;
      await addLiveLog(env, `sell ${item.pair}`, true, note);
      await addEvent(env, item.posId, 'live_exit', { message: note });
    } else {
      remaining.push(item);
      if (!item.logged) {
        item.logged = true;
        const note = `Kraken sell failed (${item.reason.replace(/_/g, ' ')}): ${r.error}. It will be retried on the next check.`;
        await addLiveLog(env, `sell ${item.pair}`, false, note);
        await addEvent(env, item.posId, 'live_error', { message: note });
      }
    }
  }
  await setMeta(env, 'live_exit_queue', JSON.stringify(remaining));
  return done;
}

/**
 * Turn live mode on. Needs the trade-only confirmation, configured keys, and a working
 * Kraken balance read. Reads the cash once right now and stores it for the first trade.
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
  if (!cash.ok || !cash.data) throw new ActionError(`Kraken did not accept the API keys: ${cash.error || 'balance request failed'}`, 502);
  await setMeta(env, 'kraken_cash', JSON.stringify({ at: Date.now(), cash: cash.data }));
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
  await addLiveLog(
    env,
    'live_enabled',
    true,
    `Live mode enabled by the owner on ${info.name}. Trade-only keys confirmed. Free cash: ${total.toFixed(2)} USD (USD ${cash.data.USD.toFixed(2)}, USDT ${cash.data.USDT.toFixed(2)}, USDC ${cash.data.USDC.toFixed(2)}).`,
  );
  return saveSettings(env, next);
}

/** Back to paper mode. Never touches open positions or orders. */
export async function disableLive(env: Env): Promise<Settings> {
  const settings = await loadSettings(env);
  const next: Settings = { ...settings, mode: 'paper', live_enabled_at: null, live_confirmed_trade_only: false };
  await addLiveLog(env, 'live_disabled', true, 'Live mode disabled. Back to paper mode.');
  return saveSettings(env, next);
}
