/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, mapPost, mapPostChange } from '../src/worker/db';
import { buildState, ingestSimulatedPosts, runSync, watchDeletedPosts } from '../src/worker/core';
import { parsePreviewHtml, type PreviewPost } from '../src/worker/telegram';

/** Minimal D1-compatible wrapper around Node's built-in SQLite, for schema tests only. */
class SqliteStmt {
  args: unknown[] = [];
  constructor(
    private db: DatabaseSync,
    public sql: string,
  ) {}
  bind(...values: unknown[]) {
    const s = new SqliteStmt(this.db, this.sql);
    s.args = values;
    return s;
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.args as never[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }
  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...(this.args as never[])) as T[];
    return { results: rows, success: true };
  }
  async run(): Promise<D1Result> {
    const r = this.db.prepare(this.sql).run(...(this.args as never[]));
    return { results: [], success: true, meta: { changes: Number(r.changes ?? 0), last_row_id: Number(r.lastInsertRowid ?? 0) } };
  }
}

class SqliteD1 {
  constructor(private db: DatabaseSync) {}
  prepare(sql: string) {
    return new SqliteStmt(this.db, sql);
  }
  async batch(stmts: SqliteStmt[]): Promise<D1Result[]> {
    const out: D1Result[] = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  }
}

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

let raw: DatabaseSync;
let env: Env;

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  const db = new SqliteD1(raw) as unknown as D1Database;
  env = { DB: db } as unknown as Env;
  await ensureSchema(db);
});

beforeEach(() => {
  raw.exec(`DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM positions; DELETE FROM signals; DELETE FROM posts; DELETE FROM meta;`);
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

function previewHtml(posts: Array<[number, string?]>): string {
  return `<html><body><div class="tgme_channel_info">Brains Signals</div>${posts
    .map(
      ([id, text]) =>
        `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message js-widget_message" data-post="brainssignals/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">${text ?? 'gm'}</div><div class="tgme_widget_message_footer"><time datetime="2026-12-24T11:00:00+00:00">11:00</time></div></div></div>`,
    )
    .join('')}</body></html>`;
}

/** Preview posts through the real HTML parser, so tests use the same data shape as a poll. */
function page(posts: Array<[number, string?]>): PreviewPost[] {
  return parsePreviewHtml(previewHtml(posts), 'brainssignals');
}

const embedOk = (id: number) =>
  `<div class="tgme_widget_message js-widget_message" data-post="brainssignals/${id}"><div class="tgme_widget_message_text js-message_text">still here</div></div>`;
const embedGone =
  '<div class="tgme_widget_message text_not_supported_wrap err_message js-widget_message"><div class="tgme_widget_message_error">Post not found</div></div>';

function stubTelegram(handler: (url: string) => string | null): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : String((input as { url?: string }).url ?? input);
      calls.push(url);
      const body = handler(url);
      if (body === null) throw new Error(`Unexpected fetch in test: ${url}`);
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
    }),
  );
  return calls;
}

function seedPost(id: number, text: string): void {
  raw
    .prepare(
      `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'brainssignals', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`,
    )
    .run(`brainssignals:${id}`, id, text, NOW_ISO, `https://t.me/brainssignals/${id}`, NOW_ISO, NOW_ISO);
}

function seedSignal(id: number, status = 'followed'): number {
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at) VALUES (?, 'brainssignals', ?, 'signal', 'BTC', 'long', 'market', NULL, NULL, NULL, 100, '[200]', 1, 0.9, 0, '[]', NULL, ?, NULL, NULL, ?)`,
    )
    .run(`brainssignals:${id}`, id, status, NOW_ISO);
  return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${id}`) as { id: number }).id);
}

function seedPosition(signalId: number, messageId: number, status = 'open'): number {
  raw
    .prepare(
      `INSERT INTO positions (mode, signal_id, message_id, channel, pair, direction, status, entry_type, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, created_at, updated_at) VALUES ('paper', ?, ?, 'brainssignals', 'BTC', 'long', ?, 'market', 100, 100, '[]', 1, 0.1, 0.1, 5, ?, ?)`,
    )
    .run(signalId, messageId, status, NOW_ISO, NOW_ISO);
  return Number((raw.prepare(`SELECT id FROM positions WHERE signal_id = ? ORDER BY id DESC LIMIT 1`).get(signalId) as { id: number }).id);
}

function allChanges() {
  return (raw.prepare(`SELECT * FROM post_changes ORDER BY id`).all() as Array<Record<string, unknown>>).map(mapPostChange);
}

