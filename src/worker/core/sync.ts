// Sync: poll every enabled Telegram channel -> store raw posts -> parse -> AI review -> follow.
// Also owns the background-sync entry point used by /api/cron.

import { allocateTakeProfits } from '../../lib/engine';
import { parseSignal, plannedEntry } from '../../lib/parser';
import type { Settings, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { reviewSignalPost } from '../ai';
import { sanitizeHandle } from '../../config/channels';
import {
  addEvent,
  ensureSchema,
  getJsonMeta,
  getMeta,
  loadSettings,
  mapPosition,
  mapSignal,
  safeJson,
  setMeta,
} from '../db';
import { makePriceContext } from '../prices';
import { fetchPreview, type PreviewPost } from '../telegram';
import { loadChannels } from './channels';
import { SYNC_BUSY_ERROR, SYNC_LOCK_MS } from './common';
import { followSignal } from './follow';
import { checkPositions } from './positions';
import { recordPostChange, watchDeletedPosts } from './watch';

export interface SyncOptions {
  force?: boolean;
}

export interface SyncResult {
  polled: boolean;
  newPosts: number;
  /** Messages flagged as deleted from Telegram by the message watch during this sync. */
  deletedPosts: number;
  positionsChecked: number;
  errors: string[];
}

type PollResult = { at: number; ok: boolean; error: string; newPosts: number; deleted: number; watchError: string };

/** Seconds between Telegram polls, from the saved setting (or the env default). Clamped 30-3600. */
export function pollIntervalMs(env: Env, settings?: Pick<Settings, 'poll_interval_sec'>): number {
  const n = settings ? settings.poll_interval_sec : Number(env.POLL_INTERVAL_SEC ?? 45);
  const sec = Number.isFinite(n) ? Math.min(3600, Math.max(30, Math.round(n))) : 45;
  return sec * 1000;
}

// ---------------------------------------------------------------------------
// Sync: poll Telegram preview -> store raw posts -> parse -> follow
// ---------------------------------------------------------------------------

export async function runSync(env: Env, opts: SyncOptions = {}): Promise<SyncResult> {
  await ensureSchema(env.DB);
  const now = Date.now();
  const lock = Number((await getMeta(env, 'sync_lock')) || 0);
  if (lock && now - lock < SYNC_LOCK_MS) {
    return { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [SYNC_BUSY_ERROR] };
  }
  await setMeta(env, 'sync_lock', String(now));
  const errors: string[] = [];
  let polled = false;
  let newPosts = 0;
  let deletedPosts = 0;
  let positionsChecked = 0;
  try {
    const settings = await loadSettings(env);
    const lastPoll = await getJsonMeta<{ at: number }>(env, 'last_poll');
    const interval = pollIntervalMs(env, settings);
    // A forced sync still waits 8s so repeated clicks cannot hammer Telegram.
    const due = opts.force ? !lastPoll || now - lastPoll.at >= 8_000 : !lastPoll || now - lastPoll.at >= interval;
    if (due) {
      polled = true;
      const channels = (await loadChannels(env, settings)).filter((c) => c.enabled);
      const perChannel: Record<string, PollResult> = {};
      const channelErrors: string[] = [];
      let totalNew = 0;
      let totalDeleted = 0;
      for (const ch of channels) {
        try {
          const posts = await fetchPreview(ch.handle);
          const res = await ingestPosts(env, posts, settings, ch.handle);
          totalNew += res.newPosts;
          let deleted = 0;
          let watchError = '';
          try {
            const watch = await watchDeletedPosts(env, ch.handle, posts, now);
            deleted = watch.deleted;
            watchError = watch.errors.join(' | ').slice(0, 300);
          } catch (e) {
            watchError = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          }
          totalDeleted += deleted;
          perChannel[ch.handle] = { at: Date.now(), ok: true, error: '', newPosts: res.newPosts, deleted, watchError };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          channelErrors.push(`@${ch.handle}: ${msg}`);
          perChannel[ch.handle] = { at: Date.now(), ok: false, error: msg, newPosts: 0, deleted: 0, watchError: '' };
        }
      }
      // One meta row per channel poll, plus the overall result, keeps background syncing cheap on D1 writes.
      for (const [handle, result] of Object.entries(perChannel)) {
        await setMeta(env, `channel_poll:${handle}`, JSON.stringify(result));
      }
      newPosts = totalNew;
      deletedPosts = totalDeleted;
      const ok = channelErrors.length === 0 && channels.length > 0;
      const error = channels.length === 0 ? 'No Telegram channels are switched on. Add a channel in Settings → Channels.' : channelErrors.join(' | ');
      for (const ce of channelErrors) errors.push(`Telegram poll: ${ce}`);
      if (channels.length === 0) errors.push(`Telegram poll: ${error}`);
      // Remember the attempt (success or failure) so the poll interval is honoured and a failing page is not hammered.
      await setMeta(env, 'last_poll', JSON.stringify({ at: now }));
      await setMeta(env, 'last_poll_result', JSON.stringify({ at: now, ok, error: ok ? '' : error, newPosts }));
    }
    // Position checks are cheap on our side but call public price APIs; skip if just checked.
    const lastCheck = await getMeta(env, 'last_position_check_at');
    const checkDue = opts.force || !lastCheck || now - Date.parse(lastCheck) >= 12_000;
    try {
      if (checkDue) positionsChecked = await checkPositions(env, settings);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`Position check: ${msg}`);
      await setMeta(env, 'last_position_check_error', msg);
    }
  } finally {
    await setMeta(env, 'sync_lock', '0');
  }
  return { polled, newPosts, deletedPosts, positionsChecked, errors };
}

