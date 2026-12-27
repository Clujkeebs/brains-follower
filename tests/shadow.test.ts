/// <reference types="node" />
// Shadow book: clean signals the desk skipped are followed on paper, checked like paper trades,
// and reported as saved (or missed) money. Nothing here may open a real or paper position.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { buildBackupSnapshot, checkPositions, followSignal, loadShadowBook } from '../src/worker/core';
import { ensureSchema, loadSettings, mapSignal } from '../src/worker/db';
import { makePriceContext } from '../src/worker/prices';
import { evaluateShadow, SHADOW_KEEP_CLOSED, SHADOW_MAX_AGE_DAYS, shadowCategory } from '../src/lib/shadow';
import { feeFor, pnlForQty, sizePosition } from '../src/lib/engine';
import { shadowCall, shadowTone } from '../src/components/ShadowBook';
import type { Settings, ShadowTrade } from '../src/lib/types';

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
    if (/^\s*UPDATE shadow_trades/.test(this.sql)) shadowUpdates++;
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
let shadowUpdates = 0;
/** One-minute candles served as Kraken: [minutes ago, low, high, close]. */
let minuteCandles: Array<[number, number, number, number]> = [[0, 990, 1010, 1000]];
/** Ticker prices in call order; the last value repeats. */
let tickers: number[] = [105];
let ai: 'skip' | 'execute' | 'down' = 'execute';
let recheckConfidence = 85;
let calls: string[] = [];

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  env = { DB: new SqliteD1(raw) as unknown as D1Database } as Env;
  await ensureSchema(env.DB);
});

beforeEach(() => {
  raw.exec(
    `DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM live_log; DELETE FROM positions; DELETE FROM shadow_trades; DELETE FROM signals; DELETE FROM posts; DELETE FROM meta;`,
  );
  shadowUpdates = 0;
  minuteCandles = [[0, 990, 1010, 1000]];
  tickers = [105];
  ai = 'execute';
  recheckConfidence = 85;
  calls = [];
  vi.unstubAllGlobals();
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input));
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push(`${url.hostname}${url.pathname}`);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (url.hostname === 'api.kraken.com') {
      if (url.pathname === '/0/public/AssetPairs') return json({ error: [], result: { XXBTZUSD: PAIR_XBTUSD } });
      if (url.pathname === '/0/public/Ticker') {
        const price = tickers.length > 1 ? (tickers.shift() as number) : tickers[0];
        return json({ error: [], result: { XBTUSD: { c: [String(price), '1'] } } });
      }
      if (url.pathname === '/0/public/OHLC') {
        if (url.searchParams.get('interval') === '60') return json({ error: [], result: { XBTUSD: hourlyRows(105), last: 0 } });
        const rows = minuteCandles.map(([ago, lo, hi, c]) => [Math.floor(Date.now() / 60_000 - ago) * 60, c, hi, lo, c, c, 1, 1]);
        return json({ error: [], result: { XBTUSD: rows, last: 0 } });
      }
    }
    if (url.hostname === 'ai-gateway.kilo.ai') {
      if (ai === 'down') return json({ error: { message: 'not available' } }, 400);
      const recheck = body.includes('RE-CHECK PASS');
      const call = ai === 'skip' ? 'skip' : 'execute';
      const confidence = call === 'skip' ? 60 : recheck ? recheckConfidence : 85;
      return json({ choices: [{ message: { content: JSON.stringify({ call, confidence, reason: 'test call' }) } }] });
    }
    if (url.hostname === 'text.pollinations.ai') return json({ error: { message: 'not available' } }, 400);
    throw new Error(`Unexpected fetch in test: ${url}`);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

