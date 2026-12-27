/// <reference types="node" />
// Regression tests for the HTTP layer. Every request goes through the real worker entry point
// (src/worker/index.ts), so routing, authentication, status codes and headers are all covered.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker/index';
import type { D1Database, D1Result, Env, ExecutionContext, R2Bucket, R2ObjectBody, R2ObjectInfo } from '../src/worker/env';
import { ensureSchema, getMeta, setMeta } from '../src/worker/db';
import { addDeskTerminal, loadAnalytics } from '../src/worker/core';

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

/** In-memory R2 stand-in, enough for the backup routes. */
class MemoryR2 {
  store = new Map<string, string>();
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async get(key: string): Promise<R2ObjectBody | null> {
    const body = this.store.get(key);
    if (body === undefined) return null;
    return { key, size: body.length, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer };
  }
  async list(options: { prefix?: string } = {}): Promise<{ objects: R2ObjectInfo[] }> {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(options.prefix ?? '')).sort();
    return { objects: keys.map((key) => ({ key, size: this.store.get(key)!.length })) };
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.store.delete(key);
  }
}

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
const KEY_1 = 'test-cron-key-one';
const KEY_2 = 'test-cron-key-two';
const GATE = 'test-gate-path';
const HTML = '<!doctype html><title>desk shell</title>';

let raw: DatabaseSync;
let db: D1Database;
let env: Env;
let bucket: MemoryR2;
let network: ReturnType<typeof vi.fn>;

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;

interface CallOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  owner?: boolean;
  env?: Env;
  origin?: string;
}

async function call(path: string, o: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.owner) headers['x-owner-token'] = OWNER;
  const init: RequestInit = { method: o.method ?? 'GET', headers };
  if (o.body !== undefined) init.body = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
  return worker.fetch(new Request(`${o.origin ?? SITE}${path}`, init), o.env ?? env, ctx);
}

const post = (path: string, body: unknown = {}, o: CallOptions = {}) => call(path, { ...o, method: 'POST', body });
const read = async (res: Response) => (await res.json()) as any;

/** A webhook-only terminal is a valid signal source that needs no network, so a sync succeeds offline. */
async function addWebhookTerminal(name = 'Desk Bot') {
  const list = await addDeskTerminal(env, { name });
  return list.find((t) => t.name === name)!;
}

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  db = new SqliteD1(raw) as unknown as D1Database;
  await ensureSchema(db);
});

