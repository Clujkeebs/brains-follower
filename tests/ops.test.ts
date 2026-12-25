/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env, R2Bucket, R2ObjectBody, R2ObjectInfo } from '../src/worker/env';
import { ensureSchema, setMeta } from '../src/worker/db';
import {
  BACKUP_KEEP,
  buildBackupSnapshot,
  buildBackupStatus,
  bumpAnalytics,
  createBackup,
  getLatestBackup,
  listBackups,
  loadAnalytics,
  maybeRunDailyBackup,
  todayUtc,
} from '../src/worker/core';

/** Minimal D1-compatible wrapper around Node's built-in SQLite. */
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
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.args as never[])) as Record<string, unknown> | undefined;
    return (row ?? null) as T | null;
  }
  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return { results: this.db.prepare(this.sql).all(...(this.args as never[])) as T[], success: true };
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

/** In-memory R2 stand-in, enough for backups. */
class MemoryR2 {
  store = new Map<string, { body: string; uploaded: Date }>();
  async put(key: string, value: string | ArrayBuffer | Uint8Array) {
    const body = typeof value === 'string' ? value : new TextDecoder().decode(value instanceof Uint8Array ? value : new Uint8Array(value));
    this.store.set(key, { body, uploaded: new Date() });
    return { key, size: body.length };
  }
  async get(key: string): Promise<R2ObjectBody | null> {
    const hit = this.store.get(key);
    if (!hit) return null;
    return {
      key,
      size: hit.body.length,
      uploaded: hit.uploaded,
      text: async () => hit.body,
      arrayBuffer: async () => new TextEncoder().encode(hit.body).buffer,
    };
  }
  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{ objects: R2ObjectInfo[]; truncated?: boolean; cursor?: string }> {
    const prefix = options.prefix ?? '';
    const limit = options.limit ?? 100;
    const all = [...this.store.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, size: value.body.length, uploaded: value.uploaded }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const start = options.cursor ? Number(options.cursor) || 0 : 0;
    const objects = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : undefined;
    return { objects, truncated: !!next, ...(next ? { cursor: next } : {}) };
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.store.delete(key);
  }
}

let raw: DatabaseSync;
let env: Env;

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  const db = new SqliteD1(raw) as unknown as D1Database;
  env = { DB: db, FILES: new MemoryR2() as unknown as R2Bucket } as unknown as Env;
  await ensureSchema(db);
});

beforeEach(() => {
  raw.exec(
    `DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM live_log; DELETE FROM positions; DELETE FROM signals; DELETE FROM posts; DELETE FROM analytics_daily; DELETE FROM meta;`,
  );
  (env.FILES as unknown as MemoryR2).store.clear();
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  raw.close();
});

describe('analytics counters', () => {
  it('adds daily counters and returns a zero-filled UTC day list with totals', async () => {
    const day1 = Date.UTC(2026, 11, 22, 10, 0, 0);
    const day2 = Date.UTC(2026, 11, 24, 10, 0, 0);
    await bumpAnalytics(env, { page_views: 2, sync_runs: 1, signals_new: 3 }, day1);
    await bumpAnalytics(env, { page_views: 3 }, day2);
    await bumpAnalytics(env, { page_views: 4 }, day2);

    const summary = await loadAnalytics(env, 3, day2);
    expect(summary.today).toBe('2026-12-24');
    expect(summary.timezone).toBe('UTC');
    expect(summary.days.map((d) => d.day)).toEqual(['2026-12-22', '2026-12-23', '2026-12-24']);
    expect(summary.days[0].page_views).toBe(2);
    expect(summary.days[0].sync_runs).toBe(1);
    expect(summary.days[0].signals_new).toBe(3);
    expect(summary.days[1].page_views).toBe(0);
    expect(summary.days[2].page_views).toBe(7);
    expect(summary.totals.page_views).toBe(9);
    expect(summary.totals.sync_runs).toBe(1);
    expect(summary.totals.backups_created).toBe(0);
  });

  it('does not fail a request when the analytics table is missing', async () => {
    const missing = {
      prepare() {
        throw new Error('no such table: analytics_daily');
      },
    } as unknown as D1Database;
    const badEnv = { DB: missing } as unknown as Env;
    await expect(bumpAnalytics(badEnv, { page_views: 1 })).resolves.toBeUndefined();
    const summary = await loadAnalytics(badEnv, 2, Date.UTC(2026, 11, 24, 12));
    expect(summary.totals.page_views).toBe(0);
    expect(summary.days).toHaveLength(2);
  });

  it('uses the UTC date for the day key', () => {
    expect(todayUtc(Date.UTC(2026, 11, 24, 23, 59, 59))).toBe('2026-12-24');
    expect(todayUtc(Date.UTC(2026, 11, 25, 0, 0, 0))).toBe('2026-12-25');
  });
});

