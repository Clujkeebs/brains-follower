/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal, setMeta } from '../src/worker/db';
import { checkPositions, followSignal } from '../src/worker/core';
import { buildFillPrompt, buildFillRecheckPrompt, parseFillDecision, LIVE_FILL_ACTIONS, PENDING_FILL_ACTIONS } from '../src/worker/ai';
import { makePriceContext } from '../src/worker/prices';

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

function nowIso(): string {
  return new Date().toISOString();
}

function seedPost(id: number, text: string): void {
  const at = nowIso();
  raw
    .prepare(
      `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'brainssignals', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`,
    )
    .run(`brainssignals:${id}`, id, text, at, `https://t.me/brainssignals/${id}`, at, at);
}

function seedSignal(over: { message_id: number; entry_type?: string; entry?: number | null; stop_loss?: number; take_profits?: string }): number {
  const s = { entry_type: 'limit', entry: 100, stop_loss: 90, take_profits: '[110,120]', ...over };
  const at = nowIso();
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'brainssignals', ?, 'signal', 'BTC', 'long', ?, ?, ?, ?, 0.9, 0, '[]', 'new', ?)`,
    )
    .run(`brainssignals:${s.message_id}`, s.message_id, s.entry_type, s.entry, s.stop_loss, s.take_profits, at);
  return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${s.message_id}`) as { id: number }).id);
}

/** An old pending limit order (paper), as created before entries became market-only. */
function seedPending(signalId: number, messageId: number): number {
  const at = nowIso();
  const tps = JSON.stringify([
    { price: 110, allocation: 50, hitAt: null, hitPrice: null },
    { price: 120, allocation: 50, hitAt: null, hitPrice: null },
  ]);
  raw
    .prepare(
      `INSERT INTO positions (mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, planned_entry, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, created_at, updated_at)
       VALUES ('paper', ?, ?, 'brainssignals', 'BTC', 'XBTUSD', 'kraken', 'long', 'pending', 'limit', NULL, 100, 90, 90, ?, 1, 1, 0.5, 0.5, NULL, NULL, 5, 0, 0, 100, ?, ?)`,
    )
    .run(signalId, messageId, tps, at, at);
  return Number((raw.prepare(`SELECT id FROM positions WHERE signal_id = ? ORDER BY id DESC LIMIT 1`).get(signalId) as { id: number }).id);
}

interface MockCall {
  url: string;
  body: string;
}

function stubFetch(handler: (url: URL, body: string) => Response | undefined): MockCall[] {
  const calls: MockCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input);
      const url = new URL(rawUrl);
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url: url.toString(), body });
      const res = handler(url, body);
      if (!res) throw new Error(`Unexpected fetch in test: ${url}`);
      return res;
    }),
  );
  return calls;
}

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PAIR_XBTUSD = {
  XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 },
};

/** 30 hourly candles that end at the fixed price (for the AI market facts). */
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

/** Mock Kraken public market data with a fixed last price. */
function krakenPublic(url: URL, price: number): Response | undefined {
  if (url.hostname !== 'api.kraken.com') return undefined;
  if (url.pathname === '/0/public/AssetPairs') {
    const pair = (url.searchParams.get('pair') || '').toUpperCase();
    if (pair === 'XBTUSD' || pair === 'BTCUSD') return jsonRes({ error: [], result: PAIR_XBTUSD });
    return jsonRes({ error: ['EQuery:Unknown asset pair'], result: {} });
  }
  if (url.pathname === '/0/public/Ticker') return jsonRes({ error: [], result: { XBTUSD: { c: [String(price), '1'] } } });
  if (url.pathname === '/0/public/OHLC') {
    const interval = url.searchParams.get('interval');
    const now = Math.floor(Date.now() / 1000);
    const rows =
      interval === '60'
        ? hourlyRows(price)
        : [1, 2, 3].map((i) => [now - (4 - i) * 60, price, price * 1.001, price * 0.999, price, price, 1, 1]);
    return jsonRes({ error: [], result: { XBTUSD: rows, last: 0 } });
  }
  return undefined;
}

const isKilo = (url: URL) => url.hostname === 'ai-gateway.kilo.ai';
const isPoll = (url: URL) => url.hostname === 'text.pollinations.ai';
const kiloReply = (action: string, confidence = 80, reason = 'test reason') =>
  jsonRes({ choices: [{ message: { content: JSON.stringify({ action, confidence, reason }) } }] });