beforeEach(() => {
  raw.exec(
    `DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM live_log; DELETE FROM positions; DELETE FROM signals; DELETE FROM posts; DELETE FROM analytics_daily; DELETE FROM agent_chats; DELETE FROM agent_automations; DELETE FROM agent_runs; DELETE FROM meta;`,
  );
  bucket = new MemoryR2();
  env = { DB: db, FILES: bucket as unknown as R2Bucket, OWNER_TOKEN: OWNER, SECRET_PATH: GATE, CRON_KEY: KEY_1, CRON_KEY_2: KEY_2 } as Env;
  // No test may reach a real exchange, Telegram or an AI provider.
  network = vi.fn(async () => {
    throw new Error('network is off in tests');
  });
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('__INDEX_HTML__', HTML);
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

describe('owner lock', () => {
  const PRIVATE: Array<[string, string]> = [
    ['GET', '/api/state'],
    ['GET', '/api/backups/latest'],
    ['POST', '/api/background/run'],
    ['POST', '/api/analytics/view'],
    ['POST', '/api/backups'],
    ['POST', '/api/terminals'],
    ['POST', '/api/settings'],
    ['POST', '/api/live/enable'],
    ['POST', '/api/paper/reset'],
    ['GET', '/api/automations'],
    ['POST', '/api/automations'],
  ];

  it.each(PRIVATE)('%s %s answers 401 without the password and does no work', async (method, path) => {
    for (const headers of [{}, { 'x-owner-token': 'wrong' }, { 'x-cron-key': KEY_1 }, { cookie: 'bf_session=9999999999.bad' }]) {
      const res = await call(path, { method, headers: headers as Record<string, string>, body: method === 'POST' ? {} : undefined });
      expect(res.status).toBe(401);
      expect((await read(res)).error).toBe('locked');
    }
    expect(raw.prepare('SELECT COUNT(*) AS n FROM meta').get()).toEqual({ n: 0 });
    expect(bucket.store.size).toBe(0);
    expect(network).not.toHaveBeenCalled();
  });

  it('stays locked on a deployed host when OWNER_TOKEN is missing, but opens on localhost', async () => {
    const open = { ...env, OWNER_TOKEN: undefined } as Env;
    expect((await post('/api/analytics/view', {}, { env: open })).status).toBe(401);
    expect((await post('/api/login', { password: '' }, { env: open })).status).toBe(503);
    expect((await post('/api/analytics/view', {}, { env: open, origin: 'http://localhost:8787' })).status).toBe(200);
  });

  it('logs in with a secure cookie that opens private routes', async () => {
    const res = await post('/api/login', { password: OWNER });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect((await post('/api/analytics/view', {}, { headers: { cookie: cookie.split(';')[0] } })).status).toBe(200);
  });

  it('blocks an address after six wrong passwords, even with the right one', async () => {
    const from = { headers: { 'cf-connecting-ip': '203.0.113.7' } };
    for (let i = 0; i < 6; i++) expect((await post('/api/login', { password: 'nope' }, from)).status).toBe(401);
    expect((await post('/api/login', { password: OWNER }, from)).status).toBe(429);
    expect((await post('/api/login', { password: OWNER }, { headers: { 'cf-connecting-ip': '203.0.113.8' } })).status).toBe(200);
  });
});

describe('/api/cron', () => {
  it('is hidden when no scheduler key is configured', async () => {
    const none = { ...env, CRON_KEY: undefined, CRON_KEY_2: ' ' } as Env;
    expect((await post('/api/cron', {}, { env: none, headers: { 'x-cron-key': KEY_1 } })).status).toBe(404);
  });

  it('rejects a missing or wrong key, and the owner password is not a scheduler key', async () => {
    expect((await post('/api/cron')).status).toBe(401);
    expect((await post('/api/cron', {}, { headers: { 'x-cron-key': 'wrong' } })).status).toBe(401);
    expect((await call('/api/cron/wrong')).status).toBe(401);
    expect((await post('/api/cron', {}, { owner: true })).status).toBe(401);
    expect(await getMeta(env, 'last_cron')).toBeNull();
  });

  it('accepts either key by header or path, for GET and POST', async () => {
    await addWebhookTerminal();
    const hits = [
      await post('/api/cron', {}, { headers: { 'x-cron-key': KEY_1 } }),
      await post('/api/cron', {}, { headers: { 'x-cron-key': KEY_2 } }),
      await call(`/api/cron/${KEY_1}`),
      await call('/api/cron', { headers: { 'x-cron-key': KEY_2 } }),
    ];
    expect(hits.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const bodies = await Promise.all(hits.map(read));
    expect(bodies.every((b) => b.ok === true)).toBe(true);
    // Only the first ping is due for a poll. The rest are cheap heartbeats.
    expect(bodies.map((b) => b.result.polled)).toEqual([true, false, false, false]);
    expect(JSON.parse((await getMeta(env, 'last_cron'))!)).toMatchObject({ ok: true });
    expect((await call('/api/cron', { method: 'DELETE', headers: { 'x-cron-key': KEY_1 } })).status).toBe(404);
  });

  it('answers 503 with the reason when the sync fails, so scheduler logs show it', async () => {
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
    const res = await post('/api/cron', {}, { headers: { 'x-cron-key': KEY_1 } });
    expect(res.status).toBe(503);
    const body = await read(res);
    expect(body.ok).toBe(false);
    expect(body.result.errors.join(' ')).toContain('@brainssignals');
    expect(JSON.parse((await getMeta(env, 'last_cron'))!)).toMatchObject({ ok: false });
    // The lock is released after a failure, so the next ping is not stuck behind it.
    expect(await getMeta(env, 'sync_lock')).toBe('0');
  });
});

describe('POST /api/background/run', () => {
  it('runs the scheduler work for the owner and returns a message with fresh state', async () => {
    await addWebhookTerminal();
    const first = await read(await post('/api/background/run', {}, { owner: true }));
    expect(first).toMatchObject({ ok: true, message: 'Background sync ok: 0 new items' });
    expect(first.state.sync.background).toMatchObject({ configured: true, last_ok: true });
    const second = await read(await post('/api/background/run', {}, { owner: true }));
    expect(second.message).toBe('Background sync ok: checks are already current');
  });

  it('reports a failed sync in the message', async () => {
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
    const body = await read(await post('/api/background/run', {}, { owner: true }));
    expect(body.ok).toBe(false);
    expect(body.message).toContain('finished with errors');
    expect(body.message).toContain('@brainssignals');
  });

  it('is POST only', async () => {
    expect((await call('/api/background/run', { owner: true })).status).toBe(404);
  });
});

describe('POST /api/analytics/view', () => {
  it('adds one page view per call', async () => {
    for (let i = 0; i < 3; i++) expect((await post('/api/analytics/view', {}, { owner: true })).status).toBe(200);
    expect((await loadAnalytics(env, 1)).totals.page_views).toBe(3);
  });
});

describe('/api/backups', () => {
  it('creates a backup and downloads the same snapshot as a private attachment', async () => {
    const terminal = await addWebhookTerminal();
    const made = await post('/api/backups', { action: 'create' }, { owner: true });
    expect(made.status).toBe(200);
    const body = await read(made);
    expect(body.backup.source).toBe('manual');
    expect(body.state.backups).toMatchObject({ available: true, count: 1, last_key: body.backup.key });

    const res = await call('/api/backups/latest', { owner: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${body.backup.key.split('/').pop()}"`);
    const text = await res.text();
    expect(text).toBe(bucket.store.get(body.backup.key));
    expect(JSON.parse(text).app).toBe('signaldeck');
    expect(text).toContain(terminal.id);
    // Deployment secrets live in the environment and must never reach a backup file.
    for (const secret of [OWNER, KEY_1, KEY_2, GATE]) expect(text).not.toContain(secret);
  });

  it('answers 404 before the first backup, 400 for other actions and 503 without R2', async () => {
    expect((await call('/api/backups/latest', { owner: true })).status).toBe(404);
    expect((await post('/api/backups', { action: 'delete' }, { owner: true })).status).toBe(400);
    expect(bucket.store.size).toBe(0);
    const noFiles = { ...env, FILES: undefined } as Env;
    expect((await post('/api/backups', {}, { owner: true, env: noFiles })).status).toBe(503);
    expect((await call('/api/backups/latest', { owner: true, env: noFiles })).status).toBe(503);
  });
});

describe('/api/terminals and /api/terminal/webhook', () => {
  it('adds, tests, toggles and removes a terminal', async () => {
    const added = await read(await post('/api/terminals', { action: 'add', terminal: { name: 'Desk Bot' } }, { owner: true }));
    expect(added.state.terminals).toHaveLength(1);
    const { id } = added.state.terminals[0];
    expect((await read(await post('/api/terminals', { action: 'test', id }, { owner: true }))).ok).toBe(true);
    const off = await read(await post('/api/terminals', { action: 'toggle', id, enabled: false }, { owner: true }));
    expect(off.state.terminals[0].enabled).toBe(false);
    expect((await read(await post('/api/terminals', { action: 'test', id }, { owner: true }))).ok).toBe(false);
    const gone = await read(await post('/api/terminals', { action: 'remove', id }, { owner: true }));
    expect(gone.state.terminals).toHaveLength(0);
    expect((await post('/api/terminals', { action: 'explode' }, { owner: true })).status).toBe(400);
  });

  it('takes webhook calls with the terminal secret only', async () => {
    const t = await addWebhookTerminal();
    // An old call is stored as history, so this test never opens a position.
    const signal = { id: 'call-1', symbol: 'BTC', side: 'buy', entry: 100, stopLoss: 90, takeProfits: [120], timestamp: '2026-01-01T00:00:00Z' };
    expect((await call('/api/terminal/webhook')).status).toBe(405);
    expect((await post('/api/terminal/webhook', signal)).status).toBe(401);
    expect((await post('/api/terminal/webhook', signal, { owner: true })).status).toBe(401);
    expect((await post('/api/terminal/webhook', '{bad', { headers: { 'x-terminal-secret': t.secret } })).status).toBe(400);

    const ok = await post('/api/terminal/webhook', signal, { headers: { 'x-terminal-secret': t.secret } });
    expect(ok.status).toBe(200);
    expect(await read(ok)).toMatchObject({ ok: true, accepted: 1, history: 1, duplicates: 0 });
    const again = await post('/api/terminal/webhook', signal, { headers: { authorization: `Bearer ${t.secret}` } });
    expect(await read(again)).toMatchObject({ accepted: 0, duplicates: 1 });

    await post('/api/terminals', { action: 'toggle', id: t.id, enabled: false }, { owner: true });
    expect((await post('/api/terminal/webhook', signal, { headers: { 'x-terminal-secret': t.secret } })).status).toBe(403);
    // A terminal secret is an intake token. It must not open the dashboard API.
    expect((await call('/api/state', { headers: { 'x-owner-token': t.secret } })).status).toBe(401);
  });
});

describe('POST /api/paper/balance', () => {
  const now = () => new Date().toISOString();
  const addPaperPosition = (status: 'open' | 'closed', realized = 0) =>
    raw
      .prepare(
        `INSERT INTO positions (mode, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, created_at, updated_at)
         VALUES ('paper', 'BTC', 'long', ?, 'market', 100, 90, 90, '[]', 1, 1, 1, 10, ?, 0, ?, ?)`,
      )
      .run(status, realized, now(), now());

  it('sets the paper balance and, with reset, starts the paper account again at that amount', async () => {
    expect((await post('/api/settings', { position_size_pct: 42 }, { owner: true })).status).toBe(200);
    addPaperPosition('closed', 25);
    addPaperPosition('open');
    const res = await post('/api/paper/balance', { amount: 2500, reset: true }, { owner: true });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect(body.message).toBe('Practice balance set to $2,500');
    expect(body.state.settings).toMatchObject({ starting_equity: 2500, position_size_pct: 42 });
    expect(body.state.account).toMatchObject({ equity: 2500, startingEquity: 2500, freePaperCash: 2500 });
    expect(body.state.positions).toEqual([]);
    expect(body.state.trades).toEqual([]);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect((await read(await call('/api/state', { owner: true }))).settings.starting_equity).toBe(2500);
  });

  it('keeps trades when reset is false, and takes any amount from $10 to $100,000,000', async () => {
    addPaperPosition('open');
    const res = await post('/api/paper/balance', { amount: 12345.67, reset: false }, { owner: true });
    expect(res.status).toBe(200);
    const body = await read(res);
    expect(body.message).toBe('Practice balance set to $12,345.67');
    expect(body.state.positions).toHaveLength(1);
    expect(body.state.account.startingEquity).toBe(12345.67);
    expect(body.state.account.freePaperCash).toBeCloseTo(12345.67 - 100, 6);
    expect((await post('/api/paper/balance', { amount: 100_000_000, reset: false }, { owner: true })).status).toBe(200);
    expect((await post('/api/paper/balance', { amount: 10, reset: false }, { owner: true })).status).toBe(200);
  });

  it('refuses bad amounts and is off while live trading is on', async () => {
    for (const amount of [9.99, 100_000_001, 'abc', '', null, undefined, true]) {
      const res = await post('/api/paper/balance', { amount }, { owner: true });
      expect(res.status, JSON.stringify(amount)).toBe(400);
    }
    expect((await read(await call('/api/state', { owner: true }))).settings.starting_equity).toBe(50);
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live', starting_equity: 50 }));
    const live = await post('/api/paper/balance', { amount: 1000 }, { owner: true });
    expect(live.status).toBe(400);
    expect((await read(live)).error).toContain('paper mode');
    expect((await read(await call('/api/state', { owner: true }))).settings.starting_equity).toBe(50);
    // A member's call can never change the owner's balance.
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
  });
});

describe('live mode guard', () => {
  it('starts in paper mode and refuses live mode without Kraken keys', async () => {
    await addWebhookTerminal();
    expect((await read(await call('/api/state', { owner: true }))).settings.mode).toBe('paper');
    const res = await post('/api/live/enable', { confirmTradeOnly: true }, { owner: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await read(await call('/api/state', { owner: true }))).settings.mode).toBe('paper');
  });

  it('never enables live mode when no password is set, even on localhost', async () => {
    const open = { ...env, OWNER_TOKEN: undefined, KRAKEN_API_KEY: 'k', KRAKEN_API_SECRET: 's' } as Env;
    const res = await post('/api/live/enable', { confirmTradeOnly: true }, { env: open, origin: 'http://localhost:8787' });
    expect(res.status).toBe(403);
    expect(network).not.toHaveBeenCalled();
  });
});

describe('errors and page gate', () => {
  it('answers 404 for unknown routes and 400 for bad JSON, and counts the error', async () => {
    expect((await call('/api/nope', { owner: true })).status).toBe(404);
    expect((await post('/api/nope', {}, { owner: true })).status).toBe(404);
    expect((await post('/api/backups', '{bad', { owner: true })).status).toBe(400);
    expect((await loadAnalytics(env, 1)).totals.api_errors).toBe(1);
  });

  it('serves the lock screen at / and at the secret path, and never without a password', async () => {
    const page = await call(`/s/${GATE}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(HTML);
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self' https://static.cloudflareinsights.com");
    expect(csp).toContain("connect-src 'self' https://cloudflareinsights.com");
    expect(csp).toContain("object-src 'none'");
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    const root = await call('/');
    expect(root.status).toBe(200);
    expect(await root.text()).toBe(await (await call(`/s/${GATE}/`)).text());
    expect((await call('/api/state')).status).toBe(401);
    expect((await call('/', { env: { ...env, OWNER_TOKEN: undefined } as Env })).status).toBe(404);
    for (const path of ['/s/', '/s/wrong/', '/index.html']) expect((await call(path)).status).toBe(404);
    expect((await call('/', { owner: true })).status).toBe(200);
  });
});

describe('/api/automations', () => {
  it('lets the owner add, change, run and delete automations, and runs due ones from cron', async () => {
    expect(await read(await call('/api/automations', { owner: true }))).toEqual({ automations: [], runs: [] });

    const add = await post('/api/automations', { action: 'create', name: 'Trade check', instruction: 'Check my open trades.', every_minutes: 60 }, { owner: true });
    expect(add.status).toBe(200);
    const body = await read(add);
    expect(body.message).toBe('Automation "Trade check" added');
    expect(body.automations).toMatchObject([{ name: 'Trade check', instruction: 'Check my open trades.', every_minutes: 60, daily_at: '', enabled: true, allow_changes: false }]);
    expect(body.state.viewer.role).toBe('owner');
    const a = body.automations[0];

    const upd = await read(await post('/api/automations', { action: 'update', id: a.id, enabled: false, allow_changes: true }, { owner: true }));
    expect(upd.automations[0]).toMatchObject({ id: a.id, enabled: false, allow_changes: true, every_minutes: 60 });
    const bad: Array<[Record<string, unknown>, number]> = [
      [{ action: 'create', name: 'Bad', instruction: 'x', every_minutes: 5 }, 400],
      [{ action: 'create', name: 'Bad', instruction: 'x', daily_at: '9pm' }, 400],
      [{ action: 'update', id: 999, enabled: false }, 404],
      [{ action: 'delete', id: 999 }, 404],
      [{ action: 'run', id: 999 }, 404],
      [{ action: 'nope' }, 400],
    ];
    for (const [payload, status] of bad) expect((await post('/api/automations', payload, { owner: true })).status, JSON.stringify(payload)).toBe(status);

    // With no AI reachable in tests, a manual run records the failure and says so; the route does not crash.
    const ran = await read(await post('/api/automations', { action: 'run', id: a.id }, { owner: true }));
    expect(ran.ok).toBe(false);
    expect(ran.message).toBe('Automation failed: The AI is not answering right now. Try again in a minute.');
    expect(ran.runs[0]).toMatchObject({ automation_id: a.id, title: 'Trade check', status: 'error', summary: 'The AI is not answering right now. Try again in a minute.' });
    expect(ran.automations[0]).toMatchObject({ last_status: 'error', last_summary: 'The AI is not answering right now. Try again in a minute.' });

    const del = await read(await post('/api/automations', { action: 'delete', id: a.id }, { owner: true }));
    expect(del.message).toBe('Automation deleted');
    expect(del.automations).toEqual([]);
    expect(del.runs).toHaveLength(1);

    // A due automation runs from cron. Its AI failure is saved on the run and never fails the sync answer.
    const due = await read(await post('/api/automations', { action: 'create', name: 'Due check', instruction: 'Check my trades.', daily_at: '08:00' }, { owner: true }));
    const dueId = due.automations[0].id;
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(new Date(Date.now() - 60_000).toISOString(), dueId);
    await addWebhookTerminal();
    const cron = await post('/api/cron', {}, { headers: { 'x-cron-key': KEY_1 } });
    expect(cron.status).toBe(200);
    const cronBody = await read(cron);
    expect(cronBody.ok).toBe(true);
    expect(cronBody.automations).toEqual({ ran: 1, ok: 0 });
    const after = raw.prepare(`SELECT last_status, next_run_at FROM agent_automations WHERE id = ?`).get(dueId) as { last_status: string; next_run_at: string };
    expect(after.last_status).toBe('error');
    expect(Date.parse(after.next_run_at)).toBeGreaterThan(Date.now());
    const again = await read(await post('/api/cron', {}, { headers: { 'x-cron-key': KEY_1 } }));
    expect(again.ok).toBe(true);
    expect(again.automations).toEqual({ ran: 0, ok: 0 });
  });
});
