// Perpetual funding sync (Bybit USDT linear perpetuals, live positions only).
//
// Every live Bybit position pays or receives funding while it is open. The exchange books the
// funding fee to the account; this module reads those settlements from the Bybit transaction log
// (type SETTLEMENT) and adds each one to the realized PnL of the desk position that was open on
// that symbol at the settlement time. It also writes a 'funding' event (owner) or log entry
// (member), so the desk PnL matches the perp model: fees, funding, stop and targets.
//
// Safety:
//  - Only runs on a Bybit site (EXCHANGE=bybit) and only when the account has live Bybit positions
//    opened or closed in the last 7 days. Paper desks and Kraken sites do nothing here.
//  - Best effort: a failed read never breaks the position check and is retried on the next run.
//  - Settlements are keyed by their Bybit record id; a rolling cursor (with 60s overlap) and the
//    saved id list stop the same funding record from being booked twice.
//  - A settlement is matched to the newest live position on the same symbol that was open at the
//    settlement time (opened at or before it, still open or closed at or after it). Settlements
//    for symbols the desk did not trade are ignored.

import { round } from '../../lib/engine';
import type { Env } from '../env';
import { addEvent, getJsonMeta, safeJson, setMeta } from '../db';
import { getExchange, isPerpVenue } from '../exchange/registry';
import type { ExchangeAdapter, FundingPayment } from '../exchange/types';
import { OWNER_ID } from './alerts';
import { memberExchange } from './live';

/** Bybit transaction-log queries cover at most 7 days. */
const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** Re-read the last minute on each run, so a settlement that lands late is still seen. */
const OVERLAP_MS = 60_000;
const MAX_IDS = 100;

interface FundingCursor {
  /** Time of the last successful read (ms). */
  at: number;
  /** Settlement record ids already booked (or seen) in the overlap window. */
  ids: string[];
}

interface TrackedPosition {
  id: number;
  pair: string;
  symbol: string;
  openedMs: number;
  /** null = still open. */
  closedMs: number | null;
  /** 'closed_on_exchange' = the venue closed it and the booked closed-PnL already includes funding. */
  closeReason: string | null;
}

const cursorKey = (userId: string): string => (userId === OWNER_ID ? 'bybit_funding_cursor' : `bybit_funding_cursor:${userId}`);

function mapTracked(rows: Array<Record<string, unknown>>): TrackedPosition[] {
  const out: TrackedPosition[] = [];
  for (const r of rows) {
    const openedMs = Date.parse(String(r.filled_at ?? r.created_at ?? ''));
    const closedMs = r.status === 'open' || !r.closed_at ? null : Date.parse(String(r.closed_at));
    if (!Number.isFinite(openedMs)) continue;
    out.push({
      id: Number(r.id),
      pair: String(r.pair ?? ''),
      symbol: String(r.symbol ?? '').toUpperCase(),
      openedMs,
      closedMs: closedMs !== null && Number.isFinite(closedMs) ? closedMs : null,
      closeReason: (r.close_reason as string | null) ?? null,
    });
  }
  return out;
}

/** Live Bybit positions (open, or closed at or after sinceIso) for one account. */
async function loadTrackedPositions(env: Env, userId: string, sinceIso: string): Promise<TrackedPosition[]> {
  if (userId === OWNER_ID) {
    const rows = (
      await env.DB.prepare(
        `SELECT id, pair, symbol, status, filled_at, created_at, closed_at, close_reason FROM positions
         WHERE mode = 'live' AND price_source = 'bybit' AND (status = 'open' OR (closed_at IS NOT NULL AND closed_at >= ?))`,
      )
        .bind(sinceIso)
        .all<Record<string, unknown>>()
    ).results;
    return mapTracked(rows ?? []);
  }
  const rows = (
    await env.DB.prepare(
      `SELECT id, pair, symbol, status, filled_at, created_at, closed_at FROM member_positions
       WHERE user_id = ? AND mode = 'live' AND price_source = 'bybit' AND (status = 'open' OR (closed_at IS NOT NULL AND closed_at >= ?))`,
    )
      .bind(userId, sinceIso)
      .all<Record<string, unknown>>()
  ).results;
  return mapTracked(rows ?? []);
}

async function bookFunding(env: Env, userId: string, pos: TrackedPosition, fp: FundingPayment): Promise<void> {
  const amount = round(fp.amount, 8);
  const ts = new Date(fp.time).toISOString();
  const msg = `Funding ${amount >= 0 ? 'received' : 'paid'}: ${round(Math.abs(amount), 6)} ${fp.currency || 'USDT'} on ${pos.pair} (${fp.symbol}).`;
  if (userId === OWNER_ID) {
    await env.DB.prepare(`UPDATE positions SET realized_pnl = ROUND(COALESCE(realized_pnl, 0) + ?, 8) WHERE id = ?`).bind(amount, pos.id).run();
    await addEvent(env, pos.id, 'funding', { ts, pnl: amount, message: msg });
    return;
  }
  const raw = await env.DB.prepare(`SELECT log FROM member_positions WHERE id = ? AND user_id = ?`).bind(pos.id, userId).first<{ log: string }>();
  const entries = safeJson<Array<Record<string, unknown>>>(raw?.log ?? null, []);
  entries.push({ ts, type: 'funding', price: null, qty: null, pnl: amount, message: msg });
  await env.DB.prepare(`UPDATE member_positions SET realized_pnl = ROUND(COALESCE(realized_pnl, 0) + ?, 8), log = ? WHERE id = ? AND user_id = ?`)
    .bind(amount, JSON.stringify(entries.slice(-20)), pos.id, userId)
    .run();
}

