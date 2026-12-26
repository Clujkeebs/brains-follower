/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result } from '../src/worker/env';
import type { Env } from '../src/worker/env';
import { ensureSchema, LEVERAGE_MIGRATION_KEY, loadSettings, mapPosition, mapSignal, migrateLegacyLeverage } from '../src/worker/db';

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

const OLD_SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE posts (
  message_id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL,
  text TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  url TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  edited_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  reply_to_message_id INTEGER,
  images TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE post_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  seen_at TEXT NOT NULL
);
CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  pair TEXT,
  direction TEXT,
  entry_type TEXT,
  entry REAL,
  entry_low REAL,
  entry_high REAL,
  stop_loss REAL,
  take_profits TEXT NOT NULL,
  leverage INTEGER,
  confidence REAL NOT NULL,
  needs_review INTEGER NOT NULL,
  issues TEXT NOT NULL,
  suggested_capital_pct REAL,
  follow_status TEXT NOT NULL,
  follow_note TEXT,
  management TEXT,
  parsed_at TEXT NOT NULL,
  ai_review TEXT
);
CREATE TABLE positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  signal_id INTEGER,
  message_id INTEGER,
  pair TEXT NOT NULL,
  symbol TEXT,
  price_source TEXT,
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  entry_price REAL,
  planned_entry REAL,
  stop_loss REAL NOT NULL,
  initial_stop_loss REAL NOT NULL,
  take_profits TEXT NOT NULL,
  leverage INTEGER NOT NULL,
  leverage_used REAL,
  qty REAL NOT NULL,
  initial_qty REAL NOT NULL,
  notional REAL,
  margin REAL,
  risk_amount REAL NOT NULL,
  realized_pnl REAL NOT NULL DEFAULT 0,
  fees REAL NOT NULL DEFAULT 0,
  current_price REAL,
  filled_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  last_checked_at TEXT,
  exchange_order_id TEXT,
  exchange_position_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, position_id INTEGER NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, price REAL, qty REAL, pnl REAL, message TEXT);
