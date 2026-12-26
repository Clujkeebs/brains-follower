// Memecoin terminal connector: runtime store, webhook intake, feed polling and status.
//
// A memecoin terminal (Axiom, GMGN, Photon, BullX, Trojan, a local bot or a custom script)
// sends calls to a per-connection webhook, and an optional JSON feed URL can be polled during
// sync. Calls become posts and signals with the synthetic channel terminal:<id>, then go
// through the same AI review, AI trade call and desk rules as Telegram signals. Execution
// follows the same max-leverage long/short rules as Telegram signals (spot margin where
// Kraken allows it, 1x cash otherwise); tokens not listed on Kraken are stored and shown,
// but no trade is taken.
//
// Secrets: the webhook secret is only an intake token. It never gives access to exchange
// keys or a wallet. Never ask for a wallet seed phrase or private key.

import { extractTerminalItems, normalizeTerminalCall, type NormalizedTerminalCall } from '../../lib/terminal';
import {
  findTerminal,
  MAX_TERMINALS,
  normalizeTerminalInput,
  normalizeTerminalList,
  TERMINALS_KEY,
  terminalChannel,
  type TerminalConfig,
  type TerminalInput,
} from '../../config/terminals';
import type { Settings, TerminalStatus } from '../../lib/types';
import { reviewSignalPost } from '../ai';
import { readEnv } from '../ai/models';
import { getJsonMeta, getMeta, loadSettings, mapSignal, safeJson, setMeta } from '../db';
import type { Env } from '../env';
import { makePriceContext } from '../prices';
import { timingSafeEqual } from '../auth';
import { bumpAnalytics } from './analytics';
import { ActionError } from './common';
import { followSignal } from './follow';

export const MAX_TERMINAL_ITEMS = 50;
export const MAX_TERMINAL_BODY_BYTES = 512 * 1024;
/** Calls older than this are stored as history and not followed. */
export const TERMINAL_STALE_MS = 15 * 60 * 1000;

const STATE_PREFIX = 'terminal_state:';
const POLL_PREFIX = 'terminal_poll:';
const BOOT_PREFIX = 'terminal_bootstrapped:';
const EVENT_PREFIX = 'terminal_last_event:';

interface TerminalStateMeta {
  last_webhook_at: number | null;
  last_webhook_ok: boolean | null;
  last_webhook_error: string;
}

interface TerminalPollMeta {
  at: number;
  ok: boolean;
  error: string;
  new: number;
}

export interface TerminalItemResult {
  externalId: string;
  history: boolean;
  status: string | null;
  note: string | null;
  error?: string;
}

export interface TerminalIngestSummary {
  accepted: number;
  history: number;
  duplicates: number;
  skipped: number;
  newSignals: number;
  results: TerminalItemResult[];
  errors: string[];
}

export interface TerminalWebhookResult extends TerminalIngestSummary {
  ok: true;
  terminal: { id: string; name: string };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** All configured terminal connections. */
export async function loadTerminals(env: Env): Promise<TerminalConfig[]> {
  return normalizeTerminalList(await getJsonMeta<unknown>(env, TERMINALS_KEY));
}

async function saveTerminals(env: Env, list: TerminalConfig[]): Promise<TerminalConfig[]> {
  const clean = normalizeTerminalList(list);
  await setMeta(env, TERMINALS_KEY, JSON.stringify(clean));
  return clean;
}

/**
 * Add a terminal, or update one with the same id or name. A blank secret keeps the current
 * secret on update and generates a new one for a new terminal. Returns the saved list.
 */
export async function addDeskTerminal(env: Env, input: TerminalInput): Promise<TerminalConfig[]> {
  const list = await loadTerminals(env);
  const rawId = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  const rawName = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const current = list.find((t) => (rawId && t.id === rawId) || (rawName && t.name.toLowerCase() === rawName)) ?? null;
  let next: TerminalConfig;
  try {
    next = normalizeTerminalInput(input, list, current ?? undefined);
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : 'Invalid terminal');
  }
  if (!current && list.length >= MAX_TERMINALS) throw new ActionError(`At most ${MAX_TERMINALS} terminal connections can be added`);
  const saved = current ? list.map((t) => (t.id === current.id ? next : t)) : [...list, next];
  return saveTerminals(env, saved);
}

/** Remove a terminal from the list. Stored posts, signals and positions stay. */
export async function removeDeskTerminal(env: Env, rawId: unknown): Promise<TerminalConfig[]> {
  const list = await loadTerminals(env);
  const match = findTerminal(list, rawId);
  if (!match) throw new ActionError(`Unknown terminal: ${String(rawId ?? '')}`);
  return saveTerminals(
    env,
    list.filter((t) => t.id !== match.id),
  );
}