describe('watchDeletedPosts', () => {
  it('flags a missing stored post only after Telegram says Post not found, and logs an open-position event', async () => {
    seedPost(101, 'gm one');
    seedPost(102, 'gm two');
    seedPost(103, '#BTC long cmp Sl 99 Tp 200');
    seedPost(99, 'gm old');
    const sigId = seedSignal(103);
    const posId = seedPosition(sigId, 103);
    raw.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)`).run('delete_sweep:brainssignals', JSON.stringify({ at: NOW }));
    const calls = stubTelegram((url) => (url.includes('/103?embed=1') ? embedGone : null));

    const watch = await watchDeletedPosts(env, 'brainssignals', page([[101], [102], [104]]), NOW);

    expect(watch.deleted).toBe(1);
    expect(watch.candidates).toBe(1);
    expect(watch.errors).toEqual([]);
    expect(calls).toEqual(['https://t.me/brainssignals/103?embed=1&mode=tme']);

    const row = raw.prepare(`SELECT deleted_at, text FROM posts WHERE uid = 'brainssignals:103'`).get() as { deleted_at: string | null; text: string };
    expect(row.deleted_at).toBe(NOW_ISO);
    expect(row.text).toBe('#BTC long cmp Sl 99 Tp 200');
    expect((raw.prepare(`SELECT deleted_at FROM posts WHERE uid = 'brainssignals:99'`).get() as { deleted_at: string | null }).deleted_at).toBeNull();
    expect((raw.prepare(`SELECT deleted_at FROM posts WHERE uid = 'brainssignals:101'`).get() as { deleted_at: string | null }).deleted_at).toBeNull();

    const changes = allChanges();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'deleted',
      channel: 'brainssignals',
      message_id: 103,
      fields: [],
      old_text: '#BTC long cmp Sl 99 Tp 200',
      new_text: null,
    });

    const ev = raw.prepare(`SELECT type, message FROM events WHERE position_id = ?`).get(posId) as { type: string; message: string };
    expect(ev.type).toBe('signal_deleted');
    expect(ev.message).toContain('NOT changed automatically');

    const post = mapPost(raw.prepare(`SELECT * FROM posts WHERE uid = 'brainssignals:103'`).get() as Record<string, unknown>);
    expect(post.deleted).toBe(true);
    expect(post.deleted_at).toBe(NOW_ISO);
  });

  it('keeps a post that is hidden from the preview page when Telegram still has it', async () => {
    seedPost(201, 'gm');
    seedPost(202, 'hidden album item');
    seedPost(203, 'gm');
    raw.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)`).run('delete_sweep:brainssignals', JSON.stringify({ at: NOW }));
    const calls = stubTelegram((url) => (url.includes('/202?embed=1') ? embedOk(202) : null));

    const watch = await watchDeletedPosts(env, 'brainssignals', page([[201], [203]]), NOW);

    expect(watch.candidates).toBe(1);
    expect(watch.deleted).toBe(0);
    expect(watch.errors).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(allChanges()).toHaveLength(0);
    expect((raw.prepare(`SELECT deleted_at FROM posts WHERE uid = 'brainssignals:202'`).get() as { deleted_at: string | null }).deleted_at).toBeNull();
  });

  it('walks older pages and the latest page id gaps on a sweep, then throttles for 10 minutes', async () => {
    seedPost(90, '#ETH long cmp Sl 1 Tp 2');
    seedPost(100, 'gm');
    let beforeCalls = 0;
    const calls = stubTelegram((url) => {
      if (url.includes('?before=100')) {
        beforeCalls++;
        return previewHtml([[88, 'older'], [89, 'older two']]);
      }
      if (url.endsWith('/s/brainssignals')) return previewHtml([[100], [101], [103]]);
      if (url.includes('/90?embed=1') || url.includes('/102?embed=1')) return embedGone;
      return null;
    });
    const latest = page([[100], [101], [103]]);

    const first = await watchDeletedPosts(env, 'brainssignals', latest, NOW);
    expect(first.deleted).toBe(2);
    expect(first.errors).toEqual([]);
    expect(beforeCalls).toBe(1);
    expect(calls.filter((u) => u.includes('?embed=1')).sort()).toEqual([
      'https://t.me/brainssignals/102?embed=1&mode=tme',
      'https://t.me/brainssignals/90?embed=1&mode=tme',
    ]);
    expect(allChanges().map((c) => [c.kind, c.message_id, c.old_text])).toEqual([
      ['deleted', 90, '#ETH long cmp Sl 1 Tp 2'],
      ['deleted', 102, null],
    ]);
    expect((raw.prepare(`SELECT value FROM meta WHERE key = 'delete_sweep:brainssignals'`).get() as { value: string }).value).toBe(JSON.stringify({ at: NOW }));
    expect((raw.prepare(`SELECT deleted_at FROM posts WHERE uid = 'brainssignals:90'`).get() as { deleted_at: string | null }).deleted_at).toBe(NOW_ISO);

    const callsBefore = calls.length;
    const second = await watchDeletedPosts(env, 'brainssignals', latest, NOW + 60_000);
    expect(second.deleted).toBe(0);
    expect(second.candidates).toBe(0);
    expect(calls.length).toBe(callsBefore);
    expect(beforeCalls).toBe(1);
  });

  it('checks nothing when the preview page comes back empty', async () => {
    seedPost(501, 'gm');
    const calls = stubTelegram(() => null); // any fetch would throw

    const watch = await watchDeletedPosts(env, 'brainssignals', [], NOW);

    expect(watch).toEqual({ candidates: 0, deleted: 0, errors: [] });
    expect(calls).toEqual([]);
    expect((raw.prepare(`SELECT deleted_at FROM posts WHERE uid = 'brainssignals:501'`).get() as { deleted_at: string | null }).deleted_at).toBeNull();
  });
});

