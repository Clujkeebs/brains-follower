/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal } from '../src/worker/db';
import { approveSignal, followSignal } from '../src/worker/core';
import { buildExecPrompt, buildRecheckPrompt, parseTradeCall, type ExecBrief } from '../src/worker/ai';
import { makePriceContext, summarizeMarket } from '../src/worker/prices';
import type { AiCall } from '../src/lib/types';
import type { Candle } from '../src/lib/engine';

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

function seedPost(id: number, text: string): void {
  const at = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'brainssignals', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`,
    )
    .run(`brainssignals:${id}`, id, text, at, `https://t.me/brainssignals/${id}`, at, at);
}

function seedSignal(over: { message_id: number; entry_type?: string; entry?: number | null; stop_loss?: number; take_profits?: string }): number {
  const s = { entry_type: 'limit', entry: 100, stop_loss: 90, take_profits: '[110,120]', ...over };
  const at = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'brainssignals', ?, 'signal', 'BTC', 'long', ?, ?, ?, ?, 0.9, 0, '[]', 'new', ?)`,
    )
    .run(`brainssignals:${s.message_id}`, s.message_id, s.entry_type, s.entry, s.stop_loss, s.take_profits, at);
  return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${s.message_id}`) as { id: number }).id);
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

/** 30 hourly candles that end at the fixed price. */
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
  if (url.pathname === '/0/public/AssetPairs') {
    const pair = (url.searchParams.get('pair') || '').toUpperCase();
    if (pair === 'XBTUSD' || pair === 'BTCUSD') return jsonRes({ error: [], result: PAIR_XBTUSD });
    return jsonRes({ error: ['EQuery:Unknown asset pair'], result: {} });
  }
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

const isKilo = (url: URL) => url.hostname === 'ai-gateway.kilo.ai';
const isPoll = (url: URL) => url.hostname === 'text.pollinations.ai';
const isLockPrompt = (body: string) => body.includes('You are the trader of an automated crypto signal desk');
const isRecheck = (body: string) => body.includes('RE-CHECK PASS');
const callReply = (call: 'execute' | 'skip', confidence = 80, reason = 'test call') =>
  jsonRes({ choices: [{ message: { content: JSON.stringify({ call, confidence, reason }) } }] });
const downRes = () => jsonRes({ error: { message: 'not available' } }, 400);
const P = '#BTC long\nEntry 100\nSL 90\nTP 110, 120';