/** Trade-call reply (lock in / re-check pass of the AI executor). */
const kiloCallReply = (call: 'execute' | 'skip', confidence = 80, reason = 'test call') =>
  jsonRes({ choices: [{ message: { content: JSON.stringify({ call, confidence, reason }) } }] });
const isExecLock = (body: string) => body.includes('You are the trader of an automated crypto signal desk');
const isRecheckPrompt = (body: string) => body.includes('RE-CHECK PASS');
const isFillPrompt = (body: string) => body.includes('You are the fill rescue');

describe('market-only entries', () => {
  it('fills a limit signal at the first Kraken price as a market position (no pending order)', async () => {
    const sigId = seedSignal({ message_id: 11, entry_type: 'limit', entry: 100 });
    seedPost(11, '#BTC long\nEntry 100\nSL 90\nTP 110, 120');
    const calls = stubFetch((url) => {
      if (isKilo(url)) return kiloCallReply('execute', 82, 'Setup holds at 105.');
      return krakenPublic(url, 105);
    });
    const settings = await loadSettings(env);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;

    await followSignal(env, settings, mapSignal(row), makePriceContext(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.planned_entry).toBeNull();
    expect(Number(pos.notional)).toBeCloseTo(50 / 1.0026, 4);
    expect(Number(pos.qty)).toBeCloseTo(50 / 1.0026 / 105, 8);
    expect((JSON.parse(String(pos.take_profits)) as Array<{ price: number }>).map((t) => t.price)).toEqual([110, 120]);
    expect(String(pos.note)).toContain('Signal gave a limit entry; filled as a market order');
    expect(String(pos.note)).toContain('AI call: execute (re-check 82%)');
    expect(pos.ai_provider).toBe('kilo');
    expect(String(pos.ai_model).length).toBeGreaterThan(0);
    const sig = raw.prepare(`SELECT follow_status, ai_call FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; ai_call: string };
    expect(sig.follow_status).toBe('followed');
    const call = JSON.parse(sig.ai_call) as {
      final: string;
      reversed: boolean;
      error: string | null;
      lock: { call: string; confidence: number; provider: string; model: string; reason: string };
      recheck: { call: string; confidence: number; provider: string; reason: string };
      price: number;
      recheck_price: number;
      mode: string;
    };
    expect(call.final).toBe('execute');
    expect(call.reversed).toBe(false);
    expect(call.error).toBeNull();
    expect(call.lock).toMatchObject({ call: 'execute', confidence: 0.82, provider: 'kilo', reason: 'Setup holds at 105.' });
    expect(call.recheck).toMatchObject({ call: 'execute', confidence: 0.82, provider: 'kilo' });
    expect(call.price).toBe(105);
    expect(call.recheck_price).toBe(105);
    expect(call.mode).toBe('paper');
    const ev = raw.prepare(`SELECT type, message FROM events WHERE position_id = ?`).get(Number(pos.id)) as { type: string; message: string };
    expect(ev.type).toBe('opened');
    expect(ev.message).toContain('at market 105');
    expect(ev.message).toContain('Trader AI: EXECUTE, re-check confirmed (82%).');
    const pending = raw.prepare(`SELECT COUNT(*) AS n FROM positions WHERE status = 'pending'`).get() as { n: number };
    expect(pending.n).toBe(0);
    // Two AI calls: pass 1 locks the call, pass 2 re-checks it with fresh market facts.
    const kiloCalls = calls.filter((c) => isKilo(new URL(c.url)));
    expect(kiloCalls).toHaveLength(2);
    expect(isExecLock(kiloCalls[0].body)).toBe(true);
    expect(kiloCalls[0].body).toContain('#BTC long');
    expect(kiloCalls[0].body).toContain('Kraken market facts at price 105');
    expect(kiloCalls[0].body).toContain('Stop loss (fixed): 90');
    expect(isRecheckPrompt(kiloCalls[1].body)).toBe(true);
    expect(kiloCalls[1].body).toContain('You already locked this call: EXECUTE (confidence 82%).');
    expect(kiloCalls[1].body).toContain('Your reason was: Setup holds at 105.');
    expect(calls.some((c) => c.url.includes('/0/private/'))).toBe(false);
  });
});

describe('AI fill rescue for old pending orders', () => {
  it('fills the pending order at market now when the AI picks market', async () => {
    const sigId = seedSignal({ message_id: 21 });
    seedPost(21, '#BTC long\nEntry 100\nSL 90\nTP 110, 120');
    const posId = seedPending(sigId, 21);
    const calls = stubFetch((url) => {
      if (isKilo(url)) return kiloReply('market', 86, 'Price 105 is above the stop and both targets are open.');
      return krakenPublic(url, 105);
    });

    const checked = await checkPositions(env, await loadSettings(env));
    expect(checked).toBe(1);

    const pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.planned_entry).toBeNull();
    expect(Number(pos.notional)).toBeCloseTo(50 / 1.0026, 4);
    expect(Number(pos.qty)).toBeCloseTo(50 / 1.0026 / 105, 8);
    expect(Number(pos.fees)).toBeGreaterThan(0);
    expect(Number(pos.realized_pnl)).toBeLessThan(0);
    expect((JSON.parse(String(pos.take_profits)) as Array<{ price: number; allocation: number }>).map((t) => t.price)).toEqual([110, 120]);
    expect(pos.close_reason).toBeNull();

    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(posId) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['ai_fill_rescue', 'filled']);
    expect(evs[0].message).toContain('MARKET (86% · kilo');
    expect(evs[1].message).toContain('filled at 105 via AI fill rescue');

    const sig = raw.prepare(`SELECT follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_note: string };
    expect(sig.follow_note).toContain('filled at market 105');

    const kiloCalls = calls.filter((c) => c.url.includes('ai-gateway.kilo.ai'));
    expect(kiloCalls).toHaveLength(2);
    expect(kiloCalls[0].body).toContain('OLD PENDING ORDER NOT FILLED');
    expect(kiloCalls[0].body).toContain('#BTC long');
    expect(kiloCalls[0].body).toContain('The action must be one of: market, wait, cancel.');
    expect(kiloCalls[1].body).toContain('RE-CHECK PASS');
    expect(kiloCalls[1].body).toContain('Locked action: MARKET (confidence 86%)');
  });

  it('does not offer a market fill when price is at or below the stop, and cancels when the AI says cancel', async () => {
    const sigId = seedSignal({ message_id: 31 });
    seedPost(31, '#BTC long\nEntry 100\nSL 90\nTP 110, 120');
    const posId = seedPending(sigId, 31);
    const calls = stubFetch((url) => {
      if (isKilo(url)) return kiloReply('cancel', 91, 'Price is below the stop loss; the setup is invalid.');
      return krakenPublic(url, 85);
    });

    await checkPositions(env, await loadSettings(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('cancelled');
    expect(pos.close_reason).toBe('cancelled_ai');
    expect(pos.entry_price).toBeNull();
    expect(pos.planned_entry).toBe(100);

    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(posId) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['ai_fill_rescue', 'cancelled']);
    expect(evs[0].message).toContain('CANCEL (91% · kilo');
    expect(evs[1].message).toContain('cancelled');

    const sig = raw.prepare(`SELECT follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_note: string };
    expect(sig.follow_note).toContain('was cancelled');

    const kiloCall = calls.find((c) => c.url.includes('ai-gateway.kilo.ai'));
    expect(kiloCall?.body).toContain('Market fill valid now: no');
    expect(kiloCall?.body).toContain('The action must be one of: wait, cancel.');
    expect(kiloCall?.body).not.toContain('"market": fill the old pending order');
  });

  it('keeps an old pending order and retries later when no AI model answers', async () => {
    const sigId = seedSignal({ message_id: 41 });
    const posId = seedPending(sigId, 41);
    const calls = stubFetch((url) => {
      if (isKilo(url) || isPoll(url)) return jsonRes({ error: { message: 'not available' } }, 400);
      return krakenPublic(url, 105);
    });
    const settings = await loadSettings(env);

    await checkPositions(env, settings);

    let pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('pending');
    expect(pos.entry_price).toBeNull();
    expect(Number(pos.current_price)).toBe(105);
    expect(String(pos.note)).toContain('AI fill rescue unavailable');
    expect(String(pos.note)).toContain('Order kept');
    const state = JSON.parse(String((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`fill_rescue:${posId}`) as { value: string }).value)) as { waits: number; nextAt: number; lastAction: string };
    expect(state.waits).toBe(0);
    expect(state.lastAction).toBe('unavailable');
    expect(state.nextAt).toBeGreaterThan(Date.now());
    const evCount = raw.prepare(`SELECT COUNT(*) AS n FROM events WHERE position_id = ?`).get(posId) as { n: number };
    expect(evCount.n).toBe(0);

    const aiCalls = () => calls.filter((c) => c.url.includes('ai-gateway.kilo.ai') || c.url.includes('text.pollinations.ai')).length;
    expect(aiCalls()).toBe(2);

    // A check before the retry time leaves the order alone and does not call the AI again.
    await checkPositions(env, settings);
    expect(aiCalls()).toBe(2);
    pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('pending');
    expect(pos.entry_price).toBeNull();
  });

  it('keeps the order for 15 minutes when the AI picks wait, and does not ask again before then', async () => {
    const sigId = seedSignal({ message_id: 71 });
    const posId = seedPending(sigId, 71);
    const calls = stubFetch((url) => {
      if (isKilo(url)) return kiloReply('wait', 78, 'Price may come back toward the old limit.');
      return krakenPublic(url, 105);
    });
    const settings = await loadSettings(env);
    const before = Date.now();

    await checkPositions(env, settings);

    let pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('pending');
    expect(pos.entry_price).toBeNull();
    expect(String(pos.note)).toContain('WAIT (78% · kilo');
    expect(String(pos.note)).toContain('Order kept');
    const state = JSON.parse(String((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`fill_rescue:${posId}`) as { value: string }).value)) as { waits: number; nextAt: number };
    expect(state.waits).toBe(1);
    expect(state.nextAt).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(posId) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['ai_fill_rescue']);
    expect(evs[0].message).toContain('WAIT (78% · kilo');
    const sig = raw.prepare(`SELECT follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_note: string };
    expect(sig.follow_note).toContain('Order kept');

    const aiCalls = () => calls.filter((c) => c.url.includes('ai-gateway.kilo.ai')).length;
    // Two calls: pass 1 locks WAIT, pass 2 re-checks it.
    expect(aiCalls()).toBe(2);
    // A check before the retry time leaves the order alone and does not call the AI again.
    await checkPositions(env, settings);
    expect(aiCalls()).toBe(2);
    pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('pending');
  });

  it('fills at market when all waits are used and the AI is unavailable, if the order is fillable', async () => {
    const sigId = seedSignal({ message_id: 81 });
    const posId = seedPending(sigId, 81);
    await setMeta(env, `fill_rescue:${posId}`, JSON.stringify({ waits: 3, nextAt: 1, lastAction: 'wait', lastAt: 0 }));
    const calls = stubFetch((url) => {
      if (isKilo(url) || isPoll(url)) return jsonRes({ error: { message: 'not available' } }, 400);
      return krakenPublic(url, 105);
    });

    await checkPositions(env, await loadSettings(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.planned_entry).toBeNull();
    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(posId) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['ai_fill_rescue', 'filled']);
    expect(evs[0].message).toContain('wait limit reached, market fill applied');
    expect(evs[0].message).toContain('Old pending order filled at market 105');
    const kiloCall = calls.find((c) => c.url.includes('ai-gateway.kilo.ai'));
    expect(kiloCall?.body).toContain('The action must be one of: market, cancel.');
    expect(kiloCall?.body).not.toContain('"wait": leave the order pending');
    const state = JSON.parse(String((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`fill_rescue:${posId}`) as { value: string }).value)) as { lastAction: string };
    expect(state.lastAction).toBe('market');
  });

  it('re-checks a locked action: a locked market fill becomes wait when the re-check changes its mind', async () => {
    const sigId = seedSignal({ message_id: 23 });
    seedPost(23, '#BTC long\nEntry 100\nSL 90\nTP 110, 120');
    const posId = seedPending(sigId, 23);
    const calls = stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheckPrompt(body)
          ? kiloReply('wait', 70, 'Momentum is weak; check again later.')
          : kiloReply('market', 88, 'Setup is valid at 105.');
      }
      return krakenPublic(url, 105);
    });

    await checkPositions(env, await loadSettings(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(posId) as Record<string, unknown>;
    expect(pos.status).toBe('pending');
    expect(pos.entry_price).toBeNull();
    expect(String(pos.note)).toContain('WAIT (70% · kilo');
    const state = JSON.parse(String((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`fill_rescue:${posId}`) as { value: string }).value)) as { waits: number; lastAction: string };
    expect(state.waits).toBe(1);
    expect(state.lastAction).toBe('wait');
    const kiloCalls = calls.filter((c) => c.url.includes('ai-gateway.kilo.ai'));
    expect(kiloCalls).toHaveLength(2);
    expect(kiloCalls[1].body).toContain('RE-CHECK PASS');
    expect(kiloCalls[1].body).toContain('Locked action: MARKET (confidence 88%) — Setup is valid at 105.');
    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(posId) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['ai_fill_rescue']);
    expect(evs[0].message).toContain('WAIT (70% · kilo');
  });
});

