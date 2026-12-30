/// <reference types="node" />
// Bybit v5 USDT linear perpetuals (EXCHANGE=bybit): adapter signing and orders, public market
// data, leverage and 1x shorts, funding booked to live positions, limit orders, exits, paper
// default, bring-your-own member keys and venue checks. Every worker request goes through the
// real worker; Bybit, Kraken public data and the AI are replaced by a fetch mock.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

vi.mock('@freebuff/auth', async (original) => ({
  ...(await original<typeof import('@freebuff/auth')>()),
  createFreebuffAuth: () => ({
    getUser: async (r: Request) => (r.headers.get('x-test-user') ? { sub: r.headers.get('x-test-user'), name: `Name ${r.headers.get('x-test-user')}` } : null),
    wrap: (h: unknown) => h,
  }),
}));

import worker from '../src/worker/index';
import type { D1Database, Env, ExecutionContext } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal, setMeta } from '../src/worker/db';
import { checkMemberPositions, checkPositions, followForMembers, followSignal } from '../src/worker/core';
import { makePriceContext, parseBybitInstrument } from '../src/worker/prices';
import { BybitAdapter, bybitSign, decimalsFromStep, floorToStep, formatStep } from '../src/worker/exchange/bybit';
import { getExchangeInfo } from '../src/worker/exchange/registry';
import { buildExecPrompt, buildFillPrompt, LIVE_FILL_ACTIONS } from '../src/worker/ai';

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
const OWNER_KEY = 'owner-bybit-key-1234';
const OWNER_SECRET = 'owner-bybit-secret-0123456789';
const ANN_KEY = 'ann-bybit-key-1234';
const ANN_SECRET = 'ann-bybit-secret-0123456789';
const KEY_SECRETS: Record<string, string> = { [OWNER_KEY]: OWNER_SECRET, [ANN_KEY]: ANN_SECRET };

let raw: DatabaseSync;
let env: Env;

// Mock Bybit state (reset for every test).
interface MockInstrument {
  symbol: string;
  baseCoin: string;
  qtyStep: string;
  tickSize: string;
  minQty: string;
  minNotional: string;
  maxLev: string;
  status?: string;
  contractType?: string;
  quoteCoin?: string;
}
let instruments: Record<string, MockInstrument>;
let bybitCash: Record<string, { wallet: number; avail: number | null }>;
let bybitPositions: Record<string, Record<string, { size: number; side: 'Buy' | 'Sell' }>>;
let bybitOrders: Record<string, { orderId: string; symbol: string; orderStatus: string; avgPrice?: string; price?: string; cumExecQty?: string }>;
let bybitHistory: Record<string, { orderId: string; symbol: string; orderStatus: string; avgPrice?: string; price?: string; cumExecQty?: string }>;
let bybitTickers: Record<string, { last?: string; mark?: string }>;
let bybitKlines1m: Record<string, Array<[number, string, string, string, string]>>;
let bybitHourly: Record<string, Array<[number, string, string, string, string]>>;
let bybitFunding: Record<string, Array<{ id?: string; symbol?: string; funding?: string; transactionTime?: number | string; currency?: string }>>;
let bybitExecutions: Record<string, Array<Record<string, any>>>;
let bybitClosedPnl: Record<string, Array<Record<string, any>>>;
let createReply: null | { retCode: number; retMsg: string } | 'http' = null;
let stopFailOnce = false;
let leverageReply: { retCode: number; retMsg: string } | null = null;
let nextOrderNo = 1;
let bybitCalls: Array<{ path: string; method: string; key: string; params: Record<string, any>; sigOk: boolean }> = [];
let aiPrompts: string[] = [];
let price = 100;
let solPrice = 10;

function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])), success: true }),
    run: async () => {
      const r = db.prepare(sql).run(...(args as never[]));
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: Array<{ run: () => Promise<unknown> }>) => { const out = []; for (const s of list) out.push(await s.run()); return out; } } as unknown as D1Database;
}

const ctxExec = { waitUntil: () => undefined } as unknown as ExecutionContext;