async function insertParsedSignal(env: Env, channel: string, messageId: number, text: string, followStatus: string, followNote: string | null): Promise<void> {
  const p = parseSignal(text);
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
      `${channel}:${messageId}`,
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
      new Date().toISOString(),
    )
    .run();
}

function initialFollowStatus(text: string): { status: string; note: string | null } {
  const p = parseSignal(text);
  if (p.kind === 'management') return { status: 'notice', note: 'Management post. Not applied automatically; use the position buttons if it fits.' };
  if (p.kind === 'noise') return { status: 'ignored', note: null };
  if (p.needsReview) return { status: 'needs_review', note: p.issues.join('; ') || 'Low confidence parse' };
  return { status: 'new', note: null };
}

/**
 * Store every new or edited post of ONE channel, parse it, and follow the new signals.
 * On the very first poll of a channel its history is stored as backfill and not followed.
 */
async function ingestPosts(env: Env, posts: PreviewPost[], settings: Settings, channel: string): Promise<{ newPosts: number; changed: number[] }> {
  const now = new Date().toISOString();
  // Per-channel bootstrap flag. A database from the single-channel version only has the global
  // bootstrapped_at; the first configured channel inherits it so existing history stays history.
  let bootAt = await getMeta(env, `bootstrapped_at:${channel}`);
  if (!bootAt) {
    const legacyBoot = await getMeta(env, 'bootstrapped_at');
    const configured = await loadChannels(env, settings);
    if (legacyBoot && (configured.length === 0 || configured[0].handle.toLowerCase() === channel.toLowerCase())) {
      bootAt = legacyBoot;
      await setMeta(env, `bootstrapped_at:${channel}`, bootAt);
    }
  }
  const bootstrapped = bootAt !== null;
  let newPosts = 0;
  const changed: Array<{ messageId: number; channel: string }> = [];

  for (const post of posts) {
    const uid = `${channel}:${post.messageId}`;
    const imagesJson = JSON.stringify(post.images ?? []);
    const existing = await env.DB.prepare(
      `SELECT p.text AS text, p.revision AS revision, p.reply_to_message_id AS reply_to_message_id, p.images AS images, p.deleted_at AS deleted_at, s.follow_status AS follow_status
       FROM posts p LEFT JOIN signals s ON s.uid = p.uid WHERE p.uid = ?`,
    )
      .bind(uid)
      .first<Record<string, unknown>>();
    if (!existing) {
      await env.DB.prepare(
        `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?)`,
      )
        .bind(uid, post.messageId, channel, post.text, post.postedAt, post.url, now, now, post.replyToMessageId, imagesJson)
        .run();
      await env.DB.prepare(`INSERT INTO post_revisions (uid, message_id, revision, text, seen_at) VALUES (?, ?, 1, ?, ?)`).bind(uid, post.messageId, post.text, now).run();
      const init = initialFollowStatus(post.text);
      await insertParsedSignal(env, channel, post.messageId, post.text, init.status, init.note);
      changed.push({ messageId: post.messageId, channel });
      newPosts++;
    } else {
      const oldText = String(existing.text ?? '');
      const oldImages = String(existing.images ?? '[]');
      const fields: string[] = [];
      if (oldText !== post.text) fields.push('text');
      if (Number(existing.reply_to_message_id ?? 0) !== Number(post.replyToMessageId ?? 0)) fields.push('reply');
      if (oldImages !== imagesJson) fields.push('images');
      const wasDeleted = existing.deleted_at !== null && existing.deleted_at !== undefined;
      if (wasDeleted) {
        // The post is back after a confirmed delete (rare). Clear the flag and log the restore.
        await env.DB.prepare(`UPDATE posts SET deleted_at = NULL, last_seen_at = ? WHERE uid = ?`).bind(now, uid).run();
        await recordPostChange(env, channel, post.messageId, 'restored', fields, oldText, post.text, oldImages, imagesJson, now);
      }
      if (fields.length > 0) {
        const revision = Number(existing.revision ?? 1) + 1;
        await env.DB.prepare(`UPDATE posts SET text = ?, revision = ?, edited_at = ?, last_seen_at = ?, reply_to_message_id = ?, images = ?, deleted_at = NULL WHERE uid = ?`)
          .bind(post.text, revision, now, now, post.replyToMessageId, imagesJson, uid)
          .run();
        await env.DB.prepare(`INSERT INTO post_revisions (uid, message_id, revision, text, seen_at) VALUES (?, ?, ?, ?, ?)`).bind(uid, post.messageId, revision, post.text, now).run();
        // A post that came back after a delete already got a 'restored' entry with these fields.
        if (!wasDeleted) await recordPostChange(env, channel, post.messageId, 'edited', fields, oldText, post.text, oldImages, imagesJson, now);
        const prevFollow = String(existing.follow_status ?? 'new');
        const reparsed = parseSignal(post.text);
        // Keep a followed/backfilled status; refresh review notes for un-followed parses.
        let status = prevFollow;
        let note: string | null = null;
        if (['new', 'needs_review', 'ignored', 'notice'].includes(prevFollow)) {
          const init = initialFollowStatus(post.text);
          status = init.status;
          note = init.note;
        } else if (reparsed.kind === 'signal') {
          note = null;
        }
        await insertParsedSignal(env, channel, post.messageId, post.text, status, note);
        if (status !== prevFollow) {
          await env.DB.prepare(`UPDATE signals SET follow_status = ?, follow_note = ? WHERE uid = ?`).bind(status, note, uid).run();
        }
        changed.push({ messageId: post.messageId, channel });
      }
    }
    // Unchanged posts are not rewritten on every poll: at one poll a minute that
    // would spend thousands of D1 row writes a day for a column nothing reads.
  }

  if (!bootstrapped) {
    await env.DB.prepare(
      `UPDATE signals SET follow_status = 'backfill', follow_note = 'Loaded on first sync. History is shown but not followed.' WHERE channel = ? AND follow_status = 'new'`,
    )
      .bind(channel)
      .run();
    await setMeta(env, `bootstrapped_at:${channel}`, now);
    const globalBoot = await getMeta(env, 'bootstrapped_at');
    if (!globalBoot) await setMeta(env, 'bootstrapped_at', now);
    return { newPosts, changed: [] };
  }

  const ctx = makePriceContext(env);
  for (const item of changed) {
    const raw = await env.DB.prepare(
      `SELECT s.*, p.edited_at, p.text AS post_text, p.posted_at, p.url, p.revision, p.first_seen_at, p.last_seen_at, p.images AS post_images
       FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.uid = ?`,
    )
      .bind(`${item.channel}:${item.messageId}`)
      .first<Record<string, unknown>>();
    if (!raw) continue;
    const sig = mapSignal(raw);
    if (!['new', 'needs_review', 'ignored', 'notice'].includes(sig.follow_status)) {
      await handleEditedFollowedSignal(env, sig, raw);
      continue;
    }
    if (sig.kind === 'signal') {
      const review = await reviewSignalPost(env, sig, {
        text: String(raw.post_text ?? ''),
        images: safeJson<string[]>(raw.post_images as string | null, []),
      });
      await saveAiReview(env, sig.id, review);
      sig.ai_review = review;
    }
    await followSignal(env, settings, sig, ctx);
  }
  return { newPosts, changed: changed.map((c) => c.messageId) };
}