/** Read new funding settlements for one account and add them to its live Bybit positions. */
async function syncAccountFunding(env: Env, userId: string, ex: ExchangeAdapter): Promise<number> {
  if (!ex.getFundingPayments) return 0;
  const now = Date.now();
  const key = cursorKey(userId);
  const cursor = await getJsonMeta<FundingCursor>(env, key);
  const cursorAt = cursor && Number.isFinite(cursor.at) && cursor.at > 0 ? cursor.at : 0;
  const start = cursorAt > 0 ? Math.max(0, cursorAt - OVERLAP_MS) : now - LOOKBACK_MS;
  if (start >= now) return 0;
  // Positions that could match a settlement at or after `start`.
  const positions = await loadTrackedPositions(env, userId, new Date(start).toISOString());
  if (positions.length === 0) return 0;
  const res = await ex.getFundingPayments(start, now);
  if (!res.ok || !Array.isArray(res.data)) return 0; // failed read: cursor stays, next run retries the same window

  const seen = new Set<string>(Array.isArray(cursor?.ids) ? cursor!.ids : []);
  const ids: string[] = [...seen].slice(-MAX_IDS);
  let booked = 0;
  for (const fp of res.data) {
    const rid = fp.id || `${fp.symbol}:${fp.time}:${fp.amount}`;
    if (seen.has(rid)) continue;
    seen.add(rid);
    ids.push(rid);
    if (ids.length > MAX_IDS) ids.shift();
    const symbol = String(fp.symbol ?? '').toUpperCase();
    const amount = Number(fp.amount);
    if (!symbol || !Number.isFinite(amount) || amount === 0) continue;
    // A position the venue itself closed (liquidation, ADL, app close) had its whole result
    // replaced by Bybit's closed-PnL, which already includes funding. Booking funding on top
    // would double-count it, so those rows are skipped.
    const match = positions
      .filter(
        (p) =>
          p.symbol === symbol &&
          p.openedMs <= fp.time &&
          (p.closedMs === null || p.closedMs >= fp.time) &&
          p.closeReason !== 'closed_on_exchange',
      )
      .sort((a, b) => b.openedMs - a.openedMs)[0];
    if (!match) continue;
    await bookFunding(env, userId, match, { ...fp, symbol, amount });
    booked++;
  }
  // High-water mark: the newest settlement time returned (never later than now). A settlement
  // that lands late keeps the next window open around its own time; with no records the cursor
  // moves to now so the next run does not rescan the full lookback.
  const newest = res.data.reduce((max, fp) => {
    const t = Number(fp.time);
    return Number.isFinite(t) && t > max ? t : max;
  }, 0);
  const nextAt = newest > 0 ? Math.min(now, Math.max(cursorAt, newest)) : now;
  await setMeta(env, key, JSON.stringify({ at: nextAt, ids: ids.slice(-MAX_IDS) } satisfies FundingCursor));
  return booked;
}

/** Owner desk: book new Bybit funding settlements. Does nothing on other venues or without live Bybit positions. */
export async function syncOwnerFunding(env: Env): Promise<number> {
  if (!isPerpVenue(env)) return 0;
  const ex = getExchange(env);
  if (!ex || !ex.getFundingPayments) return 0;
  const sinceIso = new Date(Date.now() - LOOKBACK_MS).toISOString();
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM positions WHERE mode = 'live' AND price_source = 'bybit' AND (status = 'open' OR (closed_at IS NOT NULL AND closed_at >= ?))`,
  )
    .bind(sinceIso)
    .first<{ n: number }>();
  if (!Number(row?.n ?? 0)) return 0;
  return syncAccountFunding(env, OWNER_ID, ex);
}

/** Member desks: book new Bybit funding settlements for each member with recent live Bybit positions. */
export async function syncMemberFunding(env: Env): Promise<number> {
  if (!isPerpVenue(env)) return 0;
  const sinceIso = new Date(Date.now() - LOOKBACK_MS).toISOString();
  const rows = (
    await env.DB.prepare(
      `SELECT DISTINCT user_id FROM member_positions WHERE mode = 'live' AND price_source = 'bybit' AND (status = 'open' OR (closed_at IS NOT NULL AND closed_at >= ?))`,
    )
      .bind(sinceIso)
      .all<{ user_id: string }>()
  ).results;
  let booked = 0;
  for (const row of rows ?? []) {
    const userId = String(row.user_id ?? '');
    if (!userId) continue;
    try {
      const ex = await memberExchange(env, userId);
      if (!ex || !ex.getFundingPayments) continue;
      booked += await syncAccountFunding(env, userId, ex);
    } catch {
      /* one member's funding read failure must not stop the others */
    }
  }
  return booked;
}