const PAIR_XBTUSD = {
  altname: 'XBTUSD',
  wsname: 'XBT/USD',
  base: 'XXBT',
  quote: 'ZUSD',
  status: 'online',
  ordermin: '0.00006',
  costmin: '0.5',
  lot_decimals: 8,
  pair_decimals: 1,
  leverage_buy: ['2', '3', '4', '5'],
  leverage_sell: ['2', '3', '4', '5'],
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

const TEXT = '#BTC long\nEntry 100\nSL 90\nTP 110, 120';
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const jsonRow = <T,>(sql: string) => raw.prepare(sql).get() as T;

function seedSignal(messageId = 1) {
  const at = new Date().toISOString();
  raw
    .prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'testchannel', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`)
    .run(`testchannel:${messageId}`, messageId, TEXT, at, `https://t.me/testchannel/${messageId}`, at, at);
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'testchannel', ?, 'signal', 'BTC', 'long', 'limit', 100, 90, '[110,120]', 0.9, 0, '[]', 'new', ?)`,
    )
    .run(`testchannel:${messageId}`, messageId, at);
  const row = raw.prepare(`SELECT * FROM signals WHERE message_id = ?`).get(messageId) as Record<string, unknown>;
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

const TPS_1 = JSON.stringify([{ price: 110, allocation: 100, hitAt: null, hitPrice: null }]);

function seedShadow(over: Partial<Record<string, unknown>> = {}): number {
  const at = minutesAgo(30);
  const row: Record<string, unknown> = {
    signal_id: null,
    channel: 'testchannel',
    pair: 'BTC',
    symbol: 'XBTUSD',
    price_source: 'kraken',
    direction: 'long',
    reason: 'ai_skip',
    reason_note: 'AI said skip',
    status: 'closed',
    entry_price: 100,
    stop_loss: 90,
    take_profits: TPS_1,
    leverage: 1,
    qty: 1,
    initial_qty: 1,
    notional: 100,
    margin: 100,
    risk_amount: 10,
    realized_pnl: 0,
    fees: 0,
    current_price: 100,
    opened_at: at,
    closed_at: over.status === 'open' ? null : at,
    close_reason: over.status === 'open' ? null : 'take_profit',
    last_checked_at: at,
    updated_at: at,
    ...over,
  };
  const cols = Object.keys(row);
  const res = raw
    .prepare(`INSERT INTO shadow_trades (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...(cols.map((c) => row[c]) as never[]));
  return Number(res.lastInsertRowid);
}

const shadowRow = (id: number) => raw.prepare(`SELECT * FROM shadow_trades WHERE id = ?`).get(id) as Record<string, unknown>;
const latestShadow = () => raw.prepare(`SELECT * FROM shadow_trades ORDER BY id DESC LIMIT 1`).get() as Record<string, unknown>;
const shadowCount = () => Number(jsonRow<{ n: number }>(`SELECT COUNT(*) AS n FROM shadow_trades`).n);
const positionCount = () => Number(jsonRow<{ n: number }>(`SELECT COUNT(*) AS n FROM positions`).n);
const kiloCalls = () => calls.filter((c) => c.startsWith('ai-gateway.kilo.ai')).length;

async function settingsWith(over: Partial<Settings>): Promise<Settings> {
  return { ...(await loadSettings(env)), ...over };
}

const NOW = Date.parse('2026-12-27T12:00:00.000Z');