async function saveAiReview(env: Env, signalId: number, review: unknown): Promise<void> {
  await env.DB.prepare(`UPDATE signals SET ai_review = ? WHERE id = ?`).bind(JSON.stringify(review), signalId).run();
}

async function handleEditedFollowedSignal(env: Env, sig: ReturnType<typeof mapSignal>, raw: Record<string, unknown>): Promise<void> {
  const pos = await env.DB.prepare(`SELECT * FROM positions WHERE signal_id = ? ORDER BY id DESC LIMIT 1`).bind(sig.id).first<Record<string, unknown>>();
  if (!pos) return;
  const position = mapPosition(pos);
  const now = new Date().toISOString();
  if (position.status === 'pending' && sig.kind === 'signal' && sig.needs_review === false && sig.stop_loss !== null && sig.take_profits.length > 0) {
    const allocations = allocateTakeProfits(sig.take_profits.length, (await loadSettings(env)).tp_weights);
    const tps: TakeProfit[] = sig.take_profits.map((price, i) => ({ price, allocation: allocations[i], hitAt: null, hitPrice: null }));
    const plan = plannedEntry({ entryType: sig.entry_type, entry: sig.entry, entryLow: sig.entry_low, entryHigh: sig.entry_high, direction: sig.direction });
    await env.DB.prepare(`UPDATE positions SET planned_entry = ?, stop_loss = ?, take_profits = ?, updated_at = ? WHERE id = ?`)
      .bind(plan, sig.stop_loss, JSON.stringify(tps), now, position.id)
      .run();
    await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`).bind(`Signal was edited; pending position #${position.id} updated to the new levels`, sig.id).run();
    await addEvent(env, position.id, 'signal_edited', { ts: now, message: 'Post was edited. Pending order levels were updated to the new parse.' });
  } else if (position.status === 'open') {
    await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE id = ?`).bind(`Post was edited after position #${position.id} opened. The open position was NOT changed automatically.`, sig.id).run();
    await addEvent(env, position.id, 'signal_edited', { ts: now, message: 'Post was edited after entry. Open position levels were not changed automatically.' });
  }
  void raw;
}

