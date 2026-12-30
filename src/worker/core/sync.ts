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
import { checkAlerts } from './alerts';
import { bumpAnalytics } from './analytics';
import { maybeRunDailyBackup } from './backups';
import { runBots } from './bots';
import { loadChannels } from './channels';
import { SYNC_BUSY_ERROR, SYNC_LOCK_MS } from './common';
import { followSignal, retryFollowErrors } from './follow';
import { checkMemberPositions, followForMembers } from './members';
import { checkPositions } from './positions';
import { activeTerminalList, pollTerminalFeeds } from './terminals';
import { recordPostChange, watchDeletedPosts } from './watch';

export interface SyncOptions {
  force?: boolean;
  /** Called by the scheduler, with no dashboard waiting for fresh prices. */
  background?: boolean;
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
  const n = settings ? settings.poll_interval_sec : Number(env.POLL_INTERVAL_SEC ?? 120);
  const sec = Number.isFinite(n) ? Math.min(3600, Math.max(30, Math.round(n))) : 120;
  return sec * 1000;
}

// ---------------------------------------------------------------------------
// Sync: poll Telegram preview -> store raw posts -> parse -> follow
// ---------------------------------------------------------------------------

const POSITION_CHECK_MS = 45_000;
/** Per running copy of the site. Member checks do not write when nothing happened, so there is no saved time to compare with. */
let lastMemberCheck = 0;