describe('shadow book math', () => {
  const base = {
    direction: 'long' as const,
    entry_price: 100,
    stop_loss: 90,
    qty: 10,
    initial_qty: 10,
    realized_pnl: -2.6,
    fees: 2.6,
    risk_amount: 100,
    current_price: 100,
    opened_at: new Date(NOW).toISOString(),
  };

  it('closes a shadow trade at a target and at the stop, with the paper fee on both sides', () => {
    const tps = [{ price: 110, allocation: 100, hitAt: null, hitPrice: null }];
    const win = evaluateShadow({ ...base, take_profits: tps }, [{ time: NOW - 60_000, open: 100, high: 111, low: 99, close: 110 }], 0, 0.26, NOW);
    expect(win.closed).toBe(true);
    expect(win.closeReason).toBe('take_profit');
    expect(win.currentPrice).toBe(110);
    expect(win.state.qty).toBe(0);
    // -entry fee + (110 - 100) * 10 - exit fee on 1100
    expect(win.state.realizedPnl).toBeCloseTo(-2.6 + 100 - 2.86, 6);
    expect(win.state.fees).toBeCloseTo(2.6 + 2.86, 6);

    const loss = evaluateShadow({ ...base, take_profits: tps }, [{ time: NOW - 60_000, open: 100, high: 100, low: 89, close: 89 }], 0, 0.26, NOW);
    expect(loss.closed).toBe(true);
    expect(loss.closeReason).toBe('stop_loss');
    expect(loss.state.realizedPnl).toBeCloseTo(-2.6 - 100 - 2.34, 6);
  });

  it('treats the stop as hit first when one candle touches both the stop and a target', () => {
    const tps = [{ price: 110, allocation: 100, hitAt: null, hitPrice: null }];
    const both = evaluateShadow({ ...base, take_profits: tps }, [{ time: NOW - 60_000, open: 100, high: 115, low: 85, close: 100 }], 0, 0.26, NOW);
    expect(both.closed).toBe(true);
    expect(both.closeReason).toBe('stop_loss');
    expect(both.state.realizedPnl).toBeLessThan(0);
  });

  it('closes a partial target, then a stop, as stop_after_partial', () => {
    const tps = [
      { price: 110, allocation: 50, hitAt: null, hitPrice: null },
      { price: 120, allocation: 50, hitAt: null, hitPrice: null },
    ];
    const r = evaluateShadow(
      { ...base, take_profits: tps },
      [
        { time: NOW - 120_000, open: 100, high: 111, low: 99, close: 110 },
        { time: NOW - 60_000, open: 110, high: 110, low: 89, close: 90 },
      ],
      0,
      0.26,
      NOW,
    );
    expect(r.closed).toBe(true);
    expect(r.closeReason).toBe('stop_after_partial');
    // Half sold at 110: +50 - 1.43 fee. Half stopped at 90: -50 - 1.17 fee. Plus the entry fee.
    expect(r.state.realizedPnl).toBeCloseTo(-2.6 + (50 - 1.43) + (-50 - 1.17), 6);
  });

  it('closes at the last price when the window ends without a hit', () => {
    const tps = [{ price: 110, allocation: 100, hitAt: null, hitPrice: null }];
    const old = { ...base, take_profits: tps, opened_at: new Date(NOW - (SHADOW_MAX_AGE_DAYS + 1) * 86_400_000).toISOString() };
    const flat = evaluateShadow(old, [{ time: NOW - 60_000, open: 100, high: 103, low: 98, close: 101 }], 0, 0.26, NOW);
    expect(flat.closed).toBe(true);
    expect(flat.closeReason).toBe('expired');
    expect(flat.touched).toBe(false);
    expect(flat.state.qty).toBe(0);
    // -entry fee + (101 - 100) * 10 - exit fee on 1010
    expect(flat.state.realizedPnl).toBeCloseTo(-2.6 + 10 - 2.626, 6);
  });

  it('keeps a shadow trade open inside its window', () => {
    const tps = [{ price: 110, allocation: 100, hitAt: null, hitPrice: null }];
    const young = { ...base, take_profits: tps, opened_at: new Date(NOW - 86_400_000).toISOString() };
    const r = evaluateShadow(young, [{ time: NOW - 60_000, open: 100, high: 103, low: 98, close: 101 }], 0, 0.26, NOW);
    expect(r.closed).toBe(false);
    expect(r.closeReason).toBeNull();
    expect(r.touched).toBe(false);
    expect(r.currentPrice).toBe(101);
    expect(r.state.qty).toBe(10);
    expect(r.state.realizedPnl).toBe(-2.6);
  });
});