/** Switch one terminal on or off. A disabled terminal rejects webhooks (403) and is not polled. */
export async function setDeskTerminalEnabled(env: Env, rawId: unknown, enabled: unknown): Promise<TerminalConfig[]> {
  if (typeof enabled !== 'boolean') throw new ActionError('Terminal on/off needs true or false');
  const list = await loadTerminals(env);
  const match = findTerminal(list, rawId);
  if (!match) throw new ActionError(`Unknown terminal: ${String(rawId ?? '')}`);
  return saveTerminals(
    env,
    list.map((t) => (t.id === match.id ? { ...t, enabled } : t)),
  );
}

/** Terminals that are switched on. */
export async function activeTerminalList(env: Env): Promise<TerminalConfig[]> {
  return (await loadTerminals(env)).filter((t) => t.enabled);
}

async function patchState(env: Env, id: string, patch: Partial<TerminalStateMeta>): Promise<void> {
  const key = `${STATE_PREFIX}${id}`;
  const old = (await getJsonMeta<TerminalStateMeta>(env, key)) ?? { last_webhook_at: null, last_webhook_ok: null, last_webhook_error: '' };
  await setMeta(env, key, JSON.stringify({ ...old, ...patch }));
}

async function setLastEvent(env: Env, id: string, postedAt: string): Promise<void> {
  const key = `${EVENT_PREFIX}${id}`;
  const old = await getMeta(env, key);
  if (!old || postedAt > old) await setMeta(env, key, postedAt);
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

// ---------------------------------------------------------------------------
// Ingest: normalize, store, dedupe, then follow fresh signals
// ---------------------------------------------------------------------------

async function insertTerminalSignal(
  env: Env,
  channel: string,
  messageId: number,
  call: NormalizedTerminalCall,
  followStatus: string,
  followNote: string | null,
  nowIso: string,
): Promise<void> {
  const p = call.parsed;
  await env.DB.prepare(
    `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET
       kind=excluded.kind, pair=excluded.pair, direction=excluded.direction, entry_type=excluded.entry_type, entry=excluded.entry,
       entry_low=excluded.entry_low, entry_high=excluded.entry_high, stop_loss=excluded.stop_loss, take_profits=excluded.take_profits,
       leverage=excluded.leverage, confidence=excluded.confidence, needs_review=excluded.needs_review, issues=excluded.issues,
       suggested_capital_pct=excluded.suggested_capital_pct, management=excluded.management, parsed_at=excluded.parsed_at`,
  )
    .bind(
      `${channel}:${call.externalId}`,
      channel,
      messageId,
      p.kind,
      p.pair,
      p.direction,
      p.entryType,
      p.entry,
      p.entryLow,
      p.entryHigh,
      p.stopLoss,
      JSON.stringify(p.takeProfits),
      p.leverage,
      p.confidence,
      p.needsReview ? 1 : 0,
      JSON.stringify(p.issues),
      p.suggestedCapitalPct,
      followStatus,
      followNote,
      p.management ? JSON.stringify(p.management) : null,
      nowIso,
    )
    .run();
}

function initialTerminalStatus(call: NormalizedTerminalCall): { status: string; note: string | null } {
  const p = call.parsed;
  if (p.kind === 'management') return { status: 'notice', note: 'Management post. Not applied automatically; use the position buttons if it fits.' };
  if (p.kind === 'noise') return { status: 'ignored', note: null };
  if (p.needsReview) return { status: 'needs_review', note: p.issues.join('; ') || 'Low confidence parse' };
  return { status: 'new', note: null };
}

/**
 * Store and (for fresh items) follow one batch of terminal calls. Shared by webhook intake
 * and feed polling. When `historyAll` is true every item is stored as backfill and not followed.
 */
async function ingestTerminalItems(
  env: Env,
  settings: Settings,
  terminal: TerminalConfig,
  rawItems: unknown[],
  historyAll: boolean,
  historyNote: string,
): Promise<TerminalIngestSummary> {
  const channel = terminalChannel(terminal.id);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const summary: TerminalIngestSummary = { accepted: 0, history: 0, duplicates: 0, skipped: 0, newSignals: 0, results: [], errors: [] };
  if (rawItems.length === 0) return summary;
  if (rawItems.length > MAX_TERMINAL_ITEMS) {
    summary.errors.push(`Only the first ${MAX_TERMINAL_ITEMS} of ${rawItems.length} items were read`);
  }
  const items = rawItems.slice(0, MAX_TERMINAL_ITEMS);
  let seq = Number((await getMeta(env, `terminal_seq:${channel}`)) || 0);
  const seqStart = seq;
  let latestEvent: string | null = null;
  const freshIds: number[] = [];

  for (let i = 0; i < items.length; i++) {
    let call: NormalizedTerminalCall | null;
    try {
      call = normalizeTerminalCall(items[i], { sourceName: terminal.name, now: nowMs });
    } catch (e) {
      summary.skipped++;
      const msg = `Item ${i + 1}: ${errMsg(e)}`;
      summary.errors.push(msg);
      summary.results.push({ externalId: '', history: false, status: null, note: null, error: msg });
      continue;
    }
    if (!call) {
      summary.skipped++;
      const msg = `Item ${i + 1}: no signal fields or text found`;
      summary.errors.push(msg);
      summary.results.push({ externalId: '', history: false, status: null, note: null, error: msg });
      continue;
    }
    const uid = `${channel}:${call.externalId}`;
    const existing = await env.DB.prepare(`SELECT 1 AS x FROM posts WHERE uid = ?`).bind(uid).first<{ x: number }>();
    if (existing) {
      summary.duplicates++;
      summary.results.push({ externalId: call.externalId, history: false, status: null, note: 'Already received; not stored again.' });
      continue;
    }
    const postedMs = Date.parse(call.postedAt);
    const stale = Number.isFinite(postedMs) && nowMs - postedMs > TERMINAL_STALE_MS;
    const history = historyAll || stale;
    seq++;
    const messageId = seq;
    await env.DB.prepare(
      `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`,
    )
      .bind(uid, messageId, channel, call.text, call.postedAt, call.url ?? '', nowIso, nowIso)
      .run();
    await env.DB.prepare(`INSERT INTO post_revisions (uid, message_id, revision, text, seen_at) VALUES (?, ?, 1, ?, ?)`).bind(uid, messageId, call.text, nowIso).run();

    let init: { status: string; note: string | null };
    if (history) init = { status: 'backfill', note: historyNote };
    else init = initialTerminalStatus(call);
    await insertTerminalSignal(env, channel, messageId, call, init.status, init.note, nowIso);
    summary.accepted++;
    summary.results.push({ externalId: call.externalId, history, status: init.status, note: init.note });
    if (history) summary.history++;
    else {
      summary.newSignals++;
      const row = await env.DB.prepare(`SELECT id FROM signals WHERE uid = ?`).bind(uid).first<{ id: number }>();
      if (row) freshIds.push(Number(row.id));
    }
    if (!latestEvent || call.postedAt > latestEvent) latestEvent = call.postedAt;
  }

  if (seq !== seqStart) await setMeta(env, `terminal_seq:${channel}`, String(seq));
  if (latestEvent) await setLastEvent(env, terminal.id, latestEvent);

  if (freshIds.length > 0) {
    const ctx = makePriceContext(env);
    for (const id of freshIds) {
      const raw = await env.DB.prepare(
        `SELECT s.*, p.edited_at, p.text AS post_text, p.posted_at, p.url, p.revision, p.first_seen_at, p.last_seen_at, p.images AS post_images
         FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.id = ?`,
      )
        .bind(id)
        .first<Record<string, unknown>>();
      if (!raw) continue;
      const sig = mapSignal(raw);
      try {
        if (sig.kind === 'signal') {
          const review = await reviewSignalPost(env, sig, { text: String(raw.post_text ?? ''), images: safeJson<string[]>(raw.post_images as string | null, []) });
          await env.DB.prepare(`UPDATE signals SET ai_review = ? WHERE id = ?`).bind(JSON.stringify(review), sig.id).run();
          sig.ai_review = review;
        }
        await followSignal(env, settings, sig, ctx);
      } catch (e) {
        summary.errors.push(`Follow ${sig.pair ?? 'signal'}: ${errMsg(e)}`);
      }
      const after = await env.DB.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).bind(id).first<{ follow_status: string; follow_note: string | null }>();
      // Match the result row by uid through the posts table, not by guessing from status text.
      const post = await env.DB.prepare(`SELECT uid FROM posts WHERE channel = ? AND message_id = ?`).bind(channel, sig.message_id).first<{ uid: string }>();
      const ext = post?.uid ? post.uid.slice(channel.length + 1) : '';
      const target = summary.results.find((r) => r.externalId === ext);
      if (target) {
        target.status = after?.follow_status ?? target.status;
        target.note = after?.follow_note ?? target.note;
      }
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Webhook intake
// ---------------------------------------------------------------------------

function webhookSecretFromRequest(request: Request): string {
  const direct = (request.headers.get('x-terminal-secret') || '').trim();
  if (direct) return direct;
  const auth = (request.headers.get('authorization') || '').trim();
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

/**
 * Handle POST /api/terminal/webhook. Finds the connection by its webhook secret, rejects
 * disabled connections (403) and wrong secrets (401), then stores and follows the calls.
 */
export async function ingestTerminalWebhook(env: Env, secret: string, payload: unknown): Promise<TerminalWebhookResult> {
  const list = await loadTerminals(env);
  const candidate = secret.trim();
  let match: TerminalConfig | null = null;
  let disabledMatch = false;
  for (const t of list) {
    const same = timingSafeEqual(candidate, t.secret);
    if (same) {
      if (t.enabled) match = match ?? t;
      else disabledMatch = true;
    }
  }
  if (!match) {
    if (disabledMatch) throw new ActionError('This terminal is switched off. Switch it on in Settings → Terminals.', 403);
    throw new ActionError('Invalid terminal secret', 401);
  }
  if (candidate.length === 0) throw new ActionError('Invalid terminal secret', 401);
  const items = extractTerminalItems(payload);
  if (items.length === 0) throw new ActionError('Send a signal object, an array of signals, or {"signals":[...]}');
  const settings = await loadSettings(env);
  try {
    const summary = await ingestTerminalItems(env, settings, match, items, false, 'Older than 15 minutes; shown but not followed.');
    const note = summary.errors.length > 0 ? summary.errors.slice(0, 2).join(' | ') : '';
    await patchState(env, match.id, { last_webhook_at: Date.now(), last_webhook_ok: summary.accepted > 0 || summary.errors.length === 0, last_webhook_error: note });
    await bumpAnalytics(env, { terminal_webhooks: 1, signals_new: summary.newSignals });
    return { ok: true, terminal: { id: match.id, name: match.name }, ...summary };
  } catch (e) {
    await patchState(env, match.id, { last_webhook_at: Date.now(), last_webhook_ok: false, last_webhook_error: errMsg(e) });
    throw e;
  }
}

/** Route wrapper for the public webhook endpoint: enforces the body limit and reads auth headers. */
export async function handleTerminalWebhookRequest(env: Env, request: Request): Promise<TerminalWebhookResult> {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_TERMINAL_BODY_BYTES) throw new ActionError('Webhook body is too large (max 512 KB)', 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_TERMINAL_BODY_BYTES) throw new ActionError('Webhook body is too large (max 512 KB)', 413);
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new ActionError('Webhook body is not valid JSON');
  }
  return ingestTerminalWebhook(env, webhookSecretFromRequest(request), payload);
}

// ---------------------------------------------------------------------------
// Feed polling and connection test
// ---------------------------------------------------------------------------

async function fetchTerminalFeed(env: Env, terminal: TerminalConfig): Promise<{ items: unknown[]; status: number }> {
  if (!terminal.feedUrl) throw new ActionError('No feed URL is set for this terminal');
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'SignalDesk terminal connector' };
  if (terminal.keyEnv) {
    const key = readEnv(env, terminal.keyEnv).trim();
    if (!key) throw new ActionError(`Key env ${terminal.keyEnv} is not set in the worker environment`);
    headers.authorization = `Bearer ${key}`;
  }
  const res = await fetch(terminal.feedUrl, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Feed answered HTTP ${res.status}`);
  const text = await res.text();
  if (new TextEncoder().encode(text).length > MAX_TERMINAL_BODY_BYTES) throw new Error('Feed response is too large (max 512 KB)');
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Feed did not return valid JSON');
  }
  const items = extractTerminalItems(payload);
  // An empty object/array is a valid empty feed, not an error.
  if (items.length === 1 && items[0] && typeof items[0] === 'object' && !Array.isArray(items[0]) && Object.keys(items[0] as Record<string, unknown>).length === 0) {
    return { items: [], status: res.status };
  }
  return { items, status: res.status };
}

export interface TerminalFeedPollResult {
  /** Number of enabled feed terminals polled. */
  polled: number;
  /** Fresh signals accepted from feeds (not history, not duplicates). */
  newSignals: number;
  errors: string[];
}

/**
 * Poll every enabled terminal that has a feed URL. The first successful poll of a terminal
 * stores its items as history (backfill, not followed); later polls follow fresh calls.
 */
export async function pollTerminalFeeds(env: Env, settings: Settings): Promise<TerminalFeedPollResult> {
  const result: TerminalFeedPollResult = { polled: 0, newSignals: 0, errors: [] };
  const enabled = await activeTerminalList(env);
  for (const terminal of enabled) {
    if (!terminal.feedUrl) continue;
    result.polled++;
    try {
      const feed = await fetchTerminalFeed(env, terminal);
      const bootKey = `${BOOT_PREFIX}${terminal.id}`;
      const bootstrapped = (await getMeta(env, bootKey)) !== null;
      const summary = await ingestTerminalItems(
        env,
        settings,
        terminal,
        feed.items,
        !bootstrapped,
        'Loaded on first feed poll. History is shown but not followed.',
      );
      if (!bootstrapped) await setMeta(env, bootKey, new Date().toISOString());
      result.newSignals += summary.newSignals;
      const note = summary.errors.length > 0 ? summary.errors.slice(0, 2).join(' | ') : '';
      const meta: TerminalPollMeta = { at: Date.now(), ok: true, error: note, new: summary.newSignals };
      await setMeta(env, `${POLL_PREFIX}${terminal.id}`, JSON.stringify(meta));
    } catch (e) {
      const msg = errMsg(e);
      const meta: TerminalPollMeta = { at: Date.now(), ok: false, error: msg, new: 0 };
      await setMeta(env, `${POLL_PREFIX}${terminal.id}`, JSON.stringify(meta));
      result.errors.push(`${terminal.name}: ${msg}`);
    }
  }
  // New signals are counted once by runSync (signals_new); only the feed poll counter is added here.
  if (result.polled > 0) await bumpAnalytics(env, { terminal_feed_polls: result.polled });
  return result;
}

/** Test one terminal connection. Feed terminals: fetch the feed and report the item count. */
export async function testDeskTerminal(env: Env, rawId: unknown): Promise<{ ok: boolean; message: string }> {
  const list = await loadTerminals(env);
  const terminal = findTerminal(list, rawId);
  if (!terminal) throw new ActionError('Unknown terminal');
  if (!terminal.enabled) return { ok: false, message: 'This terminal is switched off. Webhook calls get 403 until you switch it on.' };
  if (terminal.feedUrl) {
    try {
      const feed = await fetchTerminalFeed(env, terminal);
      const n = feed.items.length;
      return { ok: true, message: `Feed answered HTTP ${feed.status} with ${n} item${n === 1 ? '' : 's'}. The first successful sync poll loads them as history; later calls are followed.` };
    } catch (e) {
      return { ok: false, message: errMsg(e) };
    }
  }
  return { ok: true, message: 'Webhook is ready. Send calls to /api/terminal/webhook with the x-terminal-secret header (or Authorization: Bearer).' };
}

// ---------------------------------------------------------------------------
// Status for the dashboard
// ---------------------------------------------------------------------------

/** One TerminalStatus per configured connection, including feed/webhook state and signal count. */
export async function buildTerminalStatuses(env: Env, list?: TerminalConfig[]): Promise<TerminalStatus[]> {
  const terminals = list ?? (await loadTerminals(env));
  let counts: Array<{ channel: string; n: number }> = [];
  try {
    counts = (await env.DB.prepare(`SELECT channel, COUNT(*) AS n FROM signals WHERE channel LIKE 'terminal:%' GROUP BY channel`).all<{ channel: string; n: number }>()).results;
  } catch {
    counts = [];
  }
  const out: TerminalStatus[] = [];
  for (const t of terminals) {
    const state = await getJsonMeta<TerminalStateMeta>(env, `${STATE_PREFIX}${t.id}`);
    const poll = await getJsonMeta<TerminalPollMeta>(env, `${POLL_PREFIX}${t.id}`);
    out.push({
      id: t.id,
      name: t.name,
      enabled: t.enabled,
      channel: terminalChannel(t.id),
      feedUrl: t.feedUrl,
      keyEnv: t.keyEnv,
      keySet: t.keyEnv ? readEnv(env, t.keyEnv).trim().length > 0 : null,
      secretSet: true,
      webhookSecret: t.secret,
      signal_count: Number(counts.find((r) => r.channel === terminalChannel(t.id))?.n ?? 0),
      last_event_at: (await getMeta(env, `${EVENT_PREFIX}${t.id}`)) || null,
      last_webhook_at: state?.last_webhook_at ? new Date(state.last_webhook_at).toISOString() : null,
      last_webhook_ok: state ? state.last_webhook_ok : null,
      last_webhook_error: state?.last_webhook_error || null,
      last_poll_at: poll?.at ? new Date(poll.at).toISOString() : null,
      last_poll_ok: poll ? !!poll.ok : null,
      last_poll_error: poll?.error || null,
      last_poll_new: poll && typeof poll.new === 'number' ? poll.new : null,
      bootstrapped_at: await getMeta(env, `${BOOT_PREFIX}${t.id}`),
    });
  }
  return out;
}

