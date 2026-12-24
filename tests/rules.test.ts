/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal } from '../src/worker/db';
import { followSignal } from '../src/worker/core';
import { makePriceContext } from '../src/worker/prices';
import { addCustomModel } from '../src/worker/ai';
import type { Settings } from '../src/lib/types';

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

let raw: DatabaseSync;
let env: Env;

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  const db = new SqliteD1(raw) as unknown as D1Database;
  env = { DB: db } as unknown as Env;
  await ensureSchema(db);
});

beforeEach(() => {
  raw.exec(`DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM live_log; DELETE FROM positions; DELETE FROM signals; DELETE FROM posts; DELETE FROM meta;`);
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

const P = '#BTC long\nEntry 100\nSL 90\nTP 110, 120';
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const PAIR_XBTUSD = {
  XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 },
};

function hourlyRows(price: number): unknown[][] {
  const hour = Math.floor(Date.now() / 3_600_000) * 3600;
  const rows: unknown[][] = [];
  for (let i = 0; i < 30; i++) {
    const close = Math.round(price * (1 + (0.05 * (i - 29)) / 29) * 100) / 100;
    const open = i === 0 ? Math.round(close * 0.999 * 100) / 100 : (rows[i - 1][4] as number);
    const high = Math.round(Math.max(open, close) * 1.004 * 100) / 100;
    const low = Math.round(Math.min(open, close) * 0.996 * 100) / 100;
    rows.push([hour - (29 - i) * 3600, open, high, low, close, close, 100 + i, 10 + i]);
  }
  return rows;
}

function krakenPublic(url: URL, price: number): Response | undefined {
  if (url.hostname !== 'api.kraken.com') return undefined;
  if (url.pathname === '/0/public/AssetPairs') return jsonRes({ error: [], result: PAIR_XBTUSD });
  if (url.pathname === '/0/public/Ticker') return jsonRes({ error: [], result: { XBTUSD: { c: [String(price), '1'] } } });
  if (url.pathname === '/0/public/OHLC') {
    const now = Math.floor(Date.now() / 1000);
    const rows =
      url.searchParams.get('interval') === '60'
        ? hourlyRows(price)
        : [1, 2].map((i) => [now - (3 - i) * 60, price, price * 1.001, price * 0.999, price, price, 1, 1]);
    return jsonRes({ error: [], result: { XBTUSD: rows, last: 0 } });
  }
  return undefined;
}

const callReply = (call: 'execute' | 'skip', confidence = 80) =>
  jsonRes({ choices: [{ message: { content: JSON.stringify({ call, confidence, reason: 'test call' }) } }] });

type FetchRecord = { url: string; body: string; auth?: string };
function stub(handler: (url: URL, body: string) => Response | undefined): FetchRecord[] {
  const calls: FetchRecord[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input);
      const url = new URL(rawUrl);
      const body = typeof init?.body === 'string' ? init.body : '';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: url.toString(), body, auth: headers.authorization });
      const res = handler(url, body);
      if (!res) throw new Error(`Unexpected fetch in test: ${url}`);
      return res;
    }),
  );
  return calls;
}

function seed() {
  const at = new Date().toISOString();
  raw
    .prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'testchannel', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`)
    .run('testchannel:1', 1, P, at, 'https://t.me/testchannel/1', at, at);
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES ('testchannel:1', 'testchannel', 1, 'signal', 'BTC', 'long', 'limit', 100, 90, '[110,120]', 0.9, 0, '[]', 'new', ?)`,
    )
    .run(at);
  const row = raw.prepare(`SELECT * FROM signals WHERE message_id = 1`).get() as Record<string, unknown>;
  return { sig: mapSignal(row), id: Number(row.id) };
}

function seedPosition(status: string, createdAt: string, mode = 'paper') {
  raw
    .prepare(
      `INSERT INTO positions (mode, pair, direction, status, entry_type, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, created_at, updated_at)
       VALUES (?, 'ETH', 'long', ?, 'market', 90, 90, '[]', 1, 1, 1, 1, ?, ?)`,
    )
    .run(mode, status, createdAt, createdAt);
}