describe('shadow book records skipped signals', () => {
  it('records an AI skip at the re-check price and opens no trade', async () => {
    ai = 'skip';
    tickers = [105, 107];
    const { sig, id } = seedSignal();
    const settings = await settingsWith({ follow_new: true });
    await followSignal(env, settings, sig, makePriceContext(env));
    expect(jsonRow<{ follow_status: string }>(`SELECT follow_status FROM signals WHERE id = ${id}`).follow_status).toBe('ai_skipped');
    expect(positionCount()).toBe(0);

    expect(shadowCount()).toBe(1);
    const row = latestShadow();
    expect(row).toMatchObject({ reason: 'ai_skip', status: 'open', direction: 'long', pair: 'BTC', entry_price: 107, stop_loss: 90, leverage: 5 });
    expect(String(row.reason_note)).toContain('SKIP');
    const tps = JSON.parse(String(row.take_profits)) as Array<{ price: number; allocation: number }>;
    expect(tps.map((t) => [t.price, t.allocation])).toEqual([
      [110, 50],
      [120, 50],
    ]);

    // The shadow uses the same sizing the desk would have used at the re-check price.
    const expected = sizePosition({ cash: 50, entryPrice: 107, stopLoss: 90, direction: 'long', feePct: 0.26, positionSizePct: 100, riskCapPct: 100, leverage: 5 });
    expect(Number(row.notional)).toBeCloseTo(expected.notional, 5);
    expect(Number(row.qty)).toBeCloseTo(expected.qty, 8);
    expect(Number(row.realized_pnl)).toBeCloseTo(-expected.entryFee, 6);
    expect(Number(row.fees)).toBeCloseTo(expected.entryFee, 6);

    const book = await loadShadowBook(env, settings);
    expect(book).toMatchObject({ open: 1, closed: 0, pnl: 0, wins: 0, losses: 0, max_age_days: SHADOW_MAX_AGE_DAYS });
    expect(book.groups.ai).toEqual({ count: 1, closed: 0, pnl: 0, wins: 0, losses: 0 });
    expect(book.rows[0].mark_pnl).toBeCloseTo(-2 * expected.entryFee, 4);
    expect(book.open_pnl).toBeCloseTo(-2 * expected.entryFee, 4);

    // The owner can still approve the skipped signal later; the shadow stays as the record of the first call,
    // and it never ties up paper cash.
    await followSignal(env, settings, sig, makePriceContext(env), true);
    expect(jsonRow<{ follow_status: string }>(`SELECT follow_status FROM signals WHERE id = ${id}`).follow_status).toBe('followed');
    expect(positionCount()).toBe(1);
    expect(Number(jsonRow<{ margin: number }>(`SELECT margin FROM positions`).margin)).toBeGreaterThan(40);
    expect(shadowCount()).toBe(1);
  });

  it('records no shadow trade when the AI executes', async () => {
    ai = 'execute';
    tickers = [105];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    expect(positionCount()).toBe(1);
    expect(shadowCount()).toBe(0);
  });

  it('records an owner rule skip (max open trades) without an AI call', async () => {
    seedPosition('open', new Date().toISOString());
    tickers = [105];
    const { sig, id } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true, max_open_positions: 1 }), sig, makePriceContext(env));
    expect(jsonRow<{ follow_status: string; follow_note: string }>(`SELECT follow_status, follow_note FROM signals WHERE id = ${id}`)).toMatchObject({
      follow_status: 'skipped_invalid',
    });
    expect(kiloCalls()).toBe(0);
    expect(positionCount()).toBe(1);
    const row = latestShadow();
    expect(row).toMatchObject({ reason: 'rule_max_open', status: 'open', entry_price: 105, leverage: 5 });
    expect(String(row.reason_note)).toContain('Owner rule: 1 open position');
  });

  it('records a reward:risk rule skip', async () => {
    tickers = [105];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true, min_reward_risk: 1 }), sig, makePriceContext(env));
    expect(kiloCalls()).toBe(0);
    expect(latestShadow()).toMatchObject({ reason: 'rule_min_rr', entry_price: 105 });
  });

  it('records an AI confidence rule skip at the re-check price', async () => {
    ai = 'execute';
    recheckConfidence = 70;
    tickers = [105, 107];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true, min_ai_confidence_pct: 85 }), sig, makePriceContext(env));
    expect(positionCount()).toBe(0);
    expect(kiloCalls()).toBe(2);
    expect(latestShadow()).toMatchObject({ reason: 'rule_min_confidence', entry_price: 107 });
    const book = await loadShadowBook(env, await loadSettings(env));
    expect(book.groups.rules.count).toBe(1);
    expect(book.groups.ai.count).toBe(0);
  });

  it('records a shadow trade when no AI model answers', async () => {
    ai = 'down';
    tickers = [105];
    const { sig, id } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    expect(jsonRow<{ follow_status: string }>(`SELECT follow_status FROM signals WHERE id = ${id}`).follow_status).toBe('ai_unavailable');
    // No re-check price exists, so the shadow starts at the entry price the desk had.
    expect(latestShadow()).toMatchObject({ reason: 'ai_unavailable', entry_price: 105 });
    const book = await loadShadowBook(env, await loadSettings(env));
    expect(book.groups.no_ai.count).toBe(1);
  });

  it('records nothing when automatic trading is off, for duplicates, or for a manual approval', async () => {
    const first = seedSignal(1);
    await followSignal(env, await settingsWith({ follow_new: false }), first.sig, makePriceContext(env));
    expect(jsonRow<{ follow_status: string }>(`SELECT follow_status FROM signals WHERE id = ${first.id}`).follow_status).toBe('not_followed');
    expect(shadowCount()).toBe(0);

    await followSignal(env, await settingsWith({ follow_new: true }), first.sig, makePriceContext(env), true);
    expect(positionCount()).toBe(1);
    expect(shadowCount()).toBe(0);

    // A repeat of the open trade is skipped as a duplicate, not as a missed trade.
    const second = seedSignal(2);
    await followSignal(env, await settingsWith({ follow_new: true }), second.sig, makePriceContext(env));
    expect(jsonRow<{ follow_status: string }>(`SELECT follow_status FROM signals WHERE id = ${second.id}`).follow_status).toBe('skipped_duplicate');
    expect(shadowCount()).toBe(0);
  });

  it('uses the slipped paper fill price when paper slippage is set', async () => {
    ai = 'skip';
    tickers = [105, 107];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true, slippage_bps: 50 }), sig, makePriceContext(env));
    // Long entry with 50 bps slippage: 107 * 1.005 = 107.535
    expect(Number(latestShadow().entry_price)).toBeCloseTo(107.535, 6);
  });

  it('keeps the shown skip price when a slipped fill would cross a target', async () => {
    ai = 'skip';
    tickers = [105, 109.9];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true, slippage_bps: 100 }), sig, makePriceContext(env));
    // 109.9 * 1.01 = 110.999 would be above the 110 target, so the shown price is kept.
    expect(Number(latestShadow().entry_price)).toBe(109.9);
  });

  it('keeps only the newest closed shadow trades', async () => {
    const ids: number[] = [];
    for (let i = 0; i < SHADOW_KEEP_CLOSED + 1; i++) ids.push(seedShadow({ status: 'closed', realized_pnl: 1 }));
    ai = 'skip';
    tickers = [105, 105];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    const closed = Number(jsonRow<{ n: number }>(`SELECT COUNT(*) AS n FROM shadow_trades WHERE status = 'closed'`).n);
    expect(closed).toBe(SHADOW_KEEP_CLOSED);
    expect(raw.prepare(`SELECT id FROM shadow_trades WHERE id = ?`).get(ids[0])).toBeUndefined();
    expect(shadowRow(ids[ids.length - 1])).toBeDefined();
  });
});