describe('AI fill rescue for failed live market buys', () => {
  function liveEnv(): Env {
    return { ...(env as unknown as Record<string, unknown>), KRAKEN_API_KEY: 'test-key', KRAKEN_API_SECRET: 'dGVzdC1zZWNyZXQtMTIz' } as unknown as Env;
  }

  it('retries the market buy once when the AI says retry, and opens the position when it fills', async () => {
    const lenv = liveEnv();
    await setMeta(lenv, 'settings', JSON.stringify({ mode: 'live', live_confirmed_trade_only: true, live_enabled_at: nowIso() }));
    const sigId = seedSignal({ message_id: 51, entry_type: 'limit', entry: 100 });
    seedPost(51, '#BTC long\nEntry 100\nSL 90\nTP 110, 120');
    let addCalls = 0;
    const calls = stubFetch((url, body) => {
      if (url.hostname === 'api.kraken.com') {
        if (url.pathname === '/0/private/BalanceEx') return jsonRes({ error: [], result: { ZUSD: { balance: '100', hold_trade: '0' } } });
        if (url.pathname === '/0/private/AddOrder') {
          addCalls++;
          return addCalls === 1
            ? jsonRes({ error: ['EOrder:Insufficient funds'], result: {} })
            : jsonRes({ error: [], result: { txid: ['O-RETRY'], descr: { order: 'buy 99.74 XBTUSD @ market' } } });
        }
        return krakenPublic(url, 105);
      }
      if (isKilo(url)) {
        return isFillPrompt(body)
          ? kiloReply('retry', 80, 'The balance may have changed; try the market buy again.')
          : kiloCallReply('execute', 84, 'Setup holds at 105.');
      }
      return undefined;
    });
    const settings = await loadSettings(lenv);
    expect(settings.mode).toBe('live');
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;

    await followSignal(lenv, settings, mapSignal(row), makePriceContext(lenv));

    expect(addCalls).toBe(2);
    const adds = calls.filter((c) => c.url.includes('/0/private/AddOrder'));
    for (const c of adds) {
      const params = new URLSearchParams(c.body);
      expect(params.get('ordertype')).toBe('market');
      expect(params.get('type')).toBe('buy');
      expect(params.get('pair')).toBe('XBTUSD');
      expect(params.get('oflags')).toBe('viqc');
    }
    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.planned_entry).toBeNull();
    expect(pos.exchange_order_id).toBe('O-RETRY');
    expect(String(pos.note)).toContain('AI fill rescue: retried the market buy');

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('followed');
    expect(sig.follow_note).toContain('AI chose retry');
    expect(sig.follow_note).toContain('market buy went through');

    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(Number(pos.id)) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['opened', 'live_order', 'ai_fill_rescue']);
    expect(evs[0].message).toContain('on the AI fill rescue retry');
    expect(evs[2].message).toContain('Kraken market buy went through at 105 on the retry');

    const logs = raw.prepare(`SELECT action, ok FROM live_log ORDER BY id`).all() as Array<{ action: string; ok: number }>;
    expect(logs).toEqual([
      { action: 'buy BTC', ok: 1 },
      { action: 'rescue BTC', ok: 1 },
    ]);

    const kiloCalls = calls.filter((c) => c.url.includes('ai-gateway.kilo.ai'));
    expect(kiloCalls).toHaveLength(4); // trade call lock + re-check, then fill rescue lock + re-check
    expect(isExecLock(kiloCalls[0].body)).toBe(true);
    expect(isRecheckPrompt(kiloCalls[1].body)).toBe(true);
    const fillCalls = kiloCalls.filter((c) => c.body.includes('LIVE MARKET BUY FAILED'));
    expect(fillCalls).toHaveLength(2);
    expect(fillCalls[0].body).toContain('EOrder:Insufficient funds');
    expect(fillCalls[0].body).toContain('The action must be one of: retry, cancel.');
    expect(fillCalls[1].body).toContain('RE-CHECK PASS');
    expect(fillCalls[1].body).toContain('Locked action: RETRY (confidence 80%)');
  });

  it('rejects a failed live market buy when the AI is unavailable, without sending a second buy', async () => {
    const lenv = liveEnv();
    await setMeta(lenv, 'settings', JSON.stringify({ mode: 'live', live_confirmed_trade_only: true, live_enabled_at: nowIso() }));
    const sigId = seedSignal({ message_id: 61, entry_type: 'market', entry: null });
    let addCalls = 0;
    const calls = stubFetch((url, body) => {
      if (url.hostname === 'api.kraken.com') {
        if (url.pathname === '/0/private/BalanceEx') return jsonRes({ error: [], result: { ZUSD: { balance: '100', hold_trade: '0' } } });
        if (url.pathname === '/0/private/AddOrder') {
          addCalls++;
          return jsonRes({ error: ['EOrder:Insufficient funds'], result: {} });
        }
        return krakenPublic(url, 105);
      }
      if (isKilo(url) || isPoll(url)) {
        // The trade call works, then the AI goes down before the fill rescue runs.
        if (isFillPrompt(body)) return jsonRes({ error: { message: 'not available' } }, 400);
        return isKilo(url) ? kiloCallReply('execute', 80, 'Setup holds at 105.') : undefined;
      }
      return undefined;
    });
    const settings = await loadSettings(lenv);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;

    await followSignal(lenv, settings, mapSignal(row), makePriceContext(lenv));

    expect(addCalls).toBe(1);
    expect(calls.filter((c) => c.url.includes('/0/private/AddOrder'))).toHaveLength(1);
    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('rejected');
    expect(pos.close_reason).toBe('live_rejected');
    expect(String(pos.note)).toContain('Kraken buy failed');
    expect(String(pos.note)).toContain('AI unavailable');

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('live_failed');
    expect(sig.follow_note).toContain('Kraken buy failed');
    expect(sig.follow_note).toContain('AI unavailable');

    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(Number(pos.id)) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['opened', 'ai_fill_rescue', 'live_error']);
    expect(evs[1].message).toContain('AI unavailable');
    const logs = raw.prepare(`SELECT action, ok FROM live_log ORDER BY id`).all() as Array<{ action: string; ok: number }>;
    expect(logs).toEqual([{ action: 'entry BTC', ok: 0 }]);
  });

  it('does not retry a live market buy when the Kraken answer is unclear (order state unknown)', async () => {
    const lenv = liveEnv();
    await setMeta(lenv, 'settings', JSON.stringify({ mode: 'live', live_confirmed_trade_only: true, live_enabled_at: nowIso() }));
    const sigId = seedSignal({ message_id: 91, entry_type: 'market', entry: null });
    let addCalls = 0;
    const calls = stubFetch((url, body) => {
      if (url.hostname === 'api.kraken.com') {
        if (url.pathname === '/0/private/BalanceEx') return jsonRes({ error: [], result: { ZUSD: { balance: '100', hold_trade: '0' } } });
        if (url.pathname === '/0/private/AddOrder') {
          addCalls++;
          return new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
        }
        return krakenPublic(url, 105);
      }
      if (isKilo(url)) return isFillPrompt(body) ? kiloReply('retry', 90, 'Try again.') : kiloCallReply('execute', 80, 'Setup holds at 105.');
      return undefined;
    });
    const settings = await loadSettings(lenv);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;

    await followSignal(lenv, settings, mapSignal(row), makePriceContext(lenv));

    expect(addCalls).toBe(1);
    expect(calls.some((c) => isKilo(new URL(c.url)) && isFillPrompt(c.body))).toBe(false);
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(2);
    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('rejected');
    expect(pos.close_reason).toBe('live_rejected');
    expect(String(pos.note)).toContain('state is unknown');
    expect(String(pos.note)).toContain('no second order was sent');
    const sig = raw.prepare(`SELECT follow_status FROM signals WHERE id = ?`).get(sigId) as { follow_status: string };
    expect(sig.follow_status).toBe('live_failed');
    const evs = raw.prepare(`SELECT type, message FROM events WHERE position_id = ? ORDER BY id`).all(Number(pos.id)) as Array<{ type: string; message: string }>;
    expect(evs.map((e) => e.type)).toEqual(['opened', 'ai_fill_rescue', 'live_error']);
    expect(evs[1].message).toContain('AI fill rescue skipped');
    const logs = raw.prepare(`SELECT action, ok FROM live_log ORDER BY id`).all() as Array<{ action: string; ok: number }>;
    expect(logs).toEqual([{ action: 'entry BTC', ok: 0 }]);
  });
});