export async function runSync(env: Env, opts: SyncOptions = {}): Promise<SyncResult> {
  await ensureSchema(env.DB);
  const now = Date.now();
  const lock = Number((await getMeta(env, 'sync_lock')) || 0);
  if (lock && now - lock < SYNC_LOCK_MS) {
    return { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [SYNC_BUSY_ERROR] };
  }
  const settings = await loadSettings(env);
  // One status row holds the last attempt and every channel result. Fall back to the older
  // last_poll key once after an upgrade.
  const lastPoll = await getJsonMeta<{ at: number }>(env, 'last_poll_result');
  const legacyPoll = lastPoll ? null : await getJsonMeta<{ at: number }>(env, 'last_poll');
  const lastAt = Number(lastPoll?.at ?? legacyPoll?.at ?? 0);
  const interval = pollIntervalMs(env, settings);
  // A forced sync still waits 8s so repeated clicks cannot hammer Telegram.
  const due = opts.force ? !lastAt || now - lastAt >= 8_000 : !lastAt || now - lastAt >= interval;

  // Take the lock only when a poll is due, with a compare-and-set so two overlapping syncs
  // can never both hold it (the old check-then-write could when the staleness window passed).
  // Page refreshes and scheduler pings between polls still do no writes.
  let locked = false;
  if (due) {
    await env.DB.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('sync_lock', '0')`).run().catch(() => undefined);
    const took = await env.DB.prepare(
      `UPDATE meta SET value = ? WHERE key = 'sync_lock' AND (value = '0' OR CAST(value AS INTEGER) < ?)`,
    )
      .bind(String(now), now - SYNC_LOCK_MS)
      .run();
    if (Number(took.meta?.changes ?? 1) === 0) {
      return { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [SYNC_BUSY_ERROR] };
    }
    locked = true;
  }
  const errors: string[] = [];
  let polled = false;
  let newPosts = 0;
  let deletedPosts = 0;
  let positionsChecked = 0;
  try {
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
      // Memecoin terminal feeds are polled in the same due sync. A webhook-only terminal still
      // counts as a signal source, so the desk does not report "no channels" when one is on.
      const enabledTerminals = await activeTerminalList(env);
      const terminalPoll = await pollTerminalFeeds(env, settings);
      newPosts = totalNew + terminalPoll.newSignals;
      deletedPosts = totalDeleted;
      const feedErrors = terminalPoll.errors.map((e) => `feed ${e}`);
      const noSource = channels.length === 0 && enabledTerminals.length === 0;
      const sourceErrors = [...channelErrors, ...feedErrors];
      // A desk with no channel and no terminal yet is a valid fresh state, not a sync error:
      // the cron endpoint stays 200 and the failure counter stays clean. The dashboard's
      // empty state (First steps) tells the owner to add a source.
      const ok = sourceErrors.length === 0;
      const error = sourceErrors.join(' | ');
      for (const ce of channelErrors) errors.push(`Telegram poll: ${ce}`);
      for (const te of terminalPoll.errors) errors.push(`Terminal feed: ${te}`);
      // Remember the attempt (success or failure) in one meta row, with every channel result.
      // That keeps a poll to a small fixed number of D1 row writes.
      await setMeta(env, 'last_poll_result', JSON.stringify({ at: now, ok, error: ok ? '' : error, newPosts, channels: perChannel }));
      await bumpAnalytics(env, { sync_runs: 1, sync_failures: ok ? 0 : 1, signals_new: newPosts }, now);
    }
    // Retry signals whose follow threw in an earlier poll (their posts are stored, so a normal
    // poll never looks at them again). Best effort: a failure here never fails the sync.
    if (due) {
      try {
        const retryCtx = makePriceContext(env);
        await retryFollowErrors(env, settings, retryCtx, 3, 6, async (sig, post) => {
          // Member desks get the same retried signal the owner desk just followed.
          await followForMembers(env, sig, post, retryCtx).catch((e) => console.error('member follow failed', e instanceof Error ? e.message : e));
        });
      } catch {
        /* best effort */
      }
    }
    // Position checks call public price APIs; skip if just checked. With no open or pending
    // positions checkPositions returns before writing anything.
    const posCheck = await getJsonMeta<{ at?: string; error?: string }>(env, 'last_position_check');
    const legacyCheck = posCheck ? null : await getMeta(env, 'last_position_check_at');
    const lastCheck = posCheck?.at ?? legacyCheck;
    const checkDue = opts.force || !lastCheck || now - Date.parse(lastCheck) >= POSITION_CHECK_MS;
    try {
      if (checkDue) positionsChecked = await checkPositions(env, settings, { background: opts.background });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`Position check: ${msg}`);
      await setMeta(env, 'last_position_check', JSON.stringify({ at: new Date(now).toISOString(), error: msg })).catch(() => undefined);
    }
    if (opts.force || now - lastMemberCheck >= POSITION_CHECK_MS) {
      lastMemberCheck = now;
      try {
        const members = await checkMemberPositions(env);
        if (members.error) errors.push(members.error);
      } catch (e) {
        errors.push(`Member trades: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        await checkAlerts(env);
      } catch (e) {
        errors.push(`Price alerts: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        const bots = await runBots(env);
        if (bots.errors.length > 0) errors.push(`Bots: ${bots.errors.join(' | ')}`);
      } catch (e) {
        errors.push(`Bots: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally {
    if (locked) {
      // Release only the lock this run wrote (compare-and-release). A run that took over a
      // stale lock must not have its lock cleared by the older run's exit, which would
      // otherwise admit a third concurrent sync.
      await env.DB.prepare(`UPDATE meta SET value = '0' WHERE key = 'sync_lock' AND value = ?`).bind(String(now)).run().catch(() => undefined);
    }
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
    if (legacyBoot) {
      // Only a channel whose posts already exist in this legacy single-channel database
      // inherits the global flag. A newly added channel must always load its history as
      // backfill, never treat the first preview page as fresh signals to auto-follow.
      const hasPosts = await env.DB.prepare(`SELECT uid FROM posts WHERE channel = ? LIMIT 1`).bind(channel).first();
      if (hasPosts) {
        bootAt = legacyBoot;
        await setMeta(env, `bootstrapped_at:${channel}`, bootAt);
      }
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
        } else if (note !== null) {
          // Same status but the edit changed the reasons: keep the dashboard note current
          // instead of showing why the pre-edit parse needed review.
          await env.DB.prepare(`UPDATE signals SET follow_note = ? WHERE uid = ? AND follow_note IS NOT ?`).bind(note, uid, note).run();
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
    // One failing signal (a transient database or network error inside the AI review or the
    // follow) must never cancel the remaining new signals of this poll: their posts are
    // already stored, so a later poll would see them as unchanged and never retry them.
    try {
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
      // A problem on member desks must never stop the owner's own desk.
      await followForMembers(env, sig, { text: String(raw.post_text ?? ''), postedAt: String(raw.posted_at) }, ctx).catch((e) => console.error('member follow failed', e instanceof Error ? e.message : e));
    } catch (e) {
      // Mark the signal so the retry sweep picks it up: without this, a stored post with a
      // 'new' status would never be looked at again (later polls see it as unchanged).
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 240);
      console.error(`follow failed for ${item.channel}:${item.messageId}`, msg);
      await env.DB.prepare(`UPDATE signals SET follow_status = 'follow_error', follow_attempts = 1, follow_note = ? WHERE uid = ?`)
        .bind(`Follow failed: ${msg}. It will be retried on the next sync.`, `${item.channel}:${item.messageId}`)
        .run()
        .catch(() => undefined);
    }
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
    result = await runSync(env, { background: true });
  } catch (e) {
    result = { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [e instanceof Error ? e.message : String(e)] };
  }
  // A page-triggered sync holds the lock for a few seconds. When a cron ping lands in that
  // window the work is already running, so it is not a background failure: keep the status green.
  if (result.errors.length === 1 && result.errors[0] === SYNC_BUSY_ERROR) {
    result = { polled: false, newPosts: 0, deletedPosts: 0, positionsChecked: 0, errors: [] };
  }
  // Daily database backup to the private R2 bucket (when FILES is bound). A backup failure
  // is reported with the cron result so the owner sees it, but never blocks sync status.
  try {
    await maybeRunDailyBackup(env);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    result = { ...result, errors: [...result.errors, `Backup: ${msg}`] };
  }
  await setMeta(
    env,
    'last_cron',
    JSON.stringify({ at, ok: result.errors.length === 0, polled: result.polled, newPosts: result.newPosts, deletedPosts: result.deletedPosts, positionsChecked: result.positionsChecked, errors: result.errors.slice(0, 3) }),
  );
  return result;
}