function statusOf(id: number): { follow_status: string; follow_note: string | null } {
  return raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(id) as { follow_status: string; follow_note: string | null };
}
function positionCount(): number {
  return Number((raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get() as { n: number }).n);
}
const isKilo = (url: URL) => url.hostname === 'ai-gateway.kilo.ai';
const isLockPrompt = (body: string) => body.includes('You are the trader of an automated crypto signal desk');
const isRecheck = (body: string) => body.includes('RE-CHECK PASS');

async function settingsWith(over: Partial<Settings>): Promise<Settings> {
  return { ...(await loadSettings(env)), ...over };
}

describe('owner desk rules', () => {
  it('sends custom rules to the AI in both the lock-in and the re-check prompt', async () => {
    const { sig, id } = seed();
    const calls = stub((url, body) => {
      if (isKilo(url)) return isRecheck(body) ? callReply('execute', 80) : callReply('execute', 80);
      return krakenPublic(url, 105);
    });
    await followSignal(env, await settingsWith({ follow_new: true, custom_rules: 'Only trade BTC and ETH. Skip late entries.' }), sig, makePriceContext(env));
    const ai = calls.filter((c) => isKilo(new URL(c.url)));
    expect(ai).toHaveLength(2);
    expect(ai.filter((c) => isLockPrompt(c.body))).toHaveLength(1);
    expect(ai.filter((c) => isRecheck(c.body))).toHaveLength(1);
    for (const c of ai) {
      expect(c.body).toContain('Owner rules (set by the desk owner; mandatory');
      expect(c.body).toContain('Only trade BTC and ETH. Skip late entries.');
    }
    expect(statusOf(id).follow_status).toBe('followed');
    expect(positionCount()).toBe(1);
  });

  it('blocks a trade below the minimum reward:risk before any AI call', async () => {
    const { sig, id } = seed();
    const calls = stub((url) => krakenPublic(url, 105));
    // Risk 15 (105 -> 90), reward 5 (105 -> 110): reward:risk 0.33.
    await followSignal(env, await settingsWith({ follow_new: true, min_reward_risk: 1 }), sig, makePriceContext(env));
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(0);
    const st = statusOf(id);
    expect(st.follow_status).toBe('skipped_invalid');
    expect(st.follow_note).toContain('Owner rule: reward:risk 0.33');
    expect(positionCount()).toBe(0);
  });

  it('blocks a trade when the max open positions limit is reached', async () => {
    const { sig, id } = seed();
    seedPosition('open', new Date().toISOString());
    const calls = stub((url) => krakenPublic(url, 105));
    await followSignal(env, await settingsWith({ follow_new: true, max_open_positions: 1 }), sig, makePriceContext(env));
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(0);
    const st = statusOf(id);
    expect(st.follow_status).toBe('skipped_invalid');
    expect(st.follow_note).toContain('Owner rule: 1 open position');
    expect(positionCount()).toBe(1);
  });

  it('blocks a trade when the max new trades per day limit is reached', async () => {
    const { sig, id } = seed();
    seedPosition('closed', new Date().toISOString());
    const calls = stub((url) => krakenPublic(url, 105));
    await followSignal(env, await settingsWith({ follow_new: true, max_trades_per_day: 1 }), sig, makePriceContext(env));
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(0);
    const st = statusOf(id);
    expect(st.follow_status).toBe('skipped_invalid');
    expect(st.follow_note).toContain('Owner rule: 1 new trade');
    expect(positionCount()).toBe(1);
  });

  it('blocks an EXECUTE call when the re-check confidence is below the owner minimum', async () => {
    const { sig, id } = seed();
    stub((url, body) => {
      if (isKilo(url)) return isRecheck(body) ? callReply('execute', 70) : callReply('execute', 90);
      return krakenPublic(url, 105);
    });
    await followSignal(env, await settingsWith({ follow_new: true, min_ai_confidence_pct: 85 }), sig, makePriceContext(env));
    const st = statusOf(id);
    expect(st.follow_status).toBe('ai_skipped');
    expect(st.follow_note).toContain('Owner rule: AI re-check confidence 70% is below the minimum 85%');
    expect(positionCount()).toBe(0);
  });

  it('checks the reward:risk rule again at the execution price after the AI call', async () => {
    const { sig, id } = seed();
    let ticker = 0;
    stub((url, body) => {
      if (isKilo(url)) return callReply('execute', 80);
      if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/Ticker') {
        ticker++;
        return krakenPublic(url, ticker === 1 ? 105 : 108);
      }
      return krakenPublic(url, 105);
    });
    // At 105: reward 5 / risk 15 = 0.33 (passes 0.3). At the re-check price 108: reward 2 / risk 18 = 0.11 (fails).
    await followSignal(env, await settingsWith({ follow_new: true, min_reward_risk: 0.3 }), sig, makePriceContext(env));
    const st = statusOf(id);
    expect(st.follow_status).toBe('skipped_invalid');
    expect(st.follow_note).toContain('Owner rule: reward:risk 0.11 at the new price 108 is below the minimum 0.3');
    expect(positionCount()).toBe(0);
  });

  it('manual Approve skips the desk rules (owner override)', async () => {
    const { sig, id } = seed();
    stub((url) => krakenPublic(url, 105));
    await followSignal(env, await settingsWith({ follow_new: false, min_reward_risk: 5, max_open_positions: 1 }), sig, makePriceContext(env), true);
    expect(statusOf(id).follow_status).toBe('followed');
    expect(positionCount()).toBe(1);
  });
});

