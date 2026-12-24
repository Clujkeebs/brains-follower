// Message watch: log edits, confirm deletes with Telegram and spot gaps in the channel.
//
// Telegram's public preview page (t.me/s/<channel>) is the only source. A stored post that is
// missing from a fetched page range is a delete candidate; the single-post embed page
// (t.me/<channel>/<id>?embed=1) must answer "Post not found" before anything is flagged.

import type { Env } from '../env';
import { addEvent, getJsonMeta, setMeta } from '../db';
import { fetchMessageEmbed, fetchPreview, type PreviewPost } from '../telegram';

// Older preview pages and id gaps are only checked on a slower sweep.
const DELETE_SWEEP_INTERVAL_MS = 10 * 60_000;
const DELETE_SWEEP_EXTRA_PAGES = 4;
const DELETE_CONFIRM_LIMIT = 12;

export interface WatchResult {
  /** Stored posts that are inside a checked page range but no longer on the page. */
  candidates: number;
  /** Messages flagged as deleted (confirmed with Telegram). */
  deleted: number;
  errors: string[];
}

export async function recordPostChange(
  env: Env,
  channel: string,
  messageId: number,
  kind: 'edited' | 'deleted' | 'restored',
  fields: string[],
  oldText: string | null,
  newText: string | null,
  oldImages: string,
  newImages: string,
  at: string,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO post_changes (uid, channel, message_id, kind, fields, old_text, new_text, old_images, new_images, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(`${channel}:${messageId}`, channel, messageId, kind, JSON.stringify(fields), oldText, newText, oldImages, newImages, at)
    .run();
}

/**
 * Compare stored posts of one channel with the preview page that was just fetched.
 * A stored post that is inside a fetched page range but not on the page is a delete candidate.
 * Telegram's embed page must answer "Post not found" before anything is flagged, so album items
 * and posts the preview hides are never reported as deleted.
 * Every 10 minutes the watch also walks older preview pages and checks id gaps of the latest page
 * (messages that were deleted before the bot could store them).
 */
export async function watchDeletedPosts(env: Env, channel: string, latest: PreviewPost[], now = Date.now()): Promise<WatchResult> {
  const result: WatchResult = { candidates: 0, deleted: 0, errors: [] };
  const nowIso = new Date(now).toISOString();
  const stored = (
    await env.DB.prepare(`SELECT uid, message_id, text, images FROM posts WHERE channel = ? AND deleted_at IS NULL ORDER BY message_id DESC LIMIT 500`)
      .bind(channel)
      .all<{ uid: string; message_id: number; text: string; images: string }>()
  ).results ?? [];

  const latestIds = new Set(latest.map((p) => p.messageId));
  const allIds = new Set<number>();
  // One span per fetched page: it covers [lo, before - 1]. before = null is the latest page, which
  // covers everything from lo up. A lo of null means the page was empty (nothing exists below).
  const spans: Array<{ before: number | null; lo: number | null }> = [];
  const addSpan = (posts: PreviewPost[], before: number | null) => {
    const ids = posts.map((p) => p.messageId);
    for (const id of ids) allIds.add(id);
    spans.push({ before, lo: ids.length > 0 ? Math.min(...ids) : null });
  };
  addSpan(latest, null);
  let boundary: number | null = latest.length > 0 ? Math.min(...latestIds) : null;

  let sweepDue = false;
  if (latest.length > 0) {
    const lastSweep = await getJsonMeta<{ at: number }>(env, `delete_sweep:${channel}`);
    sweepDue = !lastSweep || !Number.isFinite(lastSweep.at) || now - lastSweep.at >= DELETE_SWEEP_INTERVAL_MS;
  }
  if (sweepDue) {
    await setMeta(env, `delete_sweep:${channel}`, JSON.stringify({ at: now }));
    const minStored = stored.length > 0 ? stored[stored.length - 1].message_id : null;
    let extraPages = 0;
    while (boundary !== null && extraPages < DELETE_SWEEP_EXTRA_PAGES && minStored !== null && minStored < boundary) {
      const before = boundary;
      extraPages++;
      try {
        const older = await fetchPreview(channel, before);
        addSpan(older, before);
        if (older.length === 0) {
          boundary = null;
          break;
        }
        boundary = Math.min(...older.map((p) => p.messageId));
      } catch (e) {
        result.errors.push(`older page before #${before}: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
  }

  const covered = (id: number): boolean => {
    if (latest.length === 0) return true;
    for (const span of spans) {
      if (span.before === null) {
        if (span.lo === null || id >= span.lo) return true;
      } else if (span.lo === null) {
        if (id < span.before) return true;
      } else if (id >= span.lo && id < span.before) {
        return true;
      }
    }
    return false;
  };
  const missing = stored.filter((p) => !allIds.has(p.message_id) && covered(p.message_id));
  result.candidates = missing.length;

  let checks = 0;
  for (const post of missing) {
    if (checks >= DELETE_CONFIRM_LIMIT) break;
    checks++;
    try {
      const embed = await fetchMessageEmbed(channel, post.message_id);
      if (embed.exists) continue;
      if (await flagDeletedPost(env, channel, post.message_id, post.text, post.images, nowIso)) result.deleted++;
    } catch (e) {
      result.errors.push(`#${post.message_id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Id gaps inside the latest page: a message that was removed before it could be stored.
  if (sweepDue && latest.length > 0) {
    const ids = [...latestIds];
    const maxId = Math.max(...ids);
    const minId = Math.min(...ids);
    let gapChecks = 0;
    for (let id = maxId - 1; id >= minId && checks + gapChecks < DELETE_CONFIRM_LIMIT; id--) {
      if (latestIds.has(id) || allIds.has(id)) continue;
      if (stored.some((p) => p.message_id === id)) continue; // handled above, with its saved text
      const logged = await env.DB.prepare(`SELECT id FROM post_changes WHERE uid = ? AND kind = 'deleted' LIMIT 1`).bind(`${channel}:${id}`).first<{ id: number }>();
      if (logged) continue;
      gapChecks++;
      try {
        const embed = await fetchMessageEmbed(channel, id);
        if (embed.exists) continue;
        if (await flagDeletedPost(env, channel, id, null, '[]', nowIso)) result.deleted++;
      } catch (e) {
        result.errors.push(`#${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return result;
}

/** Flag a post as deleted. text === null means the message was never stored; only the id is known. */
async function flagDeletedPost(env: Env, channel: string, messageId: number, text: string | null, images: string, at: string): Promise<boolean> {
  const uid = `${channel}:${messageId}`;
  if (text === null) {
    const logged = await env.DB.prepare(`SELECT id FROM post_changes WHERE uid = ? AND kind = 'deleted' LIMIT 1`).bind(uid).first<{ id: number }>();
    if (logged) return false;
    await recordPostChange(env, channel, messageId, 'deleted', [], null, null, '[]', '[]', at);
    return true;
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE posts SET deleted_at = ? WHERE uid = ? AND deleted_at IS NULL`).bind(at, uid),
    env.DB.prepare(
      `INSERT INTO post_changes (uid, channel, message_id, kind, fields, old_text, new_text, old_images, new_images, detected_at) VALUES (?, ?, ?, 'deleted', '[]', ?, NULL, ?, '[]', ?)`,
    ).bind(uid, channel, messageId, text, images, at),
  ]);
  const sig = await env.DB.prepare(`SELECT id FROM signals WHERE uid = ?`).bind(uid).first<{ id: number }>();
  if (sig) {
    const pos = await env.DB.prepare(`SELECT id, status FROM positions WHERE signal_id = ? AND status IN ('open', 'pending') ORDER BY id DESC LIMIT 1`)
      .bind(sig.id)
      .first<{ id: number; status: string }>();
    if (pos) {
      await addEvent(env, pos.id, 'signal_deleted', {
        ts: at,
        message: `Source post #${messageId} in @${channel} was deleted from Telegram. The ${pos.status === 'pending' ? 'pending order' : 'open position'} was NOT changed automatically.`,
      });
    }
  }
  return true;
}