describe('trade call prompt and reply parsing', () => {
  const brief: ExecBrief = {
    postText: P,
    pair: 'BTC',
    symbol: 'XBTUSD',
    mode: 'paper',
    signalEntryType: 'limit',
    signalEntry: 100,
    stopLoss: 90,
    takeProfits: [110, 120],
    droppedTakeProfits: 1,
    stopPct: 14.286,
    firstTargetPct: 4.762,
    rewardRisk: 0.33,
    positionSizePct: 100,
    feePct: 0.26,
    freeCash: 50,
    orderNotional: 49.87,
    orderQty: 0.4749,
    openPositions: [{ pair: 'ETH', pnlPct: 1.5 }],
    review: { verdict: 'take', confidence: 0.8, summary: 'Clean setup.', reasons: ['Good R:R', 'Volume rising'], imageRead: 'Chart shows support at 90.' },
    market: { price: 105, change1hPct: 0.4, change24hPct: 5.26, high24h: 106, low24h: 99, rangePosPct: 85.7, candles: 30 },
  };

  it('builds the lock-in prompt with the hard rules, the code facts, market facts, the research review and the post', () => {
    const p = buildExecPrompt(brief);
    expect(p).toContain('You are the trader of an automated crypto signal desk');
    expect(p).toContain('Your one decision: execute this trade now at market, or skip it.');
    expect(p).toContain('LONG and SHORT trades are both supported.');
    expect(p).toContain('most leverage Kraken allows for this pair');
    expect(p).toContain('Every entry of a followed signal is a market order at the current Kraken price.');
    expect(p).toContain('The stop loss and the take profits below are fixed.');
    expect(p).toContain('do not redo the arithmetic');
    expect(p).toContain('Pair: BTC (XBTUSD) · Direction: LONG (buy, profit when price rises) · Mode: PAPER (simulated with paper cash)');
    expect(p).toContain('filled at MARKET at the current price 105');
    expect(p).toContain('Stop loss (fixed): 90 · Stop distance from entry: 14.29%');
    expect(p).toContain('Take profits (fixed, nearest first): 110, 120 (1 target(s) on the wrong side of the market price were dropped)');
    expect(p).toContain('First target distance from entry: 4.76% · Reward:risk to first target: 0.33');
    expect(p).toContain('market buy to open a long with 49.87 USD notional (100% of 50 free cash, fee 0.26% per side) at 1x leverage');
    expect(p).toContain('in paper mode: trades are simulated at Kraken prices and no order is sent to an exchange');
    expect(p).toContain('paper mode: 49.87 paper cash tied, fill at the Kraken price, nothing is sent to an exchange');
    expect(p).not.toContain('sent to Kraken');
    expect(p).toContain('Open positions now: ETH (+1.5%)');
    expect(p).toContain('Kraken market facts at price 105: 1h change +0.4% · 24h change +5.26% · 24h high 106 · 24h low 99 · price sits at 85.7% of the 24h range (30 hourly candles read)');
    expect(p).toContain('Earlier research review (a separate opinion, not the call): TAKE 80% — Clean setup. (reasons: Good R:R; Volume rising) (image: Chart shows support at 90.)');
    expect(p).toContain('#BTC long Entry 100 SL 90 TP 110, 120');
    expect(p).toContain('{"call":"execute" or "skip","confidence":integer 0-100,"reason"');
  });

  it('builds the re-check prompt with the locked call, the reason and the fresh facts', () => {
    const locked = { call: 'execute' as const, confidence: 0.72, reason: 'Setup holds at 105.', raw: '' };
    const p = buildRecheckPrompt(brief, locked);
    expect(p).toContain('RE-CHECK PASS. You are re-checking your own trade call before the desk executes it.');
    expect(p).toContain('You already locked this call: EXECUTE (confidence 72%).');
    expect(p).toContain('Your reason was: Setup holds at 105.');
    expect(p).toContain('Try to prove yourself wrong');
    expect(p).toContain('Kraken market facts at price 105: 1h change +0.4%');
    expect(p).toContain('Stop loss (fixed): 90');
    expect(p).toContain('#BTC long Entry 100 SL 90 TP 110, 120');
    expect(p).toContain('{"call":"execute" or "skip","confidence":integer 0-100,"reason"');

    const skipLock = buildRecheckPrompt({ ...brief, market: null, openPositions: [], review: null }, { call: 'skip', confidence: 0.5, reason: 'Weak setup.', raw: '' });
    expect(skipLock).toContain('You already locked this call: SKIP (confidence 50%).');
    expect(skipLock).toContain('Kraken market facts: unavailable');
    expect(skipLock).toContain('Open positions now: none');
    expect(skipLock).toContain('Earlier research review: none');
  });

  it('parses only a JSON execute or skip call and clamps confidence', () => {
    expect(parseTradeCall('{"call":"execute","confidence":72,"reason":"Setup holds."}')).toMatchObject({ call: 'execute', confidence: 0.72, reason: 'Setup holds.' });
    expect(parseTradeCall('```json\n{"call":"SKIP","confidence":40,"reason":"Late entry."}\n```')).toMatchObject({ call: 'skip', confidence: 0.4, reason: 'Late entry.' });
    expect(parseTradeCall('{"action":"buy","confidence":0.35,"reason":"x"}')).toMatchObject({ call: 'execute', confidence: 0.35 });
    expect(parseTradeCall('{"verdict":"hold","confidence":150,"reason":"x"}')).toMatchObject({ call: 'skip', confidence: 1 });
    expect(parseTradeCall('{"call":"skip","confidence":-5}')).toMatchObject({ call: 'skip', confidence: 0, reason: 'No trade.' });
    expect(parseTradeCall('{"call":"execute"}')).toMatchObject({ call: 'execute', confidence: 0, reason: 'Execute at market.' });
    expect(parseTradeCall('I would execute this trade.')).toBeNull();
    expect(parseTradeCall('{"call":"maybe","confidence":80,"reason":"x"}')).toBeNull();
    expect(parseTradeCall('{"call":"execute","confidence":80')).toBeNull();
    expect(parseTradeCall('[]')).toBeNull();
    expect(parseTradeCall('')).toBeNull();
  });
});