async function call(user: string | null, path: string, body?: unknown): Promise<{ status: number; text: string; data: any }> {
  const h: Record<string, string> = body === undefined ? {} : { origin: SITE };
  if (user === 'owner') h['x-owner-token'] = OWNER;
  else if (user) h['x-test-user'] = user;
  const res = await worker.fetch(new Request(`${SITE}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctxExec);
  const text = await res.text();
  return { status: res.status, text, data: JSON.parse(text) };
}

const join = (user: string) => call(user, '/api/join', {});
const iso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const ownerPos = (id?: number) =>
  (id ? raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(id) : raw.prepare(`SELECT * FROM positions ORDER BY id DESC`).get()) as Record<string, any>;
const memberPos = (user: string) => raw.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC`).get(user) as Record<string, any>;
const callsTo = (path: string, key?: string) => bybitCalls.filter((c) => c.path === path && (!key || c.key === key));
const allSigOk = () => bybitCalls.every((c) => c.sigOk);

function addSignal(id: number, o: { pair?: string; direction?: string; stop?: number; tps?: number[]; minutes?: number } = {}): void {
  const channel = 'brainssignals';
  const uid = `${channel}:${id}`;
  const pair = o.pair ?? 'BTC';
  const tps = o.tps ?? (o.direction === 'short' ? [90, 80] : [110, 120]);
  raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 'https://t.me/x/1', ?, ?)`).run(uid, id, channel, `${pair} ${o.direction ?? 'long'}`, iso(o.minutes ?? 0), iso(0), iso(0));
  raw
    .prepare(
      `INSERT INTO signals (id, uid, channel, message_id, kind, pair, direction, entry_type, stop_loss, take_profits, confidence, needs_review, issues, follow_status, follow_note, parsed_at)
       VALUES (?, ?, ?, ?, 'signal', ?, ?, 'market', ?, ?, 1, 0, '[]', 'new', NULL, ?)`,
    )
    .run(id, uid, channel, id, pair, o.direction ?? 'long', o.stop ?? 95, JSON.stringify(tps), iso(0));
}

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  await ensureSchema(d1(raw));
});

beforeEach(async () => {
  for (const t of ['members', 'member_positions', 'member_signals', 'shared_calls', 'posts', 'signals', 'positions', 'events', 'meta', 'user_ai', 'user_exchange', 'live_log']) raw.exec(`DELETE FROM ${t}`);
  env = {
    DB: d1(raw),
    OWNER_TOKEN: OWNER,
    FREEBUFF_CLIENT_ID: 'client',
    APP_ORIGIN: SITE,
    KEYS_SECRET: 'test-keys-secret-0123456789',
    EXCHANGE: 'bybit',
    BYBIT_API_KEY: OWNER_KEY,
    BYBIT_API_SECRET: OWNER_SECRET,
    BYBIT_BASE_URL: 'https://bybit.test',
    BYBIT_PUBLIC_URL: 'https://bybit.test',
  } as Env;
  price = 100;
  solPrice = 10;
  const inst = (symbol: string, baseCoin: string, qtyStep: string, tickSize: string, minQty: string, minNotional: string, maxLev: string): MockInstrument => ({
    symbol,
    baseCoin,
    qtyStep,
    tickSize,
    minQty,
    minNotional,
    maxLev,
  });
  instruments = {
    BTCUSDT: inst('BTCUSDT', 'BTC', '0.001', '0.1', '0.001', '5', '20'),
    ETHUSDT: inst('ETHUSDT', 'ETH', '0.01', '0.01', '0.01', '5', '20'),
    SOLUSDT: inst('SOLUSDT', 'SOL', '0.01', '0.001', '0.01', '5', '20'),
    '1000PEPEUSDT': inst('1000PEPEUSDT', '1000PEPE', '1', '0.000001', '1', '5', '20'),
  };
  bybitCash = { [OWNER_KEY]: { wallet: 1000, avail: 1000 }, [ANN_KEY]: { wallet: 500, avail: 500 } };
  bybitPositions = {};
  bybitOrders = {};
  bybitHistory = {};
  bybitTickers = { BTCUSDT: { last: '100' }, ETHUSDT: { last: '100' }, SOLUSDT: { last: '10' }, '1000PEPEUSDT': { last: '0.01' } };
  bybitKlines1m = {};
  bybitHourly = {};
  bybitFunding = {};
  bybitExecutions = {};
  bybitClosedPnl = {};
  createReply = null;
  stopFailOnce = false;
  leverageReply = null;
  nextOrderNo = 1;
  bybitCalls = [];
  aiPrompts = [];
  await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
  await setMeta(env, 'last_poll_result', JSON.stringify({ at: Date.now(), ok: true, error: '', newPosts: 0, channels: {} }));
  await setMeta(env, 'settings', JSON.stringify({ mode: 'paper', starting_equity: 1000, fee_pct: 0.26, position_fee: 0.26, position_size_pct: 100, risk_cap_pct: 100, follow_new: true }));
  vi.stubGlobal('__INDEX_HTML__', '<!doctype html>');
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

    // ---- Bybit public market data ----
    if (url.pathname === '/v5/market/instruments-info') {
      const sym = url.searchParams.get('symbol') || '';
      const i = instruments[sym];
      if (!i) return json({ retCode: 10001, retMsg: 'symbol invalid', result: {} });
      return json({
        retCode: 0,
        retMsg: 'OK',
        result: {
          category: 'linear',
          list: [
            {
              symbol: i.symbol,
              contractType: i.contractType ?? 'LinearPerpetual',
              status: i.status ?? 'Trading',
              baseCoin: i.baseCoin,
              quoteCoin: i.quoteCoin ?? 'USDT',
              priceFilter: { tickSize: i.tickSize },
              lotSizeFilter: { minOrderQty: i.minQty, qtyStep: i.qtyStep, minNotionalValue: i.minNotional },
              leverageFilter: { minLeverage: '1', maxLeverage: i.maxLev, leverageStep: '1' },
            },
          ],
        },
      });
    }
    if (url.pathname === '/v5/market/tickers') {
      const sym = url.searchParams.get('symbol') || '';
      const t = bybitTickers[sym];
      if (!t) return json({ retCode: 10001, retMsg: 'symbol invalid', result: {} });
      return json({ retCode: 0, retMsg: 'OK', result: { category: 'linear', list: [{ symbol: sym, lastPrice: t.last ?? '', markPrice: t.mark ?? '' }] } });
    }
    if (url.pathname === '/v5/market/kline') {
      const sym = url.searchParams.get('symbol') || '';
      const interval = url.searchParams.get('interval');
      const rows = interval === '60' ? bybitHourly[sym] ?? [] : bybitKlines1m[sym] ?? [];
      const sorted = rows.slice().sort((a, b) => b[0] - a[0]); // Bybit returns newest first
      return json({ retCode: 0, retMsg: 'OK', result: { symbol: sym, category: 'linear', list: sorted } });
    }

    // ---- Bybit private calls (signature checked) ----
    if (url.pathname.startsWith('/v5/')) {
      const key = String(init?.headers?.['X-BAPI-API-KEY'] ?? '');
      const ts = String(init?.headers?.['X-BAPI-TIMESTAMP'] ?? '');
      const win = String(init?.headers?.['X-BAPI-RECV-WINDOW'] ?? '');
      const sign = String(init?.headers?.['X-BAPI-SIGN'] ?? '');
      const method = init?.method === 'POST' ? 'POST' : 'GET';
      const payload = method === 'GET' ? url.search.replace(/^\?/, '') : String(init?.body ?? '');
      const params: Record<string, any> = method === 'GET' ? Object.fromEntries(url.searchParams.entries()) : JSON.parse(payload || '{}');
      const secret = KEY_SECRETS[key] ?? 'unknown-bybit-secret-0123456789';
      const expected = createHmac('sha256', secret).update(`${ts}${key}${win}${payload}`).digest('hex');
      const sigOk = win === '5000' && sign.length === 64 && sign === expected;
      bybitCalls.push({ path: url.pathname, method, key, params, sigOk });
      if (key.startsWith('wrong') || !sigOk) return json({ retCode: 10004, retMsg: 'error sign!', result: {} });

      if (url.pathname === '/v5/account/wallet-balance') {
        const c = bybitCash[key] ?? { wallet: 0, avail: 0 };
        return json({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                accountType: 'UNIFIED',
                totalAvailableBalance: c.avail === null ? '' : String(c.avail),
                totalWalletBalance: String(c.wallet),
                coin: [{ coin: 'USDT', walletBalance: String(c.wallet), availableToWithdraw: String(c.avail ?? c.wallet), locked: '0' }],
              },
            ],
          },
        });
      }
      if (url.pathname === '/v5/position/list') {
        const sym = String(params.symbol ?? '');
        const p = bybitPositions[key]?.[sym];
        return json({
          retCode: 0,
          retMsg: 'OK',
          result: { category: 'linear', list: p && p.size > 0 ? [{ symbol: sym, side: p.side, size: String(p.size), positionIdx: 0, leverage: '10', avgPrice: '100' }] : [] },
        });
      }
      if (url.pathname === '/v5/position/set-leverage') {
        if (leverageReply) return json({ retCode: leverageReply.retCode, retMsg: leverageReply.retMsg, result: {} });
        return json({ retCode: 0, retMsg: 'OK', result: { leverage: String(params.buyLeverage) } });
      }
      if (url.pathname === '/v5/order/create') {
        if (createReply === 'http') return new Response('bad gateway', { status: 502 });
        if (createReply) return json({ retCode: createReply.retCode, retMsg: createReply.retMsg, result: {} });
        if (stopFailOnce && params.triggerPrice) {
          stopFailOnce = false;
          return json({ retCode: 10001, retMsg: 'conditional order refused', result: {} });
        }
        const id = `BY-${nextOrderNo++}`;
        bybitOrders[id] = { orderId: id, symbol: String(params.symbol), orderStatus: params.triggerPrice ? 'Untriggered' : 'New', avgPrice: '', price: String(params.price ?? ''), cumExecQty: '0' };
        return json({ retCode: 0, retMsg: 'OK', result: { orderId: id, orderLinkId: '' } });
      }
      if (url.pathname === '/v5/execution/list') {
        const oid = String(params.orderId ?? '');
        // Pages of 2 rows with nextPageCursor, so the adapter must follow every page.
        const all = (bybitExecutions[oid] ?? []).filter((x) => !params.symbol || x.symbol === params.symbol);
        const at = Number(params.cursor ?? 0) || 0;
        const page = all.slice(at, at + 2);
        const next = at + 2 < all.length ? String(at + 2) : '';
        return json({ retCode: 0, retMsg: 'OK', result: { category: 'linear', list: page, nextPageCursor: next } });
      }
      if (url.pathname === '/v5/position/closed-pnl') {
        const sym = String(params.symbol ?? '');
        const start = Number(params.startTime ?? 0);
        const end = Number(params.endTime ?? Number.MAX_SAFE_INTEGER);
        const list = (bybitClosedPnl[key] ?? []).filter((r) => r.symbol === sym && Number(r.updatedTime ?? 0) >= start && Number(r.updatedTime ?? 0) <= end);
        return json({ retCode: 0, retMsg: 'OK', result: { category: 'linear', list, nextPageCursor: '' } });
      }
      if (url.pathname === '/v5/order/realtime') {
        const oid = String(params.orderId ?? '');
        const row = bybitOrders[oid];
        const list = row && (!params.symbol || params.symbol === row.symbol) ? [row] : [];
        return json({ retCode: 0, retMsg: 'OK', result: { category: 'linear', list } });
      }
      if (url.pathname === '/v5/order/history') {
        const oid = String(params.orderId ?? '');
        const row = bybitHistory[oid];
        const list = row && (!params.symbol || params.symbol === row.symbol) ? [row] : [];
        return json({ retCode: 0, retMsg: 'OK', result: { category: 'linear', list } });
      }
      if (url.pathname === '/v5/order/cancel') {
        const oid = String(params.orderId ?? '');
        const row = bybitOrders[oid];
        if (!row) return json({ retCode: 110001, retMsg: 'order not exists or too late to cancel', result: {} });
        row.orderStatus = 'Cancelled';
        return json({ retCode: 0, retMsg: 'OK', result: { orderId: oid } });
      }
      if (url.pathname === '/v5/account/transaction-log') {
        // Pages of 2 rows with nextPageCursor, so the adapter must follow every page.
        const all = bybitFunding[key] ?? [];
        const at = Number(params.cursor ?? 0) || 0;
        const page = all.slice(at, at + 2);
        const next = at + 2 < all.length ? String(at + 2) : '';
        return json({ retCode: 0, retMsg: 'OK', result: { list: page, nextPageCursor: next } });
      }
      return json({ retCode: 10001, retMsg: `unexpected mock path ${url.pathname}`, result: {} });
    }

    // ---- Kraken public data (paper, shared AI facts, paper members) ----
    if (url.pathname === '/0/public/AssetPairs') {
      const p = (url.searchParams.get('pair') || '').toUpperCase();
      if (p.startsWith('SOL')) return json({ error: [], result: { SOLUSD: { altname: 'SOLUSD', wsname: 'SOL/USD', base: 'SOL', quote: 'ZUSD', status: 'online', ordermin: '0.02', costmin: '0.5', lot_decimals: 8, pair_decimals: 2 } } });
      if (!/^(XBTUSD|BTCUSD|XXBTZUSD|XXBTUSD|XBTUSDT|XBTUSDC)$/.test(p)) return json({ error: ['EQuery:Unknown asset pair'] });
      return json({
        error: [],
        result: {
          XXBTZUSD: {
            altname: 'XBTUSD',
            wsname: 'XBT/USD',
            base: 'XXBT',
            quote: 'ZUSD',
            status: 'online',
            ordermin: '0.00006',
            costmin: '0.5',
            lot_decimals: 8,
            pair_decimals: 1,
            leverage_buy: ['2', '3', '4', '5', '10', '20'],
            leverage_sell: ['2', '3', '5', '10', '15'],
          },
        },
      });
    }
    if (url.pathname === '/0/public/Ticker') {
      const p = (url.searchParams.get('pair') || '').toUpperCase();
      const px = p.startsWith('SOL') ? solPrice : price;
      return json({ error: [], result: { [p]: { c: [String(px)] } } });
    }
    if (url.pathname === '/0/public/OHLC') {
      const p = (url.searchParams.get('pair') || 'XBTUSD').toUpperCase();
      const px = p.startsWith('SOL') ? solPrice : price;
      const t = Math.floor(Date.now() / 60_000) * 60_000;
      return json({ error: [], result: { [p]: [[t, px, px + 1, px - 1, px, px, 1, 1]], last: 0 } });
    }

    // ---- AI (free model endpoint) ----
    if (url.pathname.endsWith('/chat/completions')) {
      const prompt = JSON.parse(String(init?.body)).messages[0].content as string;
      aiPrompts.push(prompt);
      if (prompt.includes('Signal post text') || prompt.includes('RE-CHECK PASS')) {
        return json({ choices: [{ message: { content: JSON.stringify({ call: 'execute', confidence: 0.8, reason: 'Good setup' }) } }] });
      }
      return json({ choices: [{ message: { content: JSON.stringify({ thought: 'Answer.', tool: null, args: {}, reply: 'ok' }) } }] });
    }
    throw new Error(`Unexpected request in test: ${url.origin}${url.pathname}`);
  }));
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

// ---------------------------------------------------------------------------
// Adapter unit tests
// ---------------------------------------------------------------------------

describe('Bybit v5 adapter', () => {
  const adapter = () => new BybitAdapter(env, { apiKey: OWNER_KEY, secret: OWNER_SECRET });

  it('signs with hex HMAC-SHA256(secret, timestamp + apiKey + recvWindow + payload)', async () => {
    const ts = '1700000000000';
    const payload = 'category=linear&symbol=BTCUSDT';
    const got = await bybitSign('my-secret', ts, 'my-key', '5000', payload);
    const want = createHmac('sha256', 'my-secret').update(`${ts}my-key5000${payload}`).digest('hex');
    expect(got).toBe(want);
    expect(got).toMatch(/^[0-9a-f]{64}$/);
    // Different payloads give different signatures (GET query vs POST JSON body both sign the raw payload).
    const body = JSON.stringify({ category: 'linear', symbol: 'BTCUSDT' });
    const got2 = await bybitSign('my-secret', ts, 'my-key', '5000', body);
    expect(got2).toBe(createHmac('sha256', 'my-secret').update(`${ts}my-key5000${body}`).digest('hex'));
    expect(got2).not.toBe(got);
  });

  it('rounds quantities and prices to decimal steps without float noise', () => {
    expect(decimalsFromStep(0.001)).toBe(3);
    expect(decimalsFromStep(1)).toBe(0);
    expect(decimalsFromStep(0.00000001)).toBe(8);
    expect(floorToStep(1.239, 0.01)).toBe(1.23);
    expect(floorToStep(0.0009, 0.001)).toBe(0);
    expect(floorToStep(172.0437, 0.001)).toBe(172.043);
    expect(floorToStep(7, 5)).toBe(5);
    expect(formatStep(1.23, 0.01)).toBe('1.23');
    expect(formatStep(1, 0.01)).toBe('1');
    expect(formatStep(95.1, 0.05)).toBe('95.1');
    expect(formatStep(0.000123, 0.000001)).toBe('0.000123');
  });

  it('reads free USDT cash from the UNIFIED wallet and handles missing keys', async () => {
    bybitCash[OWNER_KEY] = { wallet: 1000, avail: 800 };
    expect((await adapter().getCash()).data).toEqual({ USD: 0, USDT: 800, USDC: 0 });
    bybitCash[OWNER_KEY] = { wallet: 500, avail: 700 };
    expect((await adapter().getCash()).data?.USDT).toBe(500);
    bybitCash[OWNER_KEY] = { wallet: 1000, avail: null };
    expect((await adapter().getCash()).data?.USDT).toBe(1000);
    // The balance read is signed with the key's headers.
    expect(callsTo('/v5/account/wallet-balance').every((c) => c.key === OWNER_KEY && c.params.accountType === 'UNIFIED' && c.sigOk)).toBe(true);

    const none = new BybitAdapter({ ...env, BYBIT_API_KEY: '', BYBIT_API_SECRET: '' } as Env);
    expect(none.configured()).toBe(false);
    expect(await none.getCash()).toMatchObject({ ok: false, error: 'Bybit API keys are not set', rejected: true });
    expect(await none.placeMarketOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1 })).toMatchObject({ ok: false, rejected: true });
  });

  it('places a stepped market order: position check, leverage, one-way mode, no reduce-only', async () => {
    // 110043 "leverage not modified" counts as success.
    leverageReply = { retCode: 110043, retMsg: 'leverage not modified' };
    const r = await adapter().placeMarketOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1.239, qtyStep: 0.01, leverage: 5 });
    expect(r).toMatchObject({ ok: true, data: { orderId: 'BY-1' } });
    expect(bybitCalls.map((c) => c.path)).toEqual(['/v5/position/list', '/v5/position/set-leverage', '/v5/order/create']);
    expect(allSigOk()).toBe(true);
    expect(callsTo('/v5/position/set-leverage')[0].params).toEqual({ category: 'linear', symbol: 'BTCUSDT', buyLeverage: '5', sellLeverage: '5' });
    expect(callsTo('/v5/order/create')[0].params).toEqual({
      category: 'linear',
      positionIdx: 0,
      symbol: 'BTCUSDT',
      side: 'Buy',
      orderType: 'Market',
      qty: '1.23',
      reduceOnly: false,
    });

    // 1x short: Sell with leverage 1 is accepted (no Kraken spot-margin rule).
    const short = await adapter().placeMarketOrder({ symbol: 'SOLUSDT', side: 'SELL', qty: 2, qtyStep: 0.01, leverage: 1 });
    expect(short.ok).toBe(true);
    expect(callsTo('/v5/position/set-leverage').at(-1)!.params).toMatchObject({ symbol: 'SOLUSDT', buyLeverage: '1', sellLeverage: '1' });
    expect(callsTo('/v5/order/create').at(-1)!.params).toMatchObject({ symbol: 'SOLUSDT', side: 'Sell', orderType: 'Market', qty: '2' });
  });

  it('refuses a new entry when Bybit already holds a position or the check fails', async () => {
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: 0.5, side: 'Buy' } };
    const r = await adapter().placeMarketOrder({ symbol: 'BTCUSDT', side: 'SELL', qty: 1, qtyStep: 0.001, leverage: 5 });
    expect(r.ok).toBe(false);
    expect(r.rejected).toBe(true);
    expect(String(r.error)).toContain('already has an open BTCUSDT position (0.5)');
    expect(callsTo('/v5/order/create')).toHaveLength(0);
    expect(callsTo('/v5/position/set-leverage')).toHaveLength(0);
  });

  it('places limit orders rounded to the tick and surfaces one-way-mode and clear errors', async () => {
    const r = await adapter().placeLimitOrder!({ symbol: 'ETHUSDT', side: 'SELL', qty: 1.239, qtyStep: 0.01, limitPrice: 95.129, priceTick: 0.05, leverage: 3 });
    expect(r).toMatchObject({ ok: true, data: { orderId: 'BY-1' } });
    expect(callsTo('/v5/order/create')[0].params).toMatchObject({ side: 'Sell', orderType: 'Limit', qty: '1.23', price: '95.1', timeInForce: 'GTC', reduceOnly: false });

    // 10001 position idx mismatch: rejected with a one-way-mode hint.
    createReply = { retCode: 10001, retMsg: 'position idx not match position mode' };
    const hint = await adapter().placeMarketOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1, qtyStep: 0.001, leverage: 2 });
    expect(hint).toMatchObject({ ok: false, rejected: true });
    expect(String(hint.error)).toContain('Bybit: position idx not match position mode (code 10001)');
    expect(String(hint.error)).toContain('one-way position mode');

    // Clear refusal: rejected true, code in the message.
    createReply = { retCode: 110007, retMsg: 'ab not enough for new order' };
    const refused = await adapter().placeMarketOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1, qtyStep: 0.001, leverage: 2 });
    expect(refused).toMatchObject({ ok: false, rejected: true });
    expect(String(refused.error)).toBe('Bybit: ab not enough for new order (code 110007)');

    // Network / non-JSON HTTP error: NOT rejected (order state unknown).
    createReply = 'http';
    const unclear = await adapter().placeMarketOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1, qtyStep: 0.001, leverage: 2 });
    expect(unclear.ok).toBe(false);
    expect(unclear.rejected).toBeUndefined();
    expect(String(unclear.error)).toContain('HTTP 502');
  });

  it('reads order status, maps states and cancels with the symbol looked up from the order', async () => {
    bybitOrders = {
      O1: { orderId: 'O1', symbol: 'BTCUSDT', orderStatus: 'New', cumExecQty: '0' },
      O2: { orderId: 'O2', symbol: 'BTCUSDT', orderStatus: 'PartiallyFilled', avgPrice: '', price: '95', cumExecQty: '0.01' },
      O3: { orderId: 'O3', symbol: 'BTCUSDT', orderStatus: 'Filled', avgPrice: '94.5', price: '95', cumExecQty: '0.02' },
      O4: { orderId: 'O4', symbol: 'BTCUSDT', orderStatus: 'PartiallyFilledCanceled', avgPrice: '90', cumExecQty: '0.02' },
      O5: { orderId: 'O5', symbol: 'BTCUSDT', orderStatus: 'Deactivated', cumExecQty: '0' },
      O6: { orderId: 'O6', symbol: 'BTCUSDT', orderStatus: 'SomethingNew', cumExecQty: '0' },
    };
    const a = adapter();
    expect((await a.getOrder!('O1', 'BTCUSDT')).data).toMatchObject({ status: 'open', price: null, volExec: 0, symbol: 'BTCUSDT' });
    expect((await a.getOrder!('O2', 'BTCUSDT')).data).toMatchObject({ status: 'open', price: 95, volExec: 0.01 });
    expect((await a.getOrder!('O3', 'BTCUSDT')).data).toMatchObject({ status: 'closed', price: 94.5, volExec: 0.02 });
    expect((await a.getOrder!('O4', 'BTCUSDT')).data).toMatchObject({ status: 'canceled', price: 90, volExec: 0.02 });
    expect((await a.getOrder!('O5', 'BTCUSDT')).data).toMatchObject({ status: 'canceled' });
    expect((await a.getOrder!('O6', 'BTCUSDT')).data).toMatchObject({ status: 'unknown' });
    expect((await a.getOrder!('NOPE', 'BTCUSDT')).ok).toBe(false);
    expect(callsTo('/v5/order/realtime')[0].params).toMatchObject({ category: 'linear', orderId: 'O1', symbol: 'BTCUSDT' });

    // A closed order that left the realtime list is found in the order history instead.
    bybitHistory.O7 = { orderId: 'O7', symbol: 'ETHUSDT', orderStatus: 'Filled', avgPrice: '101.25', price: '101', cumExecQty: '0.5' };
    expect((await a.getOrder!('O7', 'ETHUSDT')).data).toMatchObject({ status: 'closed', price: 101.25, volExec: 0.5, symbol: 'ETHUSDT' });
    expect(callsTo('/v5/order/history').some((c) => c.params.orderId === 'O7' && c.params.symbol === 'ETHUSDT')).toBe(true);

    // No symbol given: Bybit looks the order up first, then cancels with its symbol.
    const c = await a.cancelOrder!('O1');
    expect(c).toMatchObject({ ok: true, data: { count: 1 } });
    expect(callsTo('/v5/order/cancel').at(-1)!.params).toEqual({ category: 'linear', symbol: 'BTCUSDT', orderId: 'O1' });
    expect(bybitOrders.O1.orderStatus).toBe('Cancelled');
    const missing = await a.cancelOrder!('NOPE');
    expect(missing).toMatchObject({ ok: false, error: 'Bybit did not return this order' });
  });

  it('closes with a reduce-only opposite order capped at the live position size', async () => {
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: 0.5, side: 'Buy' } };
    const r = await adapter().closePosition({ symbol: 'BTCUSDT', base: 'BTC', qty: 0.75, side: 'SELL', qtyStep: 0.01, leverage: 5 });
    expect(r).toMatchObject({ ok: true, data: { orderId: 'BY-1' } });
    expect(callsTo('/v5/order/create')[0].params).toMatchObject({ symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', qty: '0.5', reduceOnly: true });
    expect(callsTo('/v5/position/set-leverage')).toHaveLength(0);

    // No open position: refuse, no order.
    bybitPositions[OWNER_KEY] = {};
    const none = await adapter().closePosition({ symbol: 'BTCUSDT', base: 'BTC', qty: 0.5, side: 'SELL', qtyStep: 0.01 });
    expect(none).toMatchObject({ ok: false, rejected: true });
    expect(String(none.error)).toContain('no open BTCUSDT position');

    // Same side as the live position: refuse (never flip or add on a close).
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: 0.5, side: 'Sell' } };
    const same = await adapter().closePosition({ symbol: 'BTCUSDT', base: 'BTC', qty: 0.5, side: 'SELL', qtyStep: 0.01 });
    expect(same).toMatchObject({ ok: false, rejected: true });
    expect(String(same.error)).toContain('same side');
    expect(callsTo('/v5/order/create')).toHaveLength(1);
  });

  it('places a reduce-only conditional stop, reads fills as a fee cost and reads closed PnL', async () => {
    const a = adapter();
    const stop = await a.placeStopOrder!({ symbol: 'BTCUSDT', side: 'SELL', qty: 0.1239, qtyStep: 0.001, triggerPrice: 95.19, priceTick: 0.1, clientOrderId: 'sd-sl-owner-1' });
    expect(stop).toMatchObject({ ok: true });
    expect(callsTo('/v5/order/create')[0].params).toMatchObject({
      category: 'linear',
      positionIdx: 0,
      symbol: 'BTCUSDT',
      side: 'Sell',
      orderType: 'Market',
      qty: '0.123',
      triggerPrice: '95.1',
      triggerDirection: 2,
      triggerBy: 'LastPrice',
      reduceOnly: true,
      closeOnTrigger: true,
      orderLinkId: 'sd-sl-owner-1',
    });
    // A short stop is a Buy stop above the market, rounded UP to the tick.
    const buyStop = await a.placeStopOrder!({ symbol: 'BTCUSDT', side: 'BUY', qty: 0.5, qtyStep: 0.001, triggerPrice: 105.11, priceTick: 0.1 });
    expect(buyStop.ok).toBe(true);
    expect(callsTo('/v5/order/create').at(-1)!.params).toMatchObject({ side: 'Buy', triggerPrice: '105.2', triggerDirection: 1, reduceOnly: true, closeOnTrigger: true });

    // Fills: two executions, taker fees reported negative by this account, returned as a cost.
    bybitExecutions.STOP1 = [
      { execId: 'X1', orderId: 'STOP1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100', execQty: '0.1', execFee: '-0.0055', feeCurrency: 'USDT', execTime: 1, isMaker: false, execType: 'Trade' },
      { execId: 'X2', orderId: 'STOP1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '102', execQty: '0.2', execFee: '-0.011', feeCurrency: 'USDT', execTime: 2, isMaker: false, execType: 'Trade' },
    ];
    const fills = await a.getOrderFills!('STOP1', 'BTCUSDT');
    expect(fills.ok).toBe(true);
    expect(fills.data!.map((f) => f.fee)).toEqual([0.0055, 0.011]);
    expect(fills.data![0]).toMatchObject({ execId: 'X1', side: 'BUY', price: 100, qty: 0.1, feeCurrency: 'USDT', isMaker: false });

    // Positive fees stay positive; funding rows are not fills.
    bybitExecutions.STOP2 = [
      { execId: 'X3', orderId: 'STOP2', symbol: 'BTCUSDT', side: 'Sell', execPrice: '99', execQty: '0.05', execFee: '0.0027', feeCurrency: '', execTime: 3, isMaker: false, execType: 'Trade' },
      { execId: 'X4', orderId: 'STOP2', symbol: 'BTCUSDT', side: 'Buy', execPrice: '0', execQty: '0', execFee: '0', execTime: 4, isMaker: false, execType: 'Funding' },
    ];
    const fills2 = await a.getOrderFills!('STOP2');
    expect(fills2.data).toEqual([{ execId: 'X3', orderId: 'STOP2', symbol: 'BTCUSDT', side: 'SELL', price: 99, qty: 0.05, fee: 0.0027, feeCurrency: 'USDT', execTime: 3, isMaker: false }]);

    // Closed PnL records for a symbol.
    bybitClosedPnl[OWNER_KEY] = [
      { symbol: 'BTCUSDT', orderId: 'CL-9', side: 'Sell', qty: '0.5', closedPnl: '-2.25', avgEntryPrice: '100', avgExitPrice: '95.5', openFee: '0.03', closeFee: '0.03', createdTime: 10, updatedTime: Date.now() },
    ];
    const cp = await a.getClosedPnl!('BTCUSDT', Date.now() - 3_600_000, Date.now());
    expect(cp.ok).toBe(true);
    expect(cp.data).toEqual([{ orderId: 'CL-9', symbol: 'BTCUSDT', side: 'SELL', qty: 0.5, closedPnl: -2.25, avgEntryPrice: 100, avgExitPrice: 95.5, openFee: 0.03, closeFee: 0.03, createdTime: 10, updatedTime: expect.any(Number) }]);
    expect(callsTo('/v5/position/closed-pnl')[0].params).toMatchObject({ category: 'linear', symbol: 'BTCUSDT' });
  });

  it('reads funding settlements from the transaction log', async () => {
    bybitFunding[OWNER_KEY] = [
      { id: 'A', symbol: 'btcusdt', funding: '-0.123456', transactionTime: 1700000000000, currency: 'USDT' },
      { id: 'B', symbol: 'ETHUSDT', funding: '0.5', transactionTime: '1700000001000', currency: 'USDT' },
      { id: 'C', symbol: 'BTCUSDT', funding: '0', transactionTime: 1700000002000, currency: 'USDT' },
      { id: 'D', symbol: 'BTCUSDT', funding: '1', transactionTime: 1700000003000, currency: 'BTC' },
      { id: 'E', symbol: '', funding: '1', transactionTime: 1700000004000, currency: 'USDT' },
      { symbol: 'SOLUSDT', funding: '0.25', transactionTime: 1700000005000 },
    ];
    const r = await adapter().getFundingPayments(1699999999000, 1700000006000);
    expect(r.ok).toBe(true);
    expect(r.data).toEqual([
      { id: 'A', symbol: 'BTCUSDT', amount: -0.123456, currency: 'USDT', time: 1700000000000 },
      { id: 'B', symbol: 'ETHUSDT', amount: 0.5, currency: 'USDT', time: 1700000001000 },
      { id: 'SOLUSDT:1700000005000:0.25', symbol: 'SOLUSDT', amount: 0.25, currency: 'USDT', time: 1700000005000 },
    ]);
    expect(callsTo('/v5/account/transaction-log')[0].params).toEqual({
      accountType: 'UNIFIED',
      category: 'linear',
      type: 'SETTLEMENT',
      startTime: '1699999999000',
      endTime: '1700000006000',
      limit: '50',
    });
  });

  it('clamps the funding window to Bybit\'s 7-day limit, so an old cursor never freezes funding booking', async () => {
    const t = Date.now() - 1000;
    const now = t + 500;
    bybitFunding[OWNER_KEY] = [{ id: 'F1', symbol: 'BTCUSDT', funding: '0.75', transactionTime: t, currency: 'USDT' }];
    // A cursor from 30 days ago: without the clamp Bybit rejects the query (window > 7 days)
    // and the caller would retry the same broken window forever.
    const r = await adapter().getFundingPayments(now - 30 * 24 * 3600 * 1000, now);
    expect(r.ok).toBe(true);
    expect(r.data).toEqual([{ id: 'F1', symbol: 'BTCUSDT', amount: 0.75, currency: 'USDT', time: t }]);
    const p = callsTo('/v5/account/transaction-log')[0].params;
    expect(Number(p.endTime)).toBe(t + 500);
    expect(Number(p.startTime)).toBeGreaterThanOrEqual(now - 7 * 24 * 3600 * 1000 - 2000);
    expect(Number(p.startTime)).toBeLessThanOrEqual(now - 7 * 24 * 3600 * 1000 + 2000);
  });

  it('follows every execution-list page for a heavily filled order', async () => {
    // 5 executions across 3 pages of 2.
    bybitExecutions['BIG-1'] = [1, 2, 3, 4, 5].map((i) => ({
      execId: `E${i}`,
      orderId: 'BIG-1',
      symbol: 'BTCUSDT',
      side: 'Buy',
      execPrice: String(100 + i),
      execQty: '0.1',
      execFee: '0.01',
      feeCurrency: 'USDT',
      execTime: i,
      isMaker: false,
      execType: 'Trade',
    }));
    const fills = await adapter().getOrderFills!('BIG-1', 'BTCUSDT');
    expect(fills.ok).toBe(true);
    expect(fills.data).toHaveLength(5);
    expect(fills.data!.map((f) => f.execId)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5']);
    expect(callsTo('/v5/execution/list')).toHaveLength(3);
  });

  it('keeps a maker rebate negative (received) and never flips a maker-only order into costs', async () => {
    // A maker-only order with rebates: every fee negative under the documented convention
    // (positive = paid). The old heuristic flipped these into positive costs.
    bybitExecutions['MK-1'] = [
      { execId: 'R1', orderId: 'MK-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100', execQty: '0.1', execFee: '-0.001', feeCurrency: 'USDT', execTime: 1, isMaker: true, execType: 'Trade' },
      { execId: 'R2', orderId: 'MK-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100.5', execQty: '0.1', execFee: '-0.001', feeCurrency: 'USDT', execTime: 2, isMaker: true, execType: 'Trade' },
    ];
    const fills = await adapter().getOrderFills!('MK-1', 'BTCUSDT');
    expect(fills.ok).toBe(true);
    expect(fills.data!.map((f) => f.fee)).toEqual([-0.001, -0.001]);
  });

  it('still flips fees when taker fills prove the account reports the opposite sign', async () => {
    bybitExecutions['TK-1'] = [
      { execId: 'T1', orderId: 'TK-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100', execQty: '0.1', execFee: '-0.0026', feeCurrency: 'USDT', execTime: 1, isMaker: false, execType: 'Trade' },
      { execId: 'T2', orderId: 'TK-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100', execQty: '0.1', execFee: '-0.0001', feeCurrency: 'USDT', execTime: 2, isMaker: true, execType: 'Trade' },
    ];
    const fills = await adapter().getOrderFills!('TK-1', 'BTCUSDT');
    expect(fills.ok).toBe(true);
    expect(fills.data!.map((f) => f.fee)).toEqual([0.0026, 0.0001]);
  });

  it('parses Bybit instruments: USDT linear perpetuals only', () => {
    const reply = (row: Record<string, unknown>) => ({
      retCode: 0,
      retMsg: 'OK',
      result: {
        list: [
          {
            symbol: 'BTCUSDT',
            contractType: 'LinearPerpetual',
            status: 'Trading',
            baseCoin: 'BTC',
            quoteCoin: 'USDT',
            priceFilter: { tickSize: '0.1' },
            lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' },
            leverageFilter: { maxLeverage: '50' },
            ...row,
          },
        ],
      },
    });
    expect(parseBybitInstrument('BTCUSDT', reply({}))).toEqual({
      source: 'bybit',
      symbol: 'BTCUSDT',
      base: 'BTC',
      baseAsset: 'BTC',
      quote: 'USDT',
      ordermin: 0.001,
      costmin: 5,
      lotDecimals: 3,
      pairDecimals: 1,
      maxLeverageLong: 20,
      maxLeverageShort: 20,
      qtyStep: 0.001,
      priceTick: 0.1,
    });
    expect(parseBybitInstrument('BTCUSDT', reply({ status: 'Settled' }))).toBeNull();
    expect(parseBybitInstrument('BTCUSDT', reply({ contractType: 'LinearFutures' }))).toBeNull();
    expect(parseBybitInstrument('BTCUSDT', reply({ quoteCoin: 'USDC' }))).toBeNull();
    // A missing venue leverage cap falls back to the desk maximum, never to a silent 1x.
    expect(parseBybitInstrument('BTCUSDT', reply({ leverageFilter: {} }))).toMatchObject({ maxLeverageLong: 20, maxLeverageShort: 20 });
    expect(parseBybitInstrument('BTCUSDT', { retCode: 10001, retMsg: 'symbol invalid', result: {} })).toBeNull();
    // Missing baseCoin falls back to the symbol without USDT.
    const noBase = parseBybitInstrument('1000PEPEUSDT', reply({ symbol: '1000PEPEUSDT', baseCoin: undefined, priceFilter: { tickSize: '0.000001' }, lotSizeFilter: { minOrderQty: '1', qtyStep: '1', minNotionalValue: '5' }, leverageFilter: { maxLeverage: '20' } }));
    expect(noBase).toMatchObject({ symbol: '1000PEPEUSDT', base: '1000PEPE', qtyStep: 1, lotDecimals: 0, priceTick: 0.000001, pairDecimals: 6, maxLeverageLong: 20 });
  });
});

// ---------------------------------------------------------------------------
// Public market data
// ---------------------------------------------------------------------------

describe('Bybit public market data', () => {
  it('resolves perpetual markets for coins and keeps paper (Kraken) data separate', async () => {
    bybitTickers.BTCUSDT = { last: '101.5' };
    bybitTickers['1000PEPEUSDT'] = { last: '', mark: '0.0123' };
    const ctx = makePriceContext(env);

    const btc = await ctx.resolvePerp('BTC');
    expect(btc).toMatchObject({
      source: 'bybit',
      symbol: 'BTCUSDT',
      pair: 'BTC',
      base: 'BTC',
      quote: 'USDT',
      ordermin: 0.001,
      costmin: 5,
      lotDecimals: 3,
      pairDecimals: 1,
      qtyStep: 0.001,
      priceTick: 0.1,
      maxLeverageLong: 20,
      maxLeverageShort: 20,
    });
    expect(await ctx.price(btc!)).toBe(101.5);

    // PEPE -> 1000PEPEUSDT, and markPrice is used when lastPrice is empty.
    const pepe = await ctx.resolvePerp('PEPE');
    expect(pepe).toMatchObject({ source: 'bybit', symbol: '1000PEPEUSDT', base: '1000PEPE', quote: 'USDT', qtyStep: 1, priceTick: 0.000001, lotDecimals: 0, pairDecimals: 6 });
    expect(await ctx.price(pepe!)).toBeCloseTo(0.0123, 10);
    const tickerUrls = vi.mocked(fetch).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/v5/market/tickers'));
    expect(tickerUrls.some((u) => u.includes('category=linear') && u.includes('symbol=1000PEPEUSDT'))).toBe(true);

    // Paper resolve stays on Kraken even on a Bybit site.
    const paper = await ctx.resolve('BTC');
    expect(paper).toMatchObject({ source: 'kraken', symbol: 'XBTUSD', base: 'XBT', pair: 'BTC' });
    expect((await ctx.resolve('PEPE'))).toBeNull();
    expect(await ctx.bySymbol('BTCUSDT', 'bybit')).toMatchObject({ source: 'bybit', symbol: 'BTCUSDT' });
    expect(await ctx.bySymbol('BTCUSDT', 'kraken')).toBeNull();
    expect(allSigOk()).toBe(true);

    // "Not listed" is cached: a second lookup does not call Bybit again.
    expect(await ctx.resolvePerp('NOPE')).toBeNull();
    const ctx2 = makePriceContext(env);
    expect(await ctx2.resolvePerp('NOPE')).toBeNull();
    const instrumentsUrls = vi.mocked(fetch).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/v5/market/instruments-info'));
    expect(instrumentsUrls.filter((u) => u.includes('symbol=NOPEUSDT'))).toHaveLength(1);
  });

  it('refetches a cached Bybit pair that holds no real leverage cap', async () => {
    // Older builds cached the pair with the 1x placeholder and kept it for a day.
    const stale = {
      at: Date.now(),
      ref: {
        source: 'bybit',
        symbol: 'BTCUSDT',
        base: 'BTC',
        baseAsset: 'BTC',
        quote: 'USDT',
        ordermin: 0.001,
        costmin: 5,
        lotDecimals: 3,
        pairDecimals: 1,
        maxLeverageLong: 1,
        maxLeverageShort: 1,
        qtyStep: 0.001,
        priceTick: 0.1,
      },
    };
    await setMeta(env, 'bpair:BTCUSDT', JSON.stringify(stale));
    bybitTickers.BTCUSDT = { last: '101.5' };
    const btc = await makePriceContext(env).resolvePerp('BTC');
    expect(btc).toMatchObject({ source: 'bybit', symbol: 'BTCUSDT', maxLeverageLong: 20, maxLeverageShort: 20 });
    const urls = vi.mocked(fetch).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/v5/market/instruments-info') && u.includes('symbol=BTCUSDT'));
    expect(urls.length).toBeGreaterThan(0);
    const saved = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = 'bpair:BTCUSDT'`).get() as { value: string }).value) as { ref: { maxLeverageLong: number } };
    expect(saved.ref.maxLeverageLong).toBe(20);

    // If the fresh lookup fails, the old 1x entry is not used: no market instead of a silent 1x trade.
    await setMeta(env, 'bpair:BTCUSDT', JSON.stringify(stale));
    const mockFetch = vi.mocked(fetch);
    const impl = mockFetch.getMockImplementation()!;
    const loose = mockFetch as unknown as { mockImplementation: (fn: (input: unknown, init?: unknown) => Promise<Response>) => void };
    loose.mockImplementation(async (input: unknown, init?: unknown) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/v5/market/instruments-info') throw new Error('network down');
      return impl(input as never, init as never);
    });
    expect(await makePriceContext(env).resolvePerp('BTC')).toBeNull();
  });

  it('reads Bybit 1-minute and 1-hour candles oldest first and drops broken rows', async () => {
    const t = Date.now() - 120_000;
    bybitKlines1m.BTCUSDT = [
      [t + 60_000, '101', '103', '100', '102'],
      [t, '100', '102', '99', '101'],
      [t + 120_000, 'bad', '1', '1', '1'],
    ];
    bybitHourly.BTCUSDT = Array.from({ length: 30 }, (_, i) => [t - (29 - i) * 3_600_000, '100', '104', '96', String(100 + i)]);
    bybitTickers.BTCUSDT = { last: '129' };
    const ctx = makePriceContext(env);
    const ref = (await ctx.resolvePerp('BTC'))!;

    const klines = await ctx.klines(ref, 10);
    expect(klines.map((k) => k.time)).toEqual([t, t + 60_000]);
    expect(klines.map((k) => k.close)).toEqual([101, 102]);

    const hourly = await ctx.hourly(ref, 24);
    expect(hourly).toHaveLength(24);
    expect(hourly[0].time).toBeLessThan(hourly[23].time);
    expect(hourly[23].close).toBe(129);
    const klineCalls = vi.mocked(fetch).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/v5/market/kline'));
    expect(klineCalls.some((u) => u.includes('interval=1') && u.includes('limit=200'))).toBe(true);
    expect(klineCalls.some((u) => u.includes('interval=60') && u.includes('limit=720'))).toBe(true);
  });

  it('shows Bybit venue info and missing owner keys in state', async () => {
    const info = getExchangeInfo(env);
    expect(info).toMatchObject({ name: 'Bybit', venue: 'bybit', kind: 'perp', ownerKeyEnv: ['BYBIT_API_KEY', 'BYBIT_API_SECRET'], configured: true, canTrade: true });
    const st = await call('owner', '/api/state');
    expect(st.data.exchange).toMatchObject({ name: 'Bybit', venue: 'bybit', kind: 'perp', configured: true, canTrade: true, cash: { USDT: 1000, total: 1000 } });
    expect(st.data.settings.mode).toBe('paper');

    env = { ...env, BYBIT_API_KEY: '', BYBIT_API_SECRET: '' } as Env;
    const missing = await call('owner', '/api/state');
    expect(missing.data.exchange).toMatchObject({ name: 'Bybit', kind: 'perp', configured: false, missing: ['BYBIT_API_KEY', 'BYBIT_API_SECRET'] });
    expect(missing.data.exchange.ownerKeyEnv).toEqual(['BYBIT_API_KEY', 'BYBIT_API_SECRET']);
  });
});