describe('custom AI model in the trade call', () => {
  it('uses a local OpenAI-compatible model first for lock in + re-check with no API key', async () => {
    const { sig, id } = seed();
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    const calls = stub((url, body) => {
      if (url.hostname === 'localhost' && url.port === '11434') {
        if (url.pathname === '/v1/chat/completions') {
          if (isRecheck(body)) return callReply('execute', 77);
          if (isLockPrompt(body)) return callReply('execute', 81);
        }
        return undefined;
      }
      return krakenPublic(url, 105);
    });
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    const local = calls.filter((c) => c.url === 'http://localhost:11434/v1/chat/completions');
    expect(local).toHaveLength(2);
    expect(local.every((c) => c.auth === undefined)).toBe(true);
    expect(calls.some((c) => isKilo(new URL(c.url)))).toBe(false);
    expect(statusOf(id).follow_status).toBe('followed');
    const pos = raw.prepare(`SELECT ai_provider, ai_model FROM positions WHERE signal_id = ?`).get(id) as { ai_provider: string; ai_model: string };
    expect(pos).toEqual({ ai_provider: 'openai-compatible', ai_model: 'llama3.1' });
  });

  it('falls back to the next model when the local model answers with prose instead of a JSON call', async () => {
    const { sig, id } = seed();
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    const calls = stub((url, body) => {
      if (url.hostname === 'localhost') {
        return jsonRes({ choices: [{ message: { content: 'This setup looks good, I would execute it now.' } }] });
      }
      if (isKilo(url)) return isRecheck(body) ? callReply('execute', 78) : callReply('execute', 82);
      return krakenPublic(url, 105);
    });
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    // Each pass: local model tried first (invalid reply), then Kilo answers.
    expect(calls.filter((c) => c.url === 'http://localhost:11434/v1/chat/completions')).toHaveLength(2);
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(2);
    expect(statusOf(id).follow_status).toBe('followed');
    expect(positionCount()).toBe(1);
    const pos = raw.prepare(`SELECT ai_provider, ai_model FROM positions WHERE signal_id = ?`).get(id) as { ai_provider: string; ai_model: string };
    expect(pos.ai_provider).toBe('kilo');
  });
});