describe('shadow book checks', () => {
  async function openSkipShadow(): Promise<number> {
    ai = 'skip';
    tickers = [105, 107];
    const { sig } = seedSignal();
    await followSignal(env, await settingsWith({ follow_new: true }), sig, makePriceContext(env));
    const row = jsonRow<{ id: number }>(`SELECT id FROM shadow_trades ORDER BY id DESC LIMIT 1`);
    return Number(row.id);
  }

  it('closes a shadow trade on its targets even when no real trade is open', async () => {
    const id = await openSkipShadow();
    minuteCandles = [[0, 99, 125, 121]];
    await checkPositions(env, await loadSettings(env));
    expect(positionCount()).toBe(0);
    const row = shadowRow(id);
    expect(row.status).toBe('closed');
    expect(row.close_reason).toBe('take_profit');
    expect(Number(row.realized_pnl)).toBeGreaterThan(0);
    expect(Number(row.current_price)).toBe(121);
    expect(row.closed_at).toBeTruthy();

    const book = await loadShadowBook(env, await loadSettings(env));
    expect(book).toMatchObject({ open: 0, closed: 1, wins: 1, losses: 0 });
    expect(book.pnl).toBeCloseTo(Number(row.realized_pnl), 4);
    expect(book.groups.ai).toMatchObject({ count: 1, closed: 1, wins: 1, losses: 0 });
    expect(book.groups.ai.pnl).toBeCloseTo(book.pnl, 4);
  });

  it('closes a shadow trade on its stop and reports the loss the skip avoided', async () => {
    const id = await openSkipShadow();
    minuteCandles = [[0, 88, 100, 89]];
    await checkPositions(env, await loadSettings(env));
    const row = shadowRow(id);
    expect(row.status).toBe('closed');
    expect(row.close_reason).toBe('stop_loss');
    expect(Number(row.realized_pnl)).toBeLessThan(0);

    const book = await loadShadowBook(env, await loadSettings(env));
    expect(book.pnl).toBeLessThan(0);
    const call = shadowCall(book);
    expect(call.tone).toBe('up');
    expect(call.text).toBe(`On paper, skipped signals would have lost $${Math.abs(book.pnl).toFixed(2)}.`);
  });

  it('saves an unchanged shadow trade every 5 minutes, not on every dashboard or scheduled check', async () => {
    const id = await openSkipShadow();
    minuteCandles = [[0, 100, 108, 104]];
    raw.prepare(`UPDATE shadow_trades SET last_checked_at = ? WHERE id = ?`).run(minutesAgo(1), id);
    shadowUpdates = 0;
    await checkPositions(env, await loadSettings(env));
    await checkPositions(env, await loadSettings(env), { background: true });
    expect(shadowUpdates).toBe(0);
    expect(shadowRow(id).status).toBe('open');

    raw.prepare(`UPDATE shadow_trades SET last_checked_at = ? WHERE id = ?`).run(minutesAgo(6), id);
    await checkPositions(env, await loadSettings(env));
    expect(shadowUpdates).toBe(1);
    expect(shadowRow(id)).toMatchObject({ status: 'open', current_price: 104 });
    await checkPositions(env, await loadSettings(env), { background: true });
    expect(shadowUpdates).toBe(1);
  });

  it('saves a partly hit target across checks and never sells it twice', async () => {
    const id = await openSkipShadow();
    const qty0 = Number(shadowRow(id).initial_qty);
    // Check 1: the first target is touched. Half the shadow trade is sold at 110.
    minuteCandles = [[0, 100, 111, 110]];
    await checkPositions(env, await loadSettings(env));
    let row = shadowRow(id);
    expect(row.status).toBe('open');
    expect(Number(row.qty)).toBeCloseTo(qty0 / 2, 8);
    let tps = JSON.parse(String(row.take_profits)) as Array<{ price: number; hitAt: string | null; hitPrice: number | null }>;
    expect(tps[0].hitPrice).toBe(110);
    expect(tps[0].hitAt).toBeTruthy();
    expect(tps[1].hitAt).toBeNull();
    const afterFirst = Number(row.realized_pnl);
    // -entry fee + (110 - 107) * half - exit fee on the half sold
    const expectedFirst = -feeFor(107 * qty0, 0.26) + (110 - 107) * (qty0 / 2) - feeFor(110 * (qty0 / 2), 0.26);
    expect(afterFirst).toBeCloseTo(expectedFirst, 5);

    // Check 2: the same minute candle (it hit TP1) and a later candle that does not reach TP2.
    // The hit target is skipped, so nothing is sold twice and the trade stays open.
    minuteCandles = [
      [0, 100, 111, 110],
      [1, 105, 112, 111],
    ];
    await checkPositions(env, await loadSettings(env));
    row = shadowRow(id);
    expect(row.status).toBe('open');
    expect(Number(row.qty)).toBeCloseTo(qty0 / 2, 8);
    expect(Number(row.realized_pnl)).toBeCloseTo(afterFirst, 8);

    // Check 3: the second target is reached. The rest is sold at 120 and the shadow trade closes.
    minuteCandles = [[0, 110, 121, 120]];
    await checkPositions(env, await loadSettings(env));
    row = shadowRow(id);
    tps = JSON.parse(String(row.take_profits));
    expect(row.status).toBe('closed');
    expect(row.close_reason).toBe('take_profit');
    expect(Number(row.qty)).toBe(0);
    expect(tps[0].hitPrice).toBe(110);
    expect(tps[1].hitPrice).toBe(120);
    const expected = afterFirst + (120 - 107) * (qty0 / 2) - feeFor(120 * (qty0 / 2), 0.26);
    expect(Number(row.realized_pnl)).toBeCloseTo(expected, 5);
  });

  it('reports a stop after an earlier target hit as stop_after_partial', async () => {
    const id = await openSkipShadow();
    const qty0 = Number(shadowRow(id).initial_qty);
    minuteCandles = [[0, 100, 111, 110]];
    await checkPositions(env, await loadSettings(env));
    const first = Number(shadowRow(id).realized_pnl);
    expect(shadowRow(id).status).toBe('open');
    // Next check: the candle opens below the stop (open 89, low 88), so the rest fills at 89.
    minuteCandles = [[0, 88, 100, 89]];
    await checkPositions(env, await loadSettings(env));
    const row = shadowRow(id);
    expect(row.status).toBe('closed');
    expect(row.close_reason).toBe('stop_after_partial');
    expect(Number(row.qty)).toBe(0);
    const expected = first + (89 - 107) * (qty0 / 2) - feeFor(89 * (qty0 / 2), 0.26);
    expect(Number(row.realized_pnl)).toBeCloseTo(expected, 5);
    const book = await loadShadowBook(env, await loadSettings(env));
    expect(book.groups.ai).toMatchObject({ count: 1, closed: 1 });
  });

  it('closes a shadow trade at the last price when its 7-day window ends', async () => {
    const id = seedShadow({
      status: 'open',
      entry_price: 100,
      qty: 10,
      initial_qty: 10,
      notional: 1000,
      margin: 1000,
      risk_amount: 100,
      realized_pnl: -2.6,
      fees: 2.6,
      opened_at: new Date(Date.now() - (SHADOW_MAX_AGE_DAYS + 1) * 86_400_000).toISOString(),
      last_checked_at: minutesAgo(10),
    });
    minuteCandles = [[0, 98, 103, 101]];
    await checkPositions(env, await loadSettings(env));
    const row = shadowRow(id);
    expect(row.status).toBe('closed');
    expect(row.close_reason).toBe('expired');
    expect(Number(row.qty)).toBe(0);
    expect(Number(row.realized_pnl)).toBeCloseTo(-2.6 + 10 - 2.626, 3);
  });
});