describe('summarizeMarket', () => {
  const mk = (time: number, close: number, high = close, low = close, open = close): Candle => ({ time, open, high, low, close });

  it('computes 1h and 24h change, the 24h range and the position in it from hourly candles', () => {
    const rows: Candle[] = [];
    for (let i = 0; i < 25; i++) rows.push(mk(i * 3_600_000, 100 + i, 100 + i + 1, 100 + i - 2, 100 + i));
    const s = summarizeMarket(rows, 125);
    expect(s).toEqual({
      price: 125,
      change1hPct: 1.63,
      change24hPct: 25,
      high24h: 125,
      low24h: 99,
      rangePosPct: 100,
      candles: 25,
    });
    // Unsorted input gives the same answer.
    expect(summarizeMarket([...rows].reverse(), 125)).toEqual(s);
  });

  it('reports unknown fields when there are too few candles or no price', () => {
    const few = [mk(1, 100, 101, 98, 99), mk(2, 102, 103, 101, 100), mk(3, 104, 105, 102, 103)];
    expect(summarizeMarket(few, 105)).toEqual({
      price: 105,
      change1hPct: 2.94,
      change24hPct: null,
      high24h: 105,
      low24h: 98,
      rangePosPct: 100,
      candles: 3,
    });
    expect(summarizeMarket([mk(1, 100, 101, 98, 97)], 99)).toEqual({
      price: 99,
      change1hPct: 2.06,
      change24hPct: null,
      high24h: 101,
      low24h: 98,
      rangePosPct: 33.3,
      candles: 1,
    });
    expect(summarizeMarket([], 100)).toEqual({ price: 100, change1hPct: null, change24hPct: null, high24h: null, low24h: null, rangePosPct: null, candles: 0 });
    expect(summarizeMarket(few, null)).toBeNull();
    expect(summarizeMarket(few, 0)).toBeNull();
  });
});