describe('fill rescue prompt and reply parsing', () => {
  it('parses only JSON with an allowed action and clamps confidence', () => {
    const ok = parseFillDecision('```json\n{"action":"RETRY","confidence":85,"reason":"try again"}\n```', LIVE_FILL_ACTIONS);
    expect(ok).toMatchObject({ action: 'retry', confidence: 0.85, reason: 'try again' });
    expect(parseFillDecision('{"action":"market","confidence":90,"reason":"x"}', LIVE_FILL_ACTIONS)).toBeNull();
    expect(parseFillDecision('{"action":"cancel","confidence":0.4,"reason":"bad setup"}', PENDING_FILL_ACTIONS)).toMatchObject({ action: 'cancel', confidence: 0.4 });
    expect(parseFillDecision('I think you should retry', LIVE_FILL_ACTIONS)).toBeNull();
    expect(parseFillDecision('{"action":"retry","confidence":80}', LIVE_FILL_ACTIONS)).toMatchObject({ action: 'retry', reason: 'No reason given' });
  });

  it('lists only the allowed actions and includes the order facts', () => {
    const base = {
      trigger: 'pending_unfilled' as const,
      mode: 'paper' as const,
      pair: 'BTC',
      symbol: 'XBTUSD',
      postText: '#BTC long Entry 100 SL 90 TP 110, 120',
      entryType: 'limit',
      limitPrice: 100,
      stopLoss: 90,
      takeProfits: [110, 120],
      marketPrice: 105,
      freeCash: 50,
      problem: 'Limit 100 is not filled.',
      ageMinutes: 12,
      waits: 1,
      canMarket: true,
    };
    const pending = buildFillPrompt(base, PENDING_FILL_ACTIONS);
    expect(pending).toContain('OLD PENDING ORDER NOT FILLED');
    expect(pending).toContain('"market": fill the old pending order');
    expect(pending).toContain('The action must be one of: market, wait, cancel.');
    expect(pending).toContain('Stop loss: 90');
    expect(pending).toContain('Take profits: 110, 120');
    expect(pending).toContain('Current Kraken market price: 105');

    const live = buildFillPrompt({ ...base, trigger: 'live_buy_failed', mode: 'live', limitPrice: null, problem: 'Kraken rejected the market buy: EOrder:Insufficient funds' }, LIVE_FILL_ACTIONS);
    expect(live).toContain('LIVE MARKET BUY FAILED');
    expect(live).toContain('"retry": send the Kraken market order again now');
    expect(live).toContain('Kraken clearly rejected the first order, so no order exists');
    expect(live).toContain('The action must be one of: retry, cancel.');
    expect(live).not.toContain('"market": fill the old pending order');
    expect(live).not.toContain('"wait": leave the order pending');
    expect(live).toContain('Direction: LONG · Leverage: 1x');
    expect(live).toContain('Never suggest changing them');

    const locked = { action: 'market' as const, confidence: 0.88, reason: 'Price is above the stop.', raw: '' };
    const recheck = buildFillRecheckPrompt(base, PENDING_FILL_ACTIONS, locked);
    expect(recheck).toContain('OLD PENDING ORDER NOT FILLED');
    expect(recheck).toContain('RE-CHECK PASS');
    expect(recheck).toContain('Locked action: MARKET (confidence 88%) — Price is above the stop.');
    expect(recheck).toContain('The action must be one of: market, wait, cancel.');
    expect(recheck).toContain('Current Kraken market price: 105');
    expect(recheck.indexOf('RE-CHECK PASS')).toBeGreaterThan(recheck.indexOf('The action must be one of: market, wait, cancel.'));
  });
});