CREATE TABLE live_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, action TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT);
`;

function oldDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(OLD_SCHEMA);
  const now = '2026-12-23T20:00:00.000Z';
  db.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(
    JSON.stringify({ mode: 'paper', follow_new: true, tp_weights: [50, 30], starting_equity: 50, fee_pct: 0.26, risk_pct: 5, max_leverage: 10, ai_gate: true }),
  );
  db.prepare(`INSERT INTO posts (message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`).run(
    101,
    'brainssignals',
    '#BTC long cmp Sl 43000 Tp 52000',
    now,
    'https://t.me/brainssignals/101',
    now,
    now,
  );
  db.prepare(`INSERT INTO posts (message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`).run(
    102,
    'brainssignals',
    'Close 50%',
    now,
    'https://t.me/brainssignals/102',
    now,
    now,
  );
  db.prepare(`INSERT INTO post_revisions (message_id, revision, text, seen_at) VALUES (?, 1, ?, ?)`).run(101, '#BTC long cmp Sl 43000 Tp 52000', now);
  db.prepare(`INSERT INTO signals (message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at, ai_review) VALUES (?, 'signal', 'BTC', 'long', 'market', NULL, NULL, NULL, 43000, '[52000]', 1, 0.9, 0, '[]', NULL, 'followed', 'Paper position #1', NULL, ?, ?)`).run(
    101,
    now,
    JSON.stringify({ verdict: 'take', confidence: 0.8, summary: 'ok', reasons: [], image_read: null, provider: 'kilo', model: 'nvidia/nemotron-3.5-lightning:free', images_read: 0, at: now, error: null }),
  );
  db.prepare(`INSERT INTO signals (message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at, ai_review) VALUES (?, 'management', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', NULL, 0.9, 0, '[]', NULL, 'notice', NULL, NULL, ?, NULL)`).run(102, now);
  db.prepare(
    `INSERT INTO positions (mode, signal_id, message_id, pair, symbol, price_source, direction, status, entry_type, entry_price, planned_entry, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, filled_at, closed_at, close_reason, last_checked_at, exchange_order_id, exchange_position_id, note, created_at, updated_at)
     VALUES ('paper', 1, 101, 'BTC', 'XBTUSD', 'kraken', 'long', 'open', 'market', 47000, NULL, 43000, 43000, '[]', 1, 1, 0.001, 0.001, 47, 47, 4, 0, 0.12, 47000, ?, NULL, NULL, ?, NULL, NULL, NULL, ?, ?)`,
  ).run(now, now, now, now);
  db.prepare(`INSERT INTO events (position_id, ts, type, price, qty, pnl, message) VALUES (1, ?, 'opened', 47000, 0.001, -0.12, 'Entered long BTC')`).run(now);
  return db;
}

describe('single-channel database migration (ensureSchema)', () => {
  it('rebuilds posts/signals with uid keys, keeps all rows, and lets two channels share a message id', async () => {
    const raw = oldDatabase();
    const db = new SqliteD1(raw) as unknown as D1Database;
    const env = { DB: db } as unknown as Env;

    await ensureSchema(db);

    const posts = raw.prepare(`SELECT uid, message_id, channel FROM posts ORDER BY message_id`).all() as Array<{ uid: string; message_id: number; channel: string }>;
    expect(posts).toEqual([
      { uid: 'brainssignals:101', message_id: 101, channel: 'brainssignals' },
      { uid: 'brainssignals:102', message_id: 102, channel: 'brainssignals' },
    ]);

    const signals = raw.prepare(`SELECT id, uid, channel, message_id, ai_review FROM signals ORDER BY id`).all() as Array<Record<string, unknown>>;
    expect(signals.length).toBe(2);
    expect(signals[0].uid).toBe('brainssignals:101');
    expect(signals[0].channel).toBe('brainssignals');
    expect(signals[0].message_id).toBe(101);
    expect(String(signals[0].ai_review)).toContain('"verdict":"take"');
    expect(signals[1].uid).toBe('brainssignals:102');

    const revs = raw.prepare(`SELECT uid, message_id, revision FROM post_revisions`).all() as Array<{ uid: string; message_id: number; revision: number }>;
    expect(revs).toEqual([{ uid: 'brainssignals:101', message_id: 101, revision: 1 }]);

    // Message watch: the posts table gets a deleted_at column and post_changes exists.
    const migratedCols = raw.prepare(`PRAGMA table_info(posts)`).all() as Array<{ name: string }>;
    expect(migratedCols.some((c) => c.name === 'deleted_at')).toBe(true);
    const changeTable = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'post_changes'`).get() as { name: string } | undefined;
    expect(changeTable?.name).toBe('post_changes');

    const posRow = raw.prepare(`SELECT * FROM positions WHERE id = 1`).get() as Record<string, unknown>;
    expect(posRow.channel).toBe('brainssignals');
    expect(posRow.ai_provider).toBeNull();
    expect(posRow.ai_model).toBeNull();
    const pos = mapPosition(posRow);
    expect(pos.channel).toBe('brainssignals');
    expect(pos.qty).toBeCloseTo(0.001, 9);

    const sig = mapSignal(signals[0] as Record<string, unknown>);
    expect(sig.channel).toBe('brainssignals');
    expect(sig.ai_review?.verdict).toBe('take');

    // Second channel can now store the same Telegram message id.
    raw
      .prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES ('other:101', 101, 'other', 'hi', '2026-12-24T00:00:00.000Z', 'https://t.me/other/101', 1, NULL, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z', NULL, '[]')`)
      .run();
    raw
      .prepare(`INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at, ai_review) VALUES ('other:101', 'other', 101, 'noise', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', NULL, 0, 0, '[]', NULL, 'ignored', NULL, NULL, '2026-12-24T00:00:00.000Z', NULL)`)
      .run();
    const count = raw.prepare(`SELECT COUNT(*) AS n FROM signals WHERE message_id = 101`).get() as { n: number };
    expect(count.n).toBe(2);

    // Stored settings are cleaned: new defaults appear and legacy keys are gone.
    const settings = await loadSettings(env);
    expect(settings.poll_interval_sec).toBe(120);
    expect(settings.position_size_pct).toBe(100);
    expect(settings.risk_cap_pct).toBe(100);
    // A stored leverage cap inside 1..20 is kept (10 here); higher values clamp to 20.
    expect(settings.max_leverage).toBe(10);
    expect(settings.channels).toEqual({});
    expect('risk_pct' in settings).toBe(false);
    expect('ai_gate' in settings).toBe(false);

    // A second ensureSchema call is a cheap no-op.
    await expect(ensureSchema(db)).resolves.toBeUndefined();
  });
});

describe('legacy max leverage default migration', () => {
  it('raises an old stored 1x default once, for the owner and members, and keeps a later 1x choice', async () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE members (user_id TEXT PRIMARY KEY, settings TEXT NOT NULL);
    `);
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ mode: 'paper', max_leverage: 1, fee_pct: 0.26 }));
    raw.prepare(`INSERT INTO members (user_id, settings) VALUES ('m1', ?)`).run(JSON.stringify({ max_leverage: 1 }));
    raw.prepare(`INSERT INTO members (user_id, settings) VALUES ('m2', ?)`).run(JSON.stringify({ max_leverage: 5 }));
    raw.prepare(`INSERT INTO members (user_id, settings) VALUES ('m3', ?)`).run(JSON.stringify({ follow_new: true }));
    const db = new SqliteD1(raw) as unknown as D1Database;
    const env = { DB: db } as unknown as Env;
    const settingsOf = (userId: string) =>
      JSON.parse((raw.prepare(`SELECT settings FROM members WHERE user_id = ?`).get(userId) as { settings: string }).settings) as { max_leverage?: number };

    await migrateLegacyLeverage(db);
    // The old 1x default (and a missing cap) becomes the current default of 20x.
    expect(JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = 'settings'`).get() as { value: string }).value)).toMatchObject({ max_leverage: 20, fee_pct: 0.26 });
    expect(settingsOf('m1').max_leverage).toBe(20);
    expect(settingsOf('m3').max_leverage).toBe(20);
    // A real choice (5x here) is kept.
    expect(settingsOf('m2').max_leverage).toBe(5);
    expect((await loadSettings(env)).max_leverage).toBe(20);
    expect((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(LEVERAGE_MIGRATION_KEY) as { value: string }).value).toBe('1');

    // A 1x cap saved after the migration is the owner's choice: the migration does not run again.
    raw.prepare(`UPDATE meta SET value = ? WHERE key = 'settings'`).run(JSON.stringify({ mode: 'paper', max_leverage: 1 }));
    await migrateLegacyLeverage(db);
    expect((await loadSettings(env)).max_leverage).toBe(1);
  });
});