describe('AI trade call in followSignal (paper by default)', () => {
  function aiCallOf(sigId: number): AiCall {
    const row = raw.prepare(`SELECT ai_call FROM signals WHERE id = ?`).get(sigId) as { ai_call: string | null };
    expect(row.ai_call).toBeTruthy();
    return JSON.parse(String(row.ai_call)) as AiCall;
  }

  it('paper mode works without Kraken keys: lock EXECUTE, re-check EXECUTE -> paper position at market', async () => {
    const sigId = seedSignal({ message_id: 101, entry_type: 'limit', entry: 100 });
    seedPost(101, P);
    const calls = stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheck(body)
          ? callReply('execute', 76, 'Still valid after the fresh check.')
          : callReply('execute', 82, 'Setup holds at 105.');
      }
      return krakenPublic(url, 105);
    });
    const settings = await loadSettings(env);
    expect(settings.mode).toBe('paper');
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;

    await followSignal(env, settings, mapSignal(row), makePriceContext(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.mode).toBe('paper');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.planned_entry).toBeNull();
    expect(pos.ai_provider).toBe('kilo');
    expect(String(pos.ai_model)).toContain('nemotron');
    expect(String(pos.note)).toContain('Signal gave a limit entry; filled as a market order');
    expect(String(pos.note)).toContain('AI call: execute (re-check 76%)');

    const sig = raw.prepare(`SELECT follow_status, follow_note, ai_call FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string; ai_call: string };
    expect(sig.follow_status).toBe('followed');
    expect(sig.follow_note).toContain('Paper position #');
    const call = aiCallOf(sigId);
    expect(call.final).toBe('execute');
    expect(call.reversed).toBe(false);
    expect(call.error).toBeNull();
    expect(call.mode).toBe('paper');
    expect(call.lock).toMatchObject({ call: 'execute', confidence: 0.82, provider: 'kilo', reason: 'Setup holds at 105.' });
    expect(call.recheck).toMatchObject({ call: 'execute', confidence: 0.76, provider: 'kilo', reason: 'Still valid after the fresh check.' });
    expect(call.price).toBe(105);
    expect(call.recheck_price).toBe(105);
    expect(Date.parse(call.at)).toBeGreaterThan(0);

    const ev = raw.prepare(`SELECT type, message FROM events WHERE position_id = ?`).get(Number(pos.id)) as { type: string; message: string };
    expect(ev.type).toBe('opened');
    expect(ev.message).toContain('Entered long BTC at market 105');
    expect(ev.message).toContain('Trader AI: EXECUTE, re-check confirmed (76%).');

    // Two AI calls, no Kraken private call: paper fills at the public price.
    const kiloCalls = calls.filter((c) => isKilo(new URL(c.url)));
    expect(kiloCalls).toHaveLength(2);
    expect(isLockPrompt(kiloCalls[0].body)).toBe(true);
    expect(kiloCalls[0].body).toContain('Kraken market facts at price 105');
    expect(kiloCalls[0].body).toContain('1h change');
    expect(kiloCalls[0].body).toContain('Earlier research review: none');
    expect(isRecheck(kiloCalls[1].body)).toBe(true);
    expect(kiloCalls[1].body).toContain('You already locked this call: EXECUTE (confidence 82%).');
    expect(kiloCalls[1].body).toContain('Your reason was: Setup holds at 105.');
    expect(kiloCalls[1].body).toContain('Kraken market facts at price 105');
    expect(calls.some((c) => c.url.includes('/0/private/'))).toBe(false);
  });

  it('re-check reverses a locked EXECUTE to SKIP: no position opens and the signal shows the reversed call', async () => {
    const sigId = seedSignal({ message_id: 111 });
    seedPost(111, P);
    const calls = stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheck(body) ? callReply('skip', 65, 'Price already ran to the first target; skip.') : callReply('execute', 80, 'Setup looks strong.');
      }
      return krakenPublic(url, 105);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('ai_skipped');
    expect(sig.follow_note).toContain('AI call: lock EXECUTE (80%) → re-check SKIP (65%), reversed.');
    expect(sig.follow_note).toContain('Price already ran to the first target; skip.');
    const call = aiCallOf(sigId);
    expect(call.lock).toMatchObject({ call: 'execute', confidence: 0.8 });
    expect(call.recheck).toMatchObject({ call: 'skip', confidence: 0.65 });
    expect(call.final).toBe('skip');
    expect(call.reversed).toBe(true);
    expect(call.error).toBeNull();
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM events`).get()).toEqual({ n: 0 });
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(2);
  });

  it('re-check can upgrade a locked SKIP to EXECUTE: the position opens and the note says it was reversed', async () => {
    const sigId = seedSignal({ message_id: 121 });
    seedPost(121, P);
    stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheck(body) ? callReply('execute', 70, 'Re-checked: the setup is valid at 105.') : callReply('skip', 55, 'Not sure about this one.');
      }
      return krakenPublic(url, 105);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_price).toBe(105);
    expect(String(pos.note)).toContain('AI call: lock skip → re-check execute (reversed)');
    const call = aiCallOf(sigId);
    expect(call.final).toBe('execute');
    expect(call.reversed).toBe(true);
    expect(call.lock).toMatchObject({ call: 'skip', confidence: 0.55 });
    expect(call.recheck).toMatchObject({ call: 'execute', confidence: 0.7 });
    const ev = raw.prepare(`SELECT message FROM events WHERE position_id = ?`).get(Number(pos.id)) as { message: string };
    expect(ev.message).toContain('Trader AI: EXECUTE (re-check reversed the locked skip).');
  });

  it('takes no trade when no AI model answers the lock pass (ai_unavailable)', async () => {
    const sigId = seedSignal({ message_id: 131 });
    seedPost(131, P);
    const calls = stubFetch((url) => {
      if (isKilo(url) || isPoll(url)) return downRes();
      return krakenPublic(url, 105);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('ai_unavailable');
    expect(sig.follow_note).toContain('AI executor unavailable');
    expect(sig.follow_note).toContain('No trade was taken.');
    const call = aiCallOf(sigId);
    expect(call.lock).toBeNull();
    expect(call.recheck).toBeNull();
    expect(call.final).toBe('skip');
    expect(call.reversed).toBe(false);
    expect(String(call.error).length).toBeGreaterThan(0);
    expect(call.price).toBe(105);
    expect(call.recheck_price).toBeNull();
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    // No re-check pass is attempted when the lock pass got no answer: Kilo + Pollinations once each.
    expect(calls.filter((c) => isKilo(new URL(c.url)) || isPoll(new URL(c.url)))).toHaveLength(2);
  });

  it('takes no trade when the re-check gets no answer after a locked EXECUTE (ai_skipped)', async () => {
    const sigId = seedSignal({ message_id: 141 });
    seedPost(141, P);
    const calls = stubFetch((url, body) => {
      if (isKilo(url)) return isRecheck(body) ? downRes() : callReply('execute', 80, 'Setup holds at 105.');
      if (isPoll(url)) return downRes();
      return krakenPublic(url, 105);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('ai_skipped');
    expect(sig.follow_note).toContain('AI call locked EXECUTE (80%), but the re-check got no answer');
    expect(sig.follow_note).toContain('No trade was taken.');
    const call = aiCallOf(sigId);
    expect(call.lock).toMatchObject({ call: 'execute', confidence: 0.8 });
    expect(call.recheck).toBeNull();
    expect(call.final).toBe('skip');
    expect(call.reversed).toBe(false);
    expect(String(call.error)).toContain('AI re-check unavailable');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect(calls.filter((c) => isKilo(new URL(c.url)))).toHaveLength(2);
    expect(calls.filter((c) => isPoll(new URL(c.url)))).toHaveLength(1);
  });

  it('stays on paper with Kraken keys present until live is enabled, and sends no private Kraken call', async () => {
    const lenv = { ...(env as unknown as Record<string, unknown>), KRAKEN_API_KEY: 'test-key', KRAKEN_API_SECRET: 'dGVzdC1zZWNyZXQtMTIz' } as unknown as Env;
    const settings = await loadSettings(lenv);
    expect(settings.mode).toBe('paper');
    const sigId = seedSignal({ message_id: 151 });
    seedPost(151, P);
    const calls = stubFetch((url) => {
      if (isKilo(url)) return callReply('execute', 79, 'Setup holds at 105.');
      return krakenPublic(url, 105);
    });

    await followSignal(lenv, settings, mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(lenv));

    const pos = raw.prepare(`SELECT mode, status, entry_price FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos).toMatchObject({ mode: 'paper', status: 'open', entry_price: 105 });
    expect(calls.some((c) => c.url.includes('/0/private/'))).toBe(false);
    expect(aiCallOf(sigId).mode).toBe('paper');
  });

  it('takes no trade when the price moves past the stop during the two AI passes (fresh re-check price)', async () => {
    const sigId = seedSignal({ message_id: 171, entry_type: 'limit', entry: 100 });
    seedPost(171, P);
    let tickers = 0;
    let hourlies = 0;
    const calls = stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheck(body) ? callReply('execute', 70, 'Still valid at 85.') : callReply('execute', 82, 'Setup holds at 105.');
      }
      if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/Ticker') {
        tickers++;
        const p = tickers === 1 ? 105 : 85;
        return jsonRes({ error: [], result: { XBTUSD: { c: [String(p), '1'] } } });
      }
      if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/OHLC') {
        hourlies++;
        return krakenPublic(url, hourlies <= 1 ? 105 : 85);
      }
      return krakenPublic(url, 85);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const sig = raw.prepare(`SELECT follow_status, follow_note FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toContain('AI call EXECUTE, but the price moved to 85');
    expect(sig.follow_note).toContain('stop loss 90 is no longer below the market entry');
    expect(sig.follow_note).toContain('No trade was taken.');
    const call = aiCallOf(sigId);
    expect(call.final).toBe('execute');
    expect(call.price).toBe(105);
    expect(call.recheck_price).toBe(85);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get()).toEqual({ n: 0 });
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM events`).get()).toEqual({ n: 0 });
    // Both prompts use the price of their own pass: 105 at lock, 85 at re-check.
    const kiloCalls = calls.filter((c) => isKilo(new URL(c.url)));
    expect(kiloCalls).toHaveLength(2);
    expect(kiloCalls[0].body).toContain('at the current price 105');
    expect(kiloCalls[1].body).toContain('at the current price 85');
    expect(kiloCalls[1].body).toContain('Stop distance from entry: 5.88%');
    expect(kiloCalls[1].body).toContain('Kraken market facts at price 85');
  });

  it('opens the paper position at the fresh re-check price, re-sized at that price', async () => {
    const sigId = seedSignal({ message_id: 181, entry_type: 'limit', entry: 100, stop_loss: 90, take_profits: '[110,120]' });
    seedPost(181, P);
    let tickers = 0;
    stubFetch((url, body) => {
      if (isKilo(url)) {
        return isRecheck(body) ? callReply('execute', 74, 'Valid at 102.') : callReply('execute', 80, 'Setup holds at 105.');
      }
      if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/Ticker') {
        tickers++;
        const p = tickers === 1 ? 105 : 102;
        return jsonRes({ error: [], result: { XBTUSD: { c: [String(p), '1'] } } });
      }
      return krakenPublic(url, tickers <= 1 ? 105 : 102);
    });

    await followSignal(env, await loadSettings(env), mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>), makePriceContext(env));

    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.entry_price).toBe(102);
    expect(pos.current_price).toBe(102);
    // notional = 50 / 1.0026 = 49.87; qty = 49.87 / 102 = 0.4889 (not the old 0.4749 at 105).
    expect(Number(pos.notional)).toBeCloseTo(49.87, 2);
    expect(Number(pos.qty)).toBeCloseTo(0.4889, 4);
    expect(Number(pos.risk_amount)).toBeCloseTo(0.4889 * 12, 2);
    const call = aiCallOf(sigId);
    expect(call.price).toBe(105);
    expect(call.recheck_price).toBe(102);
    const ev = raw.prepare(`SELECT message FROM events WHERE position_id = ?`).get(Number(pos.id)) as { message: string };
    expect(ev.message).toContain('Entered long BTC at market 102');
  });

  it('manual Approve bypasses the AI call and opens the paper trade even when the AI is down', async () => {
    const sigId = seedSignal({ message_id: 161 });
    seedPost(161, P);
    const calls = stubFetch((url) => {
      if (isKilo(url) || isPoll(url)) return downRes();
      return krakenPublic(url, 105);
    });

    await approveSignal(env, sigId);

    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(sigId) as Record<string, unknown>;
    expect(pos.status).toBe('open');
    expect(pos.mode).toBe('paper');
    expect(pos.entry_type).toBe('market');
    expect(pos.entry_price).toBe(105);
    expect(pos.ai_provider).toBeNull();
    expect(String(pos.note)).not.toContain('AI call');
    const ev = raw.prepare(`SELECT message FROM events WHERE position_id = ?`).get(Number(pos.id)) as { message: string };
    expect(ev.message).toContain('Manually approved. Entered long BTC at market 105');
    expect(ev.message).not.toContain('Trader AI');
    const sig = raw.prepare(`SELECT follow_status, ai_call FROM signals WHERE id = ?`).get(sigId) as { follow_status: string; ai_call: string | null };
    expect(sig.follow_status).toBe('followed');
    expect(sig.ai_call).toBeNull();
    expect(calls.filter((c) => isKilo(new URL(c.url)) || isPoll(new URL(c.url)))).toHaveLength(0);
  });
});