// ---------------------------------------------------------------------------
// Owner desk: live perpetuals
// ---------------------------------------------------------------------------

describe('Bybit live trading (owner)', () => {
  const enableLive = async () => {
    const r = await call('owner', '/api/live/enable', { confirmTradeOnly: true });
    expect(r.status, r.text).toBe(200);
    expect(r.data.state.settings.mode).toBe('live');
  };

  it('stays on paper by default: manual paper trades use Kraken prices and no Bybit keys', async () => {
    const st = await call('owner', '/api/state');
    expect(st.data.settings.mode).toBe('paper');
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    expect(res.status, res.text).toBe(200);
    const pos = ownerPos();
    expect(pos).toMatchObject({ mode: 'paper', status: 'open', direction: 'long', price_source: 'kraken', symbol: 'XBTUSD', leverage_used: 18, entry_price: 100 });
    // Only the read-only balance shown in /api/state may touch Bybit: no position check, leverage or order.
    const tradeCalls = bybitCalls.filter((c) => !c.path.startsWith('/v5/market/') && c.path !== '/v5/account/wallet-balance');
    expect(tradeCalls.map((c) => c.path)).toEqual([]);
  });

  it('needs the trade-only confirm, then sends a leveraged Bybit market long', async () => {
    const noConfirm = await call('owner', '/api/live/enable', { confirmTradeOnly: false });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.data.error).toContain('trade-only');
    expect(ownerPos()).toBeUndefined();
    expect((await call('owner', '/api/state')).data.settings.mode).toBe('paper');

    await enableLive();
    const log = raw.prepare(`SELECT detail FROM live_log ORDER BY id DESC`).get() as { detail: string };
    expect(log.detail).toContain('Live mode enabled by the owner on Bybit');
    expect(log.detail).toContain('USDT 1000.00');
    expect(log.detail).toContain('Funding paid or received is booked to each live position');
    expect(callsTo('/v5/account/wallet-balance')[0]).toMatchObject({ key: OWNER_KEY, sigOk: true });

    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120] });
    expect(res.status, res.text).toBe(200);
    const pos = ownerPos();
    expect(pos).toMatchObject({
      mode: 'live',
      status: 'open',
      direction: 'long',
      price_source: 'bybit',
      symbol: 'BTCUSDT',
      leverage: 18,
      leverage_used: 18,
      entry_price: 100,
      exchange_order_id: 'BY-1',
    });
    expect(String(pos.note)).toContain('Manual market Buy BTC (18x long (Bybit perpetual))');
    // Bybit's own lot step rounds the quantity that is stored and sent.
    expect(Math.abs(pos.qty / 0.001 - Math.round(pos.qty / 0.001))).toBeLessThan(1e-6);
    expect(callsTo('/v5/position/list')[0]).toMatchObject({ key: OWNER_KEY, params: { category: 'linear', symbol: 'BTCUSDT' } });
    expect(callsTo('/v5/position/set-leverage')[0].params).toEqual({ category: 'linear', symbol: 'BTCUSDT', buyLeverage: '18', sellLeverage: '18' });
    const order = callsTo('/v5/order/create')[0];
    expect(order).toMatchObject({ method: 'POST', key: OWNER_KEY, sigOk: true });
    expect(order.params).toMatchObject({ category: 'linear', positionIdx: 0, symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', reduceOnly: false });
    expect(Number(order.params.qty)).toBeCloseTo(pos.qty, 8);
    expect(allSigOk()).toBe(true);
    const ev = raw.prepare(`SELECT * FROM events WHERE position_id = ? AND type = 'live_order'`).get(pos.id) as Record<string, unknown>;
    expect(String(ev.message)).toContain('LIVE Bybit market BUY');
    expect(String(ev.message)).toContain('18x leverage');
  });

  it('opens a 1x short on Bybit live (no Kraken spot-margin rule)', async () => {
    await enableLive();
    // ETH short at 100 with stop 190 (90% away): leverage is capped at 1x by the stop distance.
    const res = await call('owner', '/api/trade', { coin: 'ETH', side: 'sell', stop_loss: 190, take_profits: [50], amount: 50 });
    expect(res.status, res.text).toBe(200);
    const pos = ownerPos();
    expect(pos).toMatchObject({ mode: 'live', status: 'open', direction: 'short', price_source: 'bybit', symbol: 'ETHUSDT', leverage: 1, leverage_used: 1, entry_price: 100 });
    expect(String(pos.note)).toContain('1x short (Bybit perpetual)');
    expect(callsTo('/v5/position/set-leverage')[0].params).toMatchObject({ symbol: 'ETHUSDT', buyLeverage: '1', sellLeverage: '1' });
    expect(callsTo('/v5/order/create')[0].params).toMatchObject({ symbol: 'ETHUSDT', side: 'Sell', orderType: 'Market' });
    expect(Number(callsTo('/v5/order/create')[0].params.qty)).toBeCloseTo(pos.qty, 8);
    // A 1x perp short is not the Kraken cash 1x model: margin equals the notional / 1 and the order is base quantity.
    expect(Number(callsTo('/v5/order/create')[0].params.qty)).toBeCloseTo(pos.notional / 100, 6);
  });

  it('rejects a new entry while Bybit holds a position, and tells the truth about failures', async () => {
    await enableLive();
    // Existing Bybit position on the symbol: refused before any order is sent.
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: 0.5, side: 'Buy' } };
    const guard = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 20 });
    expect(guard.status).toBe(502);
    expect(guard.data.error).toContain('Bybit rejected the order');
    expect(guard.data.error).toContain('already has an open BTCUSDT position');
    expect(callsTo('/v5/order/create')).toHaveLength(0);
    expect(ownerPos()).toMatchObject({ status: 'rejected', close_reason: 'live_rejected' });
    bybitPositions[OWNER_KEY] = {};

    // Clear Bybit refusal (position mode): rejected with a hint, one attempt, no fake fill.
    createReply = { retCode: 10001, retMsg: 'position idx not match position mode' };
    const refused = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 20 });
    expect(refused.status).toBe(502);
    expect(refused.data.error).toContain('Bybit rejected the order');
    expect(refused.data.error).toContain('one-way position mode');
    expect(ownerPos()).toMatchObject({ status: 'rejected', close_reason: 'live_rejected' });
    expect(callsTo('/v5/order/create')).toHaveLength(1);

    // Unclear answer (HTTP 502): never called rejected, never retried, order state unknown.
    createReply = 'http';
    const unclear = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 20 });
    expect(unclear.status).toBe(502);
    expect(unclear.data.error).toContain('Bybit did not confirm the order');
    expect(unclear.data.error).toContain('order state is unknown');
    expect(unclear.data.error).toContain('Check Bybit open orders and trades');
    const failed = ownerPos();
    expect(failed).toMatchObject({ status: 'rejected', close_reason: 'live_rejected' });
    expect(String(failed.note)).toContain('Bybit did not clearly reject it');
    expect(String(failed.note)).not.toContain('Bybit rejected');
    expect(callsTo('/v5/order/create')).toHaveLength(2); // one attempt per trade, never a blind retry
  });

  it('places a live limit order with Bybit, polls it to a fill, cancels by hand and expires after 24h', async () => {
    await enableLive();
    const placed = await call('owner', '/api/trade', { coin: 'ETH', side: 'buy', order_type: 'limit', limit_price: 90, stop_loss: 80, take_profits: [120], amount: 200, leverage: 3 });
    expect(placed.status, placed.text).toBe(200);
    const pending = ownerPos();
    expect(pending).toMatchObject({ mode: 'live', status: 'pending', entry_type: 'limit', planned_entry: 90, leverage: 3, price_source: 'bybit', symbol: 'ETHUSDT', exchange_order_id: 'BY-1' });
    expect(callsTo('/v5/position/set-leverage')[0].params).toMatchObject({ symbol: 'ETHUSDT', buyLeverage: '3', sellLeverage: '3' });
    const order = callsTo('/v5/order/create')[0].params;
    expect(order).toMatchObject({ symbol: 'ETHUSDT', side: 'Buy', orderType: 'Limit', price: '90', timeInForce: 'GTC', reduceOnly: false });
    expect(Number(order.qty)).toBeCloseTo(pending.qty, 8);

    // Still New on Bybit: stays pending.
    await checkPositions(env, await loadSettings(env));
    expect(raw.prepare(`SELECT status FROM positions WHERE id = ?`).get(pending.id)).toMatchObject({ status: 'pending' });
    const poll = callsTo('/v5/order/realtime').at(-1)!;
    expect(poll.params).toMatchObject({ category: 'linear', orderId: 'BY-1', symbol: 'ETHUSDT' });

    // Bybit reports the fill (average price 89.5): position opens at the fill.
    Object.assign(bybitOrders['BY-1'], { orderStatus: 'Filled', avgPrice: '89.5', cumExecQty: String(pending.qty) });
    await checkPositions(env, await loadSettings(env));
    const filled = ownerPos(pending.id);
    expect(filled).toMatchObject({ status: 'open', entry_type: 'limit', entry_price: 89.5, planned_entry: null });
    const fee = filled.qty * 89.5 * 0.0026;
    expect(filled.fees).toBeCloseTo(fee, 6);
    expect(filled.realized_pnl).toBeCloseTo(-fee, 8);
    expect(raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'filled'`).get(pending.id)).toMatchObject({ message: expect.stringContaining('Limit long ETH filled at 89.5') });

    // A second limit order: cancel by hand (no symbol on the row lookup needed: symbol is passed).
    const second = await call('owner', '/api/trade', { coin: 'ETH', side: 'sell', order_type: 'limit', limit_price: 110, stop_loss: 112, take_profits: [95], amount: 50, leverage: 5 });
    expect(second.status, second.text).toBe(200);
    const secondId = second.data.id;
    const secondRow = ownerPos(secondId);
    Object.assign(bybitOrders[secondRow.exchange_order_id], { orderStatus: 'New' });
    const cancelled = await call('owner', `/api/positions/${secondId}/cancel`, {});
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(callsTo('/v5/order/cancel').at(-1)!.params).toEqual({ category: 'linear', symbol: 'ETHUSDT', orderId: secondRow.exchange_order_id });
    expect(raw.prepare(`SELECT status, close_reason FROM positions WHERE id = ?`).get(secondId)).toMatchObject({ status: 'cancelled', close_reason: 'cancelled_manual' });

    // A limit order still New after 24 hours is cancelled on Bybit too.
    const third = await call('owner', '/api/trade', { coin: 'ETH', side: 'buy', order_type: 'limit', limit_price: 80, stop_loss: 75, take_profits: [130], amount: 50, leverage: 5 });
    expect(third.status, third.text).toBe(200);
    const thirdId = third.data.id;
    const thirdRow = ownerPos(thirdId);
    raw.prepare(`UPDATE positions SET created_at = ? WHERE id = ?`).run(iso(-25 * 60), thirdId);
    Object.assign(bybitOrders[thirdRow.exchange_order_id], { orderStatus: 'New' });
    await checkPositions(env, await loadSettings(env));
    expect(callsTo('/v5/order/cancel').some((c) => c.params.orderId === thirdRow.exchange_order_id)).toBe(true);
    expect(raw.prepare(`SELECT status, close_reason FROM positions WHERE id = ?`).get(thirdId)).toMatchObject({ status: 'cancelled', close_reason: 'expired' });
    expect(allSigOk()).toBe(true);
  });

  it('closes a live position on a stop hit with a reduce-only Bybit market order', async () => {
    await enableLive();
    await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    const pos = ownerPos();
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: pos.qty, side: 'Buy' } };
    raw.prepare(`UPDATE positions SET filled_at = ?, last_checked_at = ? WHERE id = ?`).run(iso(-3), iso(-2), pos.id);
    const t = Date.now() - 60_000;
    bybitKlines1m.BTCUSDT = [[t, '99', '101', '90', '94']]; // low 90 hits the stop at 95
    await checkPositions(env, await loadSettings(env));
    const closed = ownerPos(pos.id);
    expect(closed).toMatchObject({ status: 'closed', close_reason: 'stop_loss' });
    // PnL: (95 - 100) * qty minus the entry fee and the exit fee (0.26% of 95 * qty).
    expect(closed.realized_pnl).toBeCloseTo((95 - 100) * pos.qty - pos.fees - 95 * pos.qty * 0.0026, 5);
    const closeCall = callsTo('/v5/order/create').at(-1)!;
    expect(closeCall.params).toMatchObject({ symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', reduceOnly: true });
    expect(Number(closeCall.params.qty)).toBeCloseTo(pos.qty, 8);
    expect(raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'live_exit'`).get(pos.id)).toMatchObject({
      message: expect.stringContaining('Bybit market SELL sent (stop loss)'),
    });
    expect((raw.prepare(`SELECT detail FROM live_log ORDER BY id DESC`).get() as { detail: string }).detail).toContain('Bybit market SELL sent (stop loss)');
    expect(allSigOk()).toBe(true);
  });

  it('places an exchange-side protective stop on Bybit, moves it with the stop and cancels it on close', async () => {
    await enableLive();
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    expect(res.status, res.text).toBe(200);
    const pos = ownerPos();
    const creates = callsTo('/v5/order/create');
    expect(creates).toHaveLength(2); // entry, then the exchange-side protective stop
    expect(creates[1]).toMatchObject({
      key: OWNER_KEY,
      sigOk: true,
      method: 'POST',
      params: { category: 'linear', positionIdx: 0, symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerBy: 'LastPrice', triggerDirection: 2, triggerPrice: '95' },
    });
    expect(Number(creates[1].params.qty)).toBeCloseTo(pos.qty, 8);
    const stopMeta = () => {
      const row = raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as { orderId: string; symbol: string; trigger: number; qty: number }) : null;
    };
    const first = stopMeta();
    expect(first).toMatchObject({ orderId: 'BY-2', symbol: 'BTCUSDT', trigger: 95 });
    expect(Number(first!.qty)).toBeCloseTo(pos.qty, 8);
    expect(String((raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'live_stop'`).get(pos.id) as { message: string }).message)).toContain('Bybit exchange-side stop set at 95');
    expect(bybitOrders['BY-2'].orderStatus).toBe('Untriggered');

    // Move the stop: the old exchange stop is cancelled and a new one is placed at the new level.
    bybitCalls = [];
    const edit = await call('owner', `/api/positions/${pos.id}/edit`, { stopLoss: 96 });
    expect(edit.status, edit.text).toBe(200);
    expect(callsTo('/v5/order/cancel')).toHaveLength(1);
    expect(callsTo('/v5/order/cancel')[0].params).toEqual({ category: 'linear', symbol: 'BTCUSDT', orderId: 'BY-2' });
    const moved = callsTo('/v5/order/create');
    expect(moved).toHaveLength(1);
    expect(moved[0].params).toMatchObject({ side: 'Sell', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerDirection: 2, triggerPrice: '96' });
    const second = stopMeta();
    expect(second).toMatchObject({ symbol: 'BTCUSDT', trigger: 96 });
    expect(second!.orderId).not.toBe('BY-2');

    // Close by hand: the desk sends the reduce-only close and cancels the exchange stop.
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: pos.qty, side: 'Buy' } };
    bybitCalls = [];
    const closed = await call('owner', `/api/positions/${pos.id}/close`, { percent: 100 });
    expect(closed.status, closed.text).toBe(200);
    expect(callsTo('/v5/order/cancel').at(-1)!.params).toEqual({ category: 'linear', symbol: 'BTCUSDT', orderId: second!.orderId });
    expect(stopMeta()).toBeNull();
    expect(callsTo('/v5/order/create').at(-1)!.params).toMatchObject({ side: 'Sell', orderType: 'Market', reduceOnly: true });

    // A 1x short gets a Buy stop above the market (triggerDirection 1).
    bybitPositions[OWNER_KEY] = {};
    const short = await call('owner', '/api/trade', { coin: 'ETH', side: 'sell', stop_loss: 190, take_profits: [50], amount: 50 });
    expect(short.status, short.text).toBe(200);
    const shortStop = callsTo('/v5/order/create').at(-1)!;
    expect(shortStop.params).toMatchObject({ symbol: 'ETHUSDT', side: 'Buy', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerDirection: 1, triggerPrice: '190' });
    expect(allSigOk()).toBe(true);
  });

  it('heals the exchange-side stop on the next check when it failed or disappeared on Bybit', async () => {
    await enableLive();
    stopFailOnce = true;
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    expect(res.status, res.text).toBe(200); // the entry stands even when the stop order failed
    const pos = ownerPos();
    expect(pos).toMatchObject({ mode: 'live', status: 'open', exchange_order_id: 'BY-1' });
    // No exchange stop was stored after the failed call; the failure is on the position.
    expect(raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`)).toBeUndefined();
    const failed = raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'live_error' AND message LIKE '%exchange-side stop was NOT set%'`).get(pos.id) as { message: string };
    expect(String(failed.message)).toContain('exchange-side stop was NOT set at 95');

    // The next position check sees a live position with no stored stop and places it.
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    const stopCreate = callsTo('/v5/order/create').find((c) => c.params.triggerPrice === '95');
    expect(stopCreate).toBeTruthy();
    expect(stopCreate!.params).toMatchObject({ symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerDirection: 2 });
    const meta = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`) as { value: string }).value) as { trigger: number; orderId: string };
    expect(meta).toMatchObject({ trigger: 95, orderId: 'BY-2' });
    expect(String((raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'live_stop'`).get(pos.id) as { message: string }).message)).toContain('Bybit exchange-side stop set at 95');

    // If the stop order disappears on Bybit while the position is still open, it is placed again.
    Object.assign(bybitOrders[meta.orderId], { orderStatus: 'Cancelled' });
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    const healed = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`) as { value: string }).value) as { trigger: number; orderId: string };
    expect(healed.trigger).toBe(95);
    expect(healed.orderId).not.toBe(meta.orderId);
    expect(callsTo('/v5/order/realtime').some((c) => c.params.orderId === meta.orderId)).toBe(true);
    expect(callsTo('/v5/order/create').some((c) => c.params.triggerPrice === '95' && c.params.reduceOnly === true)).toBe(true);
    expect(String((raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'live_error' AND message LIKE '%no longer active%'`).get(pos.id) as { message: string }).message)).toContain('Placing it again at 95');
    expect(allSigOk()).toBe(true);
  });

  it('resizes the Bybit exchange-side stop to the remaining size after a partial target', async () => {
    await enableLive();
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [110, 120], amount: 100 });
    expect(res.status, res.text).toBe(200);
    const pos = ownerPos();
    bybitPositions[OWNER_KEY] = { BTCUSDT: { size: pos.qty, side: 'Buy' } };
    raw.prepare(`UPDATE positions SET filled_at = ?, last_checked_at = ? WHERE id = ?`).run(iso(-3), iso(-2), pos.id);
    bybitKlines1m.BTCUSDT = [[Date.now() - 60_000, '99', '111', '99', '109']]; // high 111 hits TP1 at 110, not TP2 at 120
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    const after = ownerPos(pos.id);
    expect(after.status).toBe('open');
    expect(Number(after.qty)).toBeLessThan(pos.qty);
    expect(Number(after.qty)).toBeGreaterThan(0);
    // The old full-size stop is cancelled and a new stop is placed for the remaining size at the same stop.
    expect(callsTo('/v5/order/cancel').some((c) => c.params.orderId === 'BY-2' && c.params.symbol === 'BTCUSDT')).toBe(true);
    const stopCreate = callsTo('/v5/order/create').at(-1)!;
    expect(stopCreate.params).toMatchObject({ symbol: 'BTCUSDT', side: 'Sell', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerDirection: 2, triggerPrice: '95' });
    // The stop quantity is rounded down to the Bybit lot step (0.001), never above the position.
    const stopQty = Number(stopCreate.params.qty);
    expect(stopQty).toBeLessThanOrEqual(Number(after.qty) + 1e-9);
    expect(Number(after.qty) - stopQty).toBeLessThan(0.001);
    expect(Number(after.qty) - stopQty).toBeGreaterThan(0);
    const meta = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`) as { value: string }).value) as { trigger: number; qty: number };
    expect(Number(meta.qty)).toBeCloseTo(Number(after.qty), 6);
    expect(meta.trigger).toBe(95);
    expect(allSigOk()).toBe(true);
  });

  it('reconciles the real Bybit fill price and fee of an entry once', async () => {
    await enableLive();
    await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    const pos = ownerPos();
    const qty = Number(pos.qty);
    const q1 = Math.round((qty / 2) * 1000) / 1000;
    const q2 = qty - q1;
    bybitExecutions['BY-1'] = [
      { execId: 'E1', orderId: 'BY-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100.4', execQty: String(q1), execFee: '0.03', feeCurrency: 'USDT', execTime: Date.now(), isMaker: false, execType: 'Trade' },
      { execId: 'E2', orderId: 'BY-1', symbol: 'BTCUSDT', side: 'Buy', execPrice: '100.6', execQty: String(q2), execFee: '0.02', feeCurrency: 'USDT', execTime: Date.now(), isMaker: false, execType: 'Trade' },
    ];
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    const wantAvg = (q1 * 100.4 + q2 * 100.6) / qty;
    const filled = ownerPos(pos.id);
    expect(filled.status).toBe('open');
    expect(Number(filled.entry_price)).toBeCloseTo(wantAvg, 6);
    expect(Number(filled.qty)).toBeCloseTo(qty, 8);
    expect(Number(filled.notional)).toBeCloseTo(qty * wantAvg, 4);
    expect(Number(filled.fees)).toBeCloseTo(0.05, 8);
    expect(Number(filled.realized_pnl)).toBeCloseTo(-0.05, 8);
    const ev = raw.prepare(`SELECT * FROM events WHERE position_id = ? AND type = 'fill_reconciled'`).get(pos.id) as Record<string, any>;
    expect(String(ev.message)).toContain('Bybit fill reconciled');
    expect(String(ev.message)).toContain('fee 0.05 USDT');
    expect(Number(ev.pnl)).toBeCloseTo(Number(pos.fees) - 0.05, 6);
    expect(callsTo('/v5/execution/list')[0].params).toMatchObject({ category: 'linear', orderId: 'BY-1', symbol: 'BTCUSDT' });

    // One reconciliation per position: the next check does not read the fills again.
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    expect(callsTo('/v5/execution/list')).toHaveLength(0);
    expect(Number(ownerPos(pos.id).entry_price)).toBeCloseTo(wantAvg, 6);
    expect(allSigOk()).toBe(true);
  });

  it('closes a desk position that Bybit closed on the exchange, from Bybit closed PnL, for the owner and a member', async () => {
    await enableLive();
    await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    const pos = ownerPos();
    const nowMs = Date.now();
    bybitClosedPnl[OWNER_KEY] = [
      { symbol: 'BTCUSDT', orderId: 'CL-1', side: 'Sell', qty: String(pos.qty), closedPnl: '-12.5', avgEntryPrice: '100', avgExitPrice: '87.4', openFee: '0.14', closeFee: '0.12', createdTime: nowMs, updatedTime: nowMs },
    ];
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    const closed = ownerPos(pos.id);
    expect(closed).toMatchObject({ status: 'closed', qty: 0, close_reason: 'closed_on_exchange' });
    expect(Number(closed.realized_pnl)).toBeCloseTo(-12.5, 8);
    expect(Number(closed.current_price)).toBeCloseTo(87.4, 6);
    expect(closed.closed_at).toBeTruthy();
    const ev = raw.prepare(`SELECT * FROM events WHERE position_id = ? AND type = 'venue_closed'`).get(pos.id) as Record<string, any>;
    expect(String(ev.message)).toContain('Bybit closed this position on the exchange');
    expect(String(ev.message)).toContain('Bybit closed PnL -12.5 USDT');
    // The exchange-side stop is cancelled after the position is closed on the venue.
    expect(callsTo('/v5/order/cancel').some((c) => c.params.orderId === 'BY-2' && c.params.symbol === 'BTCUSDT')).toBe(true);
    expect(raw.prepare(`SELECT value FROM meta WHERE key = ?`).get(`live_stop:@owner:${pos.id}`)).toBeUndefined();
    // Not booked twice: the closed PnL record is marked as used and the position is no longer open.
    bybitCalls = [];
    await checkPositions(env, await loadSettings(env));
    expect(Number(ownerPos(pos.id).realized_pnl)).toBeCloseTo(-12.5, 8);
    expect(callsTo('/v5/position/closed-pnl')).toHaveLength(0);

    // A member's own live position, closed on Bybit: reconciled with the member's key.
    await join('ann');
    const give = await call('ann', '/api/keys', { action: 'exchange_save', apiKey: ANN_KEY, apiSecret: ANN_SECRET });
    expect(give.status, give.text).toBe(200);
    expect((await call('ann', '/api/live/enable', { confirmTradeOnly: true })).status).toBe(200);
    const res = await call('ann', '/api/trade', { coin: 'ETH', side: 'buy', stop_loss: 90, take_profits: [120], amount: 100, leverage: 5 });
    expect(res.status, res.text).toBe(200);
    const ann = memberPos('ann');
    bybitClosedPnl[ANN_KEY] = [
      { symbol: 'ETHUSDT', orderId: 'CL-2', side: 'Sell', qty: String(ann.qty), closedPnl: '7.75', avgEntryPrice: '100', avgExitPrice: '102', updatedTime: Date.now() },
    ];
    await checkMemberPositions(env);
    const annClosed = memberPos('ann');
    expect(annClosed).toMatchObject({ status: 'closed', qty: 0, close_reason: 'closed_on_exchange' });
    expect(Number(annClosed.realized_pnl)).toBeCloseTo(7.75, 8);
    const annLog = JSON.parse(annClosed.log) as Array<Record<string, any>>;
    expect(annLog.some((e) => e.type === 'venue_closed' && String(e.message).includes('Bybit closed PnL 7.75 USDT'))).toBe(true);
    expect(bybitCalls.some((c) => c.key === OWNER_KEY && c.path === '/v5/position/closed-pnl')).toBe(false);
    expect(allSigOk()).toBe(true);
  });

  it('books Bybit funding to the live position once, paid or received, and ignores other symbols', async () => {
    await enableLive();
    await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    const pos = ownerPos();
    const before = Number(pos.realized_pnl);
    const now = Date.now();
    bybitFunding[OWNER_KEY] = [
      { id: 'F1', symbol: 'BTCUSDT', funding: '-0.5', transactionTime: now, currency: 'USDT' },
      { id: 'F1', symbol: 'BTCUSDT', funding: '-0.5', transactionTime: now, currency: 'USDT' }, // duplicate record
      { id: 'F2', symbol: 'XRPUSDT', funding: '2', transactionTime: now, currency: 'USDT' }, // not a desk trade
      { id: 'F3', symbol: 'BTCUSDT', funding: '0', transactionTime: now, currency: 'USDT' }, // zero: ignored
    ];
    await checkPositions(env, await loadSettings(env));
    const paid = ownerPos(pos.id);
    expect(Number(paid.realized_pnl)).toBeCloseTo(before - 0.5, 8);
    const events = raw.prepare(`SELECT * FROM events WHERE position_id = ? AND type = 'funding' ORDER BY id`).all(pos.id) as Array<Record<string, any>>;
    expect(events).toHaveLength(1);
    expect(Number(events[0].pnl)).toBeCloseTo(-0.5, 8);
    expect(String(events[0].message)).toBe('Funding paid: 0.5 USDT on BTC (BTCUSDT).');
    const logCall = callsTo('/v5/account/transaction-log')[0];
    expect(logCall).toMatchObject({ key: OWNER_KEY, sigOk: true });
    expect(logCall.params).toMatchObject({ accountType: 'UNIFIED', category: 'linear', type: 'SETTLEMENT', limit: '50' });

    // Same records again: the saved id list stops a second booking.
    await checkPositions(env, await loadSettings(env));
    expect(Number(ownerPos(pos.id).realized_pnl)).toBeCloseTo(before - 0.5, 8);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM events WHERE position_id = ? AND type = 'funding'`).get(pos.id)).toMatchObject({ n: 1 });

    // A new settlement (received) is booked on the next run.
    bybitFunding[OWNER_KEY].push({ id: 'F4', symbol: 'BTCUSDT', funding: '0.25', transactionTime: Date.now(), currency: 'USDT' });
    await checkPositions(env, await loadSettings(env));
    expect(Number(ownerPos(pos.id).realized_pnl)).toBeCloseTo(before - 0.25, 8);
    const after = raw.prepare(`SELECT * FROM events WHERE position_id = ? AND type = 'funding' ORDER BY id`).all(pos.id) as Array<Record<string, any>>;
    expect(after).toHaveLength(2);
    expect(String(after[1].message)).toBe('Funding received: 0.25 USDT on BTC (BTCUSDT).');
  });

  it('keeps funding booked after a live position closes (no open rows left)', async () => {
    await enableLive();
    await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 });
    const pos = ownerPos();
    const before = Number(pos.realized_pnl);
    // Close the position on the desk directly (as if an exit had been processed), with a recent closed_at.
    raw.prepare(`UPDATE positions SET status = 'closed', qty = 0, filled_at = ?, closed_at = ?, close_reason = 'manual' WHERE id = ?`).run(iso(-5), new Date().toISOString(), pos.id);
    bybitFunding[OWNER_KEY] = [{ id: 'CLOSED-F1', symbol: 'BTCUSDT', funding: '-0.2', transactionTime: Date.now() - 500, currency: 'USDT' }];
    await checkPositions(env, await loadSettings(env)); // rows.length === 0 on this run
    expect(Number(ownerPos(pos.id).realized_pnl)).toBeCloseTo(before - 0.2, 8);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM events WHERE position_id = ? AND type = 'funding'`).get(pos.id)).toMatchObject({ n: 1 });
  });

  it('gives the AI trader Bybit perpetual facts on a live Bybit entry', async () => {
    await enableLive();
    addSignal(1, { stop: 95, tps: [110, 120] });
    bybitHourly.BTCUSDT = Array.from({ length: 30 }, (_, i) => [Date.now() - (29 - i) * 3_600_000, '100', '104', '96', String(98 + (i % 5))]);
    const settings = await loadSettings(env);
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    const pos = ownerPos();
    expect(pos).toMatchObject({ mode: 'live', status: 'open', price_source: 'bybit', symbol: 'BTCUSDT', leverage_used: 18, exchange_order_id: 'BY-1' });
    expect(callsTo('/v5/order/create')[0].params).toMatchObject({ symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market' });
    expect(aiPrompts.length).toBeGreaterThanOrEqual(2);
    expect(aiPrompts[0]).toContain('Bybit USDT perpetual account');
    expect(aiPrompts[0]).toContain('Bybit market facts at price 100');
    expect(aiPrompts[0]).toContain('sent to Bybit');
    expect(aiPrompts[0]).not.toContain('Kraken spot margin');
    expect(aiPrompts[1]).toContain('RE-CHECK PASS');
    expect(aiPrompts[1]).toContain('Bybit market facts');
    expect(allSigOk()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Member desks: own keys on a Bybit site
// ---------------------------------------------------------------------------

describe('Bybit live trading (members, own keys)', () => {
  const giveKeys = async (user: string, apiKey: string, apiSecret: string) => call(user, '/api/keys', { action: 'exchange_save', apiKey, apiSecret });

  it('checks keys with a balance read, stores them for Bybit, and gates live on own keys', async () => {
    await join('ann');
    const st0 = await call('ann', '/api/state');
    expect(st0.data.exchange).toMatchObject({ name: 'Bybit', venue: 'bybit', kind: 'perp', configured: false, canTrade: false, missing: ['your Bybit API key and secret'] });
    expect(st0.data.settings.mode).toBe('paper');

    const bad = await giveKeys('ann', 'wrong-bybit-key-000', 'wrong-bybit-secret-0123456789');
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain('Bybit did not accept these keys');
    expect(bad.data.error).toContain('Contract');
    expect((await call('ann', '/api/state')).data.keys.exchange).toBeNull();

    const good = await giveKeys('ann', ANN_KEY, ANN_SECRET);
    expect(good.status, good.text).toBe(200);
    expect(good.data.message).toContain('Bybit keys checked and saved');
    expect(good.data.state.keys.exchange).toEqual({ configured: true, hint: '••••1234' });
    expect(good.data.state.exchange).toMatchObject({ name: 'Bybit', venue: 'bybit', kind: 'perp', configured: true, canTrade: true, apiKeyHint: '••••1234', cash: { USDT: 500 } });
    expect(good.data.state.liveAvailable).toBe(true);
    // Stored row is tied to the venue and holds no plaintext key.
    const row = raw.prepare(`SELECT venue, api_key_enc, api_secret_enc, key_hint FROM user_exchange WHERE user_id = 'ann'`).get() as Record<string, string>;
    expect(row.venue).toBe('bybit');
    expect(row.key_hint).toBe('••••1234');
    expect(row.api_key_enc).not.toContain(ANN_KEY);
    expect(row.api_secret_enc).not.toContain(ANN_SECRET);

    const noConfirm = await call('ann', '/api/live/enable', { confirmTradeOnly: false });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.data.error).toContain('your Bybit API keys are trade-only');
    const enabled = await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    expect(enabled.status, enabled.text).toBe(200);
    expect(enabled.data.message).toBe('Live trading is on. Trades go to your own Bybit account.');
    expect(enabled.data.state.settings.mode).toBe('live');
    expect(callsTo('/v5/account/wallet-balance').some((c) => c.key === ANN_KEY)).toBe(true);

    // A manual live trade goes only to Ann's own Bybit key.
    bybitCalls = [];
    const res = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100, leverage: 4 });
    expect(res.status, res.text).toBe(200);
    expect(callsTo('/v5/position/list').every((c) => c.key === ANN_KEY)).toBe(true);
    expect(callsTo('/v5/position/set-leverage')[0]).toMatchObject({ key: ANN_KEY, params: { buyLeverage: '4', sellLeverage: '4' } });
    expect(callsTo('/v5/order/create')[0]).toMatchObject({ key: ANN_KEY, params: { symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', reduceOnly: false } });
    expect(bybitCalls.some((c) => c.key === OWNER_KEY)).toBe(false);
    const pos = memberPos('ann');
    expect(pos).toMatchObject({ mode: 'live', status: 'open', price_source: 'bybit', symbol: 'BTCUSDT', leverage_used: 4, exchange_order_id: 'BY-1' });
    expect(String(pos.note)).toContain('Member market Buy BTC (4x long (Bybit perpetual))');
    expect(allSigOk()).toBe(true);

    // Keys saved for another venue are ignored: the desk falls back to paper, live is off.
    raw.prepare(`UPDATE user_exchange SET venue = 'kraken' WHERE user_id = 'ann'`).run();
    await call('ann', '/api/live/disable', {});
    const st = await call('ann', '/api/state');
    expect(st.data.keys.exchange).toBeNull();
    expect(st.data.liveAvailable).toBe(false);
    expect(st.data.exchange).toMatchObject({ name: 'Bybit', venue: 'bybit', configured: false, canTrade: false });
    const blocked = await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    expect(blocked.status).toBe(400);
    expect(blocked.data.error).toContain('Add your own Bybit API key and secret');
  });

  it('copies a short to a live member as a Bybit perpetual, keeps the paper member on Kraken rules, mirrors the exit and books funding', async () => {
    await join('ann');
    await join('bob');
    expect((await giveKeys('ann', ANN_KEY, ANN_SECRET)).status).toBe(200);
    expect((await call('ann', '/api/live/enable', { confirmTradeOnly: true })).status).toBe(200);
    bybitCalls = [];

    // SOL short: Kraken SOL/USD has no spot margin (the paper member is skipped), but Bybit lists SOLUSDT.
    addSignal(1, { pair: 'SOL', direction: 'short', stop: 10.5, tps: [9, 8] });
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followForMembers(env, mapSignal(row), { text: 'SOL short', postedAt: iso(0) }, makePriceContext(env));

    // Live member: Bybit perpetual Sell at 18x (stop 0.5 away, 0.9 * 10 / 0.5 = 18x), own key, base quantity.
    const ann = memberPos('ann');
    expect(ann).toMatchObject({ mode: 'live', status: 'open', direction: 'short', price_source: 'bybit', symbol: 'SOLUSDT', leverage_used: 18, entry_price: 10, exchange_order_id: 'BY-1' });
    // Member defaults: 35% of 500 = 175 margin, risk cap 2.5% = 12.5 -> qty 25 (25 * 0.5 risk), notional 250.
    expect(ann.qty).toBeCloseTo(25, 8);
    expect(ann.notional).toBeCloseTo(250, 6);
    expect(ann.risk_amount).toBeCloseTo(12.5, 6);
    expect(String(ann.note)).toContain('LIVE Bybit market SELL');
    const create = callsTo('/v5/order/create')[0];
    expect(create).toMatchObject({ key: ANN_KEY, sigOk: true, params: { symbol: 'SOLUSDT', side: 'Sell', orderType: 'Market', reduceOnly: false } });
    expect(Number(create.params.qty)).toBeCloseTo(25, 8);
    expect(callsTo('/v5/position/set-leverage')[0]).toMatchObject({ key: ANN_KEY, params: { symbol: 'SOLUSDT', buyLeverage: '18', sellLeverage: '18' } });
    expect(bybitCalls.some((c) => c.key === OWNER_KEY)).toBe(false);
    expect(raw.prepare(`SELECT status, note FROM member_signals WHERE user_id = 'ann' AND signal_id = 1`).get()).toMatchObject({ status: 'followed', note: `Live position #${ann.id}` });
    // Shared AI call ran on the Kraken signal data; the member copy is a Bybit order.
    expect(aiPrompts.length).toBeGreaterThanOrEqual(2);

    // Paper member: Kraken SOL/USD has no margin -> short skipped, no order, no Bybit call.
    const bobSig = raw.prepare(`SELECT status FROM member_signals WHERE user_id = 'bob' AND signal_id = 1`).get() as { status: string };
    expect(bobSig.status).toBe('skipped_spot_short');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = 'bob'`).get()).toMatchObject({ n: 0 });
    // Two orders on Ann's key: the entry, then the exchange-side protective stop (Buy stop above the market).
    expect(callsTo('/v5/order/create')).toHaveLength(2);
    const annStop = callsTo('/v5/order/create')[1];
    expect(annStop).toMatchObject({
      key: ANN_KEY,
      sigOk: true,
      params: { symbol: 'SOLUSDT', side: 'Buy', orderType: 'Market', reduceOnly: true, closeOnTrigger: true, triggerBy: 'LastPrice', triggerDirection: 1, triggerPrice: '10.5' },
    });
    expect(Number(annStop.params.qty)).toBeCloseTo(25, 8);

    // Stop hit: the desk queues a mirrored exit; Bybit shows a smaller live size, so the reduce-only
    // Buy is capped at the live position size (20) with Ann's own key.
    bybitPositions[ANN_KEY] = { SOLUSDT: { size: 20, side: 'Sell' } };
    raw.prepare(`UPDATE member_positions SET filled_at = ?, last_checked_at = ? WHERE id = ?`).run(iso(-3), iso(-2), ann.id);
    bybitKlines1m.SOLUSDT = [[Date.now() - 60_000, '10', '11', '9.9', '10.6']]; // high 11 hits the stop at 10.5
    await checkMemberPositions(env);
    const closed = memberPos('ann');
    expect(closed).toMatchObject({ status: 'closed', close_reason: 'stop_loss' });
    const exit = callsTo('/v5/order/create').at(-1)!;
    expect(exit).toMatchObject({ key: ANN_KEY, sigOk: true, params: { symbol: 'SOLUSDT', side: 'Buy', orderType: 'Market', reduceOnly: true, qty: '20' } });
    expect(JSON.stringify(closed.log)).toContain('Bybit market BUY sent (stop loss)');
    expect(callsTo('/v5/position/list').some((c) => c.key === ANN_KEY && c.params.symbol === 'SOLUSDT')).toBe(true);

    // Funding: a settlement while the position was open is booked to the closed position once.
    const before = Number(memberPos('ann').realized_pnl);
    bybitFunding[ANN_KEY] = [
      { id: 'MF1', symbol: 'SOLUSDT', funding: '0.25', transactionTime: Date.parse(closed.closed_at) - 1000, currency: 'USDT' },
      { id: 'MF2', symbol: 'DOGEUSDT', funding: '9', transactionTime: Date.parse(closed.closed_at) - 1000, currency: 'USDT' },
    ];
    await checkMemberPositions(env); // no open rows: funding still runs
    const booked = memberPos('ann');
    expect(Number(booked.realized_pnl)).toBeCloseTo(before + 0.25, 8);
    const log = JSON.parse(booked.log) as Array<Record<string, any>>;
    const fundingEntries = log.filter((e) => e.type === 'funding');
    expect(fundingEntries).toHaveLength(1);
    expect(Number(fundingEntries[0].pnl)).toBeCloseTo(0.25, 8);
    expect(String(fundingEntries[0].message)).toBe('Funding received: 0.25 USDT on SOL (SOLUSDT).');
    expect(callsTo('/v5/account/transaction-log').every((c) => c.key === ANN_KEY)).toBe(true);

    // Same settlement again: not booked twice.
    await checkMemberPositions(env);
    expect(Number(memberPos('ann').realized_pnl)).toBeCloseTo(before + 0.25, 8);
    expect((JSON.parse(memberPos('ann').log) as Array<Record<string, any>>).filter((e) => e.type === 'funding')).toHaveLength(1);
    expect(allSigOk()).toBe(true);
  });

  it('mirrors a manual live close on Bybit with a reduce-only order and the member key', async () => {
    await join('ann');
    expect((await giveKeys('ann', ANN_KEY, ANN_SECRET)).status).toBe(200);
    expect((await call('ann', '/api/live/enable', { confirmTradeOnly: true })).status).toBe(200);
    const res = await call('ann', '/api/trade', { coin: 'ETH', side: 'buy', stop_loss: 90, take_profits: [120], amount: 100, leverage: 5 });
    expect(res.status, res.text).toBe(200);
    const pos = memberPos('ann');
    bybitPositions[ANN_KEY] = { ETHUSDT: { size: pos.qty, side: 'Buy' } };
    bybitTickers.ETHUSDT = { last: '110' };
    bybitCalls = [];
    const closed = await call('ann', `/api/positions/${pos.id}/close`, { percent: 100 });
    expect(closed.status, closed.text).toBe(200);
    const closeCall = callsTo('/v5/order/create').at(-1)!;
    expect(closeCall).toMatchObject({ key: ANN_KEY, params: { symbol: 'ETHUSDT', side: 'Sell', orderType: 'Market', reduceOnly: true } });
    expect(Number(closeCall.params.qty)).toBeCloseTo(pos.qty, 8);
    const after = memberPos('ann');
    expect(after).toMatchObject({ status: 'closed', close_reason: 'manual' });
    expect(JSON.stringify(after.log)).toContain('Bybit order sent.');
    expect(bybitCalls.some((c) => c.key === OWNER_KEY)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Prompts: Bybit wording, Kraken wording unchanged by default
// ---------------------------------------------------------------------------

describe('AI prompts for perpetuals', () => {
  const baseBrief = {
    postText: 'BTC long',
    pair: 'BTC',
    symbol: 'BTCUSDT',
    venue: 'bybit' as const,
    mode: 'live' as const,
    direction: 'long' as const,
    leverage: 18,
    signalEntryType: 'market',
    signalEntry: null,
    stopLoss: 95,
    takeProfits: [120],
    droppedTakeProfits: 0,
    stopPct: 5,
    firstTargetPct: 20,
    rewardRisk: 4,
    positionSizePct: 100,
    feePct: 0.16,
    freeCash: 1000,
    orderNotional: 1000,
    orderQty: 10,
    openPositions: [],
    review: null,
    market: { price: 100, change1hPct: 1, change24hPct: 5, high24h: 105, low24h: 95, rangePosPct: 50, candles: 30 },
    ownerRules: null,
  };

  it('describes Bybit perpetuals to the trader AI and keeps Kraken prompts by default', () => {
    const bybit = buildExecPrompt(baseBrief);
    expect(bybit).toContain('Bybit USDT perpetual account');
    expect(bybit).toContain('LIVE (real Bybit order)');
    expect(bybit).toContain('Bybit market facts at price 100');
    expect(bybit).toContain('sent to Bybit');
    expect(bybit).toContain('USDT perpetual, 1x to 20x');
    expect(bybit).not.toContain('Kraken');

    const krakenLive = buildExecPrompt({ ...baseBrief, venue: 'kraken', symbol: 'XBTUSD', mode: 'live' });
    expect(krakenLive).toContain('Kraken spot account (cash or spot margin)');
    expect(krakenLive).toContain('LIVE (real Kraken order)');
    expect(krakenLive).toContain('Kraken market facts at price 100');
    expect(krakenLive).toContain('sent to Kraken');
    expect(krakenLive).not.toContain('Bybit');

    // Paper mode must not claim that an order is sent to an exchange.
    const krakenPaper = buildExecPrompt({ ...baseBrief, venue: 'kraken', symbol: 'XBTUSD', mode: 'paper' });
    expect(krakenPaper).toContain('in paper mode');
    expect(krakenPaper).toContain('PAPER (simulated with paper cash)');
    expect(krakenPaper).toContain('paper mode: 55.56 paper cash tied');
    expect(krakenPaper).toContain('nothing is sent to an exchange');
    expect(krakenPaper).not.toContain('sent to Kraken');
    expect(krakenPaper).not.toContain('Bybit');
  });

  it('describes Bybit perpetuals to the fill rescue AI and keeps Kraken wording by default', () => {
    const fill = {
      trigger: 'live_buy_failed' as const,
      mode: 'live' as const,
      venue: 'bybit' as const,
      pair: 'BTC',
      symbol: 'BTCUSDT',
      postText: 'BTC long',
      entryType: 'market',
      limitPrice: null,
      stopLoss: 95,
      takeProfits: [120],
      marketPrice: 100,
      freeCash: 1000,
      problem: 'Bybit rejected the market buy: Bybit: ab not enough for new order (code 110007)',
      ageMinutes: 1,
      waits: 0,
      canMarket: true,
    };
    const bybit = buildFillPrompt(fill, LIVE_FILL_ACTIONS);
    expect(bybit).toContain('Bybit USDT perpetual Telegram signal follower');
    expect(bybit).toContain('Current Bybit market price: 100');
    expect(bybit).toContain('"retry": send the Bybit market order again now');
    expect(bybit).not.toContain('Kraken');

    const kraken = buildFillPrompt({ ...fill, venue: undefined, symbol: 'XBTUSD', problem: 'Kraken rejected the market buy: EOrder:Insufficient funds' }, LIVE_FILL_ACTIONS);
    expect(kraken).toContain('Kraken spot Telegram signal follower (cash and spot margin)');
    expect(kraken).toContain('Current Kraken market price: 100');
    expect(kraken).toContain('"retry": send the Kraken market order again now');
    expect(kraken).not.toContain('Bybit');
  });
});