describe('shadow book summary and backups', () => {
  it('totals closed results, open marks and the three skip groups', async () => {
    const oldest = minutesAgo(120);
    const newer = minutesAgo(60);
    seedShadow({ reason: 'ai_skip', status: 'closed', realized_pnl: -10, closed_at: oldest, opened_at: oldest });
    seedShadow({ reason: 'ai_skip', status: 'closed', realized_pnl: 4, closed_at: newer, opened_at: newer });
    seedShadow({ reason: 'rule_max_open', status: 'closed', realized_pnl: -2, closed_at: newer, opened_at: newer });
    seedShadow({
      reason: 'ai_unavailable',
      status: 'open',
      entry_price: 100,
      qty: 1,
      initial_qty: 1,
      realized_pnl: -0.26,
      fees: 0.26,
      current_price: 105,
      opened_at: newer,
      closed_at: null,
      close_reason: null,
    });
    const settings = await settingsWith({ fee_pct: 0.26 });
    const book = await loadShadowBook(env, settings);
    const openMark = -0.26 + pnlForQty('long', 100, 105, 1) - feeFor(105, 0.26);
    expect(book).toMatchObject({ open: 1, closed: 3, wins: 1, losses: 2, pnl: -8, max_age_days: SHADOW_MAX_AGE_DAYS });
    expect(book.open_pnl).toBeCloseTo(openMark, 4);
    expect(book.rows.every((r) => typeof (r as ShadowTrade).mark_pnl === 'number')).toBe(true);
    expect(book.rows[0].id).toBeGreaterThan(book.rows[3].id);
    expect(book.groups.ai).toEqual({ count: 2, closed: 2, pnl: -6, wins: 1, losses: 1 });
    expect(book.groups.rules).toEqual({ count: 1, closed: 1, pnl: -2, wins: 0, losses: 1 });
    expect(book.groups.no_ai).toEqual({ count: 1, closed: 0, pnl: 0, wins: 0, losses: 0 });
  });

  it('sorts skip reasons into the AI, desk rule and no-AI groups', () => {
    expect(shadowCategory('ai_skip')).toBe('ai');
    expect(shadowCategory('ai_unavailable')).toBe('no_ai');
    for (const reason of ['rule_max_open', 'rule_max_day', 'rule_min_rr', 'rule_min_confidence'] as const) expect(shadowCategory(reason)).toBe('rules');
  });

  it('says in plain words whether the skips saved or cost money', () => {
    expect(shadowCall({ closed: 2, pnl: -8 })).toEqual({ text: 'On paper, skipped signals would have lost $8.00.', sub: 'At the size the desk would have used. The skips kept that money.', tone: 'up' });
    expect(shadowCall({ closed: 2, pnl: 5 })).toEqual({ text: 'On paper, skipped signals would have made $5.00.', sub: 'At the size the desk would have used. The skips cost that much.', tone: 'warn' });
    expect(shadowCall({ closed: 2, pnl: 0 })).toEqual({ text: 'On paper, skipped signals broke even.', sub: 'At the size the desk would have used.', tone: 'quiet' });
    expect(shadowCall({ closed: 0, pnl: 0 })).toEqual({ text: 'On paper, no shadow trade has closed yet.', sub: 'Open shadow trades show what they would be worth if they closed now.', tone: 'quiet' });
    expect(shadowTone(-1)).toBe('up');
    expect(shadowTone(1)).toBe('warn');
    expect(shadowTone(0)).toBe('');
  });

  it('includes shadow trades in database backups', async () => {
    seedShadow({ status: 'closed', realized_pnl: -3 });
    const snapshot = await buildBackupSnapshot(env, Date.now());
    const tables = snapshot.tables as Record<string, unknown[]>;
    expect(Array.isArray(tables.shadow_trades)).toBe(true);
    expect(tables.shadow_trades).toHaveLength(1);
    expect(tables.shadow_trades[0]).toMatchObject({ reason: 'ai_skip', realized_pnl: -3 });
  });
});