describe('message watch edits and restores', () => {
  it('logs edits with old and new text, then logs a restore when a flagged post shows up again', async () => {
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('bootstrapped_at:brainssignals', ?)`).run(NOW_ISO);
    stubTelegram(() => null);

    await ingestSimulatedPosts(env, [{ messageId: 301, text: 'gm everyone', postedAt: NOW_ISO }]);
    expect(allChanges()).toHaveLength(0);

    await ingestSimulatedPosts(env, [{ messageId: 301, text: 'gm, edited text', postedAt: NOW_ISO }]);
    const post = raw.prepare(`SELECT revision, edited_at, deleted_at FROM posts WHERE uid = 'brainssignals:301'`).get() as {
      revision: number;
      edited_at: string | null;
      deleted_at: string | null;
    };
    expect(post.revision).toBe(2);
    expect(post.edited_at).not.toBeNull();
    expect(post.deleted_at).toBeNull();
    const revs = raw.prepare(`SELECT text FROM post_revisions WHERE uid = 'brainssignals:301' ORDER BY revision`).all() as Array<{ text: string }>;
    expect(revs.map((r) => r.text)).toEqual(['gm everyone', 'gm, edited text']);
    let changes = allChanges();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: 'edited',
      channel: 'brainssignals',
      message_id: 301,
      fields: ['text'],
      old_text: 'gm everyone',
      new_text: 'gm, edited text',
    });

    // A post that was flagged deleted shows up in the preview again.
    raw.prepare(`UPDATE posts SET deleted_at = ? WHERE uid = 'brainssignals:301'`).run(NOW_ISO);
    raw
      .prepare(
        `INSERT INTO post_changes (uid, channel, message_id, kind, fields, old_text, new_text, old_images, new_images, detected_at) VALUES ('brainssignals:301', 'brainssignals', 301, 'deleted', '[]', 'gm, edited text', NULL, '[]', '[]', ?)`,
      )
      .run(NOW_ISO);

    await ingestSimulatedPosts(env, [{ messageId: 301, text: 'gm, edited text', postedAt: NOW_ISO }]);
    const after = raw.prepare(`SELECT deleted_at, revision FROM posts WHERE uid = 'brainssignals:301'`).get() as { deleted_at: string | null; revision: number };
    expect(after.deleted_at).toBeNull();
    expect(after.revision).toBe(2);
    changes = allChanges();
    expect(changes.map((c) => c.kind)).toEqual(['edited', 'deleted', 'restored']);
  });
});

describe('runSync message watch integration', () => {
  it('reports deleted posts in the sync result, channel poll state and dashboard state', async () => {
    seedPost(401, 'old noise post');
    seedSignal(401, 'ignored');
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('bootstrapped_at:brainssignals', ?)`).run(NOW_ISO);
    const calls = stubTelegram((url) => {
      if (url === 'https://t.me/s/brainssignals') return previewHtml([[400, 'gm'], [402, 'gm two']]);
      if (url === 'https://t.me/brainssignals/401?embed=1&mode=tme') return embedGone;
      return null;
    });

    const res = await runSync(env);

    expect(res.polled).toBe(true);
    expect(res.newPosts).toBe(2);
    expect(res.deletedPosts).toBe(1);
    expect(res.errors).toEqual([]);
    expect(calls).toContain('https://t.me/brainssignals/401?embed=1&mode=tme');
    const stored = JSON.parse(
      (raw.prepare(`SELECT value FROM meta WHERE key = 'last_poll_result'`).get() as { value: string }).value,
    ) as { channels?: Record<string, Record<string, unknown>> };
    const poll = stored.channels?.brainssignals ?? {};
    expect(poll.ok).toBe(true);
    expect(poll.deleted).toBe(1);
    expect(poll.watchError).toBe('');

    const state = await buildState(env);
    expect(state.changes).toHaveLength(1);
    expect(state.changes[0]).toMatchObject({ kind: 'deleted', channel: 'brainssignals', message_id: 401, old_text: 'old noise post' });
    const chan = state.channels.find((c) => c.handle === 'brainssignals');
    expect(chan).toMatchObject({ deleted_count: 1, edited_count: 0, last_poll_deleted: 1, last_watch_error: null });
    const sig = state.signals.find((s) => s.channel === 'brainssignals' && s.message_id === 401);
    expect(sig?.post?.deleted).toBe(true);
    expect(sig?.post?.deleted_at).not.toBeNull();
  });
});