// Local testing hook: feed fabricated posts through the same ingest + follow path as Telegram.
// Enabled only when env.DEV_SIMULATE === '1' (local wrangler config).
export async function ingestSimulatedPosts(
  env: Env,
  posts: Array<{ messageId: number; text: string; postedAt?: string; replyToMessageId?: number | null; images?: string[]; channel?: string }>,
): Promise<{ newPosts: number; changed: number[] }> {
  await ensureSchema(env.DB);
  const settings = await loadSettings(env);
  const configured = await loadChannels(env, settings);
  const fallback = configured.find((c) => c.enabled)?.handle ?? configured[0]?.handle ?? 'brainssignals';
  const groups = new Map<string, PreviewPost[]>();
  for (const p of posts) {
    const channel = sanitizeHandle(p.channel || '') || fallback;
    const list = groups.get(channel) ?? [];
    list.push({
      messageId: p.messageId,
      text: p.text,
      postedAt: p.postedAt ?? new Date().toISOString(),
      url: `https://t.me/${channel}/${p.messageId}`,
      replyToMessageId: p.replyToMessageId ?? null,
      images: p.images ?? [],
    });
    groups.set(channel, list);
  }
  let newPosts = 0;
  const changed: number[] = [];
  for (const [channel, list] of groups) {
    const res = await ingestPosts(env, list, settings, channel);
    newPosts += res.newPosts;
    changed.push(...res.changed);
  }
  await checkPositions(env, settings);
  return { newPosts, changed };
}

/** Run one sync for an external scheduler and remember when the last background ping arrived. */
export async function runBackgroundSync(env: Env): Promise<SyncResult> {
  const at = Date.now();
  let result: SyncResult;
  try {
    result = await runSync(env);
  } catch (e) {
    result = { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [e instanceof Error ? e.message : String(e)] };
  }
  // A page-triggered sync holds the lock for a few seconds. When a cron ping lands in that
  // window the work is already running, so it is not a background failure: keep the status green.
  if (result.errors.length === 1 && result.errors[0] === SYNC_BUSY_ERROR) {
    result = { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [] };
  }
  await setMeta(
    env,
    'last_cron',
    JSON.stringify({ at, ok: result.errors.length === 0, polled: result.polled, newPosts: result.newPosts, deletedPosts: result.deletedPosts, positionsChecked: result.positionsChecked, errors: result.errors.slice(0, 3) }),
  );
  return result;
}