describe('database backups in R2', () => {
  it('reports unavailable storage cleanly when FILES is missing', async () => {
    const noFiles = { DB: env.DB } as unknown as Env;
    const status = await buildBackupStatus(noFiles);
    expect(status.available).toBe(false);
    expect(status.count).toBe(0);
    await expect(createBackup(noFiles, 'manual')).rejects.toMatchObject({ status: 503 });
    await expect(maybeRunDailyBackup(noFiles)).resolves.toEqual({ ran: false });
    expect(await listBackups(noFiles)).toEqual([]);
  });

  it('builds a snapshot without login rate-limit rows or the sync lock', async () => {
    await setMeta(env, 'login_fail:abc', '{"count":2}');
    await setMeta(env, 'sync_lock', '12345');
    await setMeta(env, 'settings', '{"mode":"paper"}');
    const snapshot = await buildBackupSnapshot(env, Date.UTC(2026, 11, 24, 12, 0, 0));
    expect(snapshot.app).toBe('signaldeck');
    expect(snapshot.backup_version).toBe(1);
    expect(snapshot.created_at).toBe('2026-12-24T12:00:00.000Z');
    const meta = snapshot.meta as Array<{ key: string; value: string }>;
    expect(meta.some((r) => r.key === 'login_fail:abc')).toBe(false);
    expect(meta.some((r) => r.key === 'sync_lock')).toBe(false);
    expect(meta.some((r) => r.key === 'settings')).toBe(true);
    const tables = snapshot.tables as Record<string, unknown[]>;
    expect(Object.keys(tables)).toEqual(expect.arrayContaining(['posts', 'signals', 'positions', 'analytics_daily']));
  });

  it('creates, lists, downloads and prunes backups to the newest 14', async () => {
    let clock = Date.UTC(2026, 11, 24, 0, 0, 0);
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    for (let i = 0; i < BACKUP_KEEP + 2; i++) {
      clock += 1000;
      await createBackup(env, i % 2 === 0 ? 'auto' : 'manual');
    }
    const list = await listBackups(env);
    expect(list).toHaveLength(BACKUP_KEEP);
    expect(list[0].key > list[list.length - 1].key).toBe(true);
    const store = (env.FILES as unknown as MemoryR2).store;
    expect([...store.keys()].filter((k) => k.startsWith('backups/'))).toHaveLength(BACKUP_KEEP);

    const latest = await getLatestBackup(env);
    expect(latest.key).toBe(list[0].key);
    const body = JSON.parse(latest.body) as { app: string };
    expect(body.app).toBe('signaldeck');

    const status = await buildBackupStatus(env);
    expect(status.available).toBe(true);
    expect(status.count).toBe(BACKUP_KEEP);
    expect(status.last_key).toBe(list[0].key);
    expect(status.last_source).toBe('manual');
    expect(status.last_error).toBeNull();
    expect(status.last_at).toBe('2026-12-24T00:00:16.000Z');

    const analytics = await loadAnalytics(env, 1, clock);
    expect(analytics.totals.backups_created).toBe(BACKUP_KEEP + 2);
  });

  it('skips the automatic backup until a signal source is switched on', async () => {
    expect(await maybeRunDailyBackup(env)).toEqual({ ran: false });
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brain', enabled: false }]));
    expect(await maybeRunDailyBackup(env)).toEqual({ ran: false });
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brain', enabled: true }]));
    expect((await maybeRunDailyBackup(env)).ran).toBe(true);
  });

  it('lists the newest backup when storage holds more than one list page', async () => {
    const bucket = env.FILES as unknown as MemoryR2;
    for (let i = 0; i < 105; i++) {
      const key = `backups/2026-${String(i).padStart(4, '0')}-01-01T00-00-00-000Z-auto.json`;
      bucket.store.set(key, { body: '{}', uploaded: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 1000) });
    }
    const all = await listBackups(env);
    expect(all).toHaveLength(105);
    expect(all[0].key).toContain('2026-0104-01-01');
  });

  it('runs an automatic backup once per 24 hours', async () => {
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brain', enabled: true }]));
    const start = Date.UTC(2026, 11, 24, 12, 0, 0);
    let clock = start;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const first = await maybeRunDailyBackup(env);
    expect(first.ran).toBe(true);
    expect(first.backup?.source).toBe('auto');
    const again = await maybeRunDailyBackup(env);
    expect(again.ran).toBe(false);
    clock = start + 24 * 60 * 60 * 1000;
    const tomorrow = await maybeRunDailyBackup(env);
    expect(tomorrow.ran).toBe(true);
    expect((await listBackups(env)).length).toBe(2);
  });

  it('returns 404 from getLatestBackup when no snapshot exists', async () => {
    await expect(getLatestBackup(env)).rejects.toMatchObject({ status: 404 });
  });
});
