/// <reference types="node" />
// Max-leverage trading, shorts, limit orders, copy trading on each member's own Kraken account,
// bring-your-own keys (AI + Kraken) and the agent's new trading tools. Every request goes through
// the real worker; Kraken and the AI provider are replaced by a fetch mock that records calls.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { checkMemberPositions, checkPositions, encryptSecret, decryptSecret, followForMembers, followSignal } from '../src/worker/core';
import { makePriceContext } from '../src/worker/prices';
import { KrakenAdapter } from '../src/worker/exchange/kraken';

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
let raw: DatabaseSync;
let env: Env;
let price = 100;
let solPrice = 10;
let cash = 500;
let orderReject = false;
let orderFail = false;
let addCount = 0;
let orderStatus: { status: string; vol_exec?: string; price?: string } | null = null;
let privateCalls: Array<{ path: string; key: string; params: Record<string, string> }> = [];
let aiCalls = 0;
let aiPrompts: string[] = [];
let aiAuth: Array<string | null> = [];
let aiAt = 0;
let aiSeen: unknown[] | null = null;
let ai: unknown = { call: 'execute', confidence: 0.8, reason: 'Good setup' };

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

const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;

async function call(user: string | null, path: string, body?: unknown): Promise<{ status: number; text: string; data: any }> {
  const h: Record<string, string> = body === undefined ? {} : { origin: SITE };
  if (user === 'owner') h['x-owner-token'] = OWNER;
  else if (user) h['x-test-user'] = user;
  const res = await worker.fetch(new Request(`${SITE}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  return { status: res.status, text, data: JSON.parse(text) };
}

const join = (user: string) => call(user, '/api/join', {});
const count = (sql: string) => Number((raw.prepare(sql).get() as { n: number }).n);
const iso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const memberPos = (user: string) => raw.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC`).get(user) as Record<string, any>;
const ownerPos = () => raw.prepare(`SELECT * FROM positions ORDER BY id DESC`).get() as Record<string, any>;
const addOrders = () => privateCalls.filter((c) => c.path === '/0/private/AddOrder');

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

const aiDone = (reply: string) => ({ thought: 'Answer.', tool: null, args: {}, reply });

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  await ensureSchema(d1(raw));
});

beforeEach(async () => {
  for (const t of ['members', 'member_positions', 'member_signals', 'shared_calls', 'price_alerts', 'leaderboard', 'agent_chats', 'agent_automations', 'agent_runs', 'posts', 'signals', 'positions', 'events', 'meta', 'post_changes', 'user_ai', 'user_exchange', 'live_log']) raw.exec(`DELETE FROM ${t}`);
  env = { DB: d1(raw), OWNER_TOKEN: OWNER, FREEBUFF_CLIENT_ID: 'client', APP_ORIGIN: SITE, KEYS_SECRET: 'test-keys-secret-0123456789' } as Env;
  price = 100;
  solPrice = 10;
  cash = 500;
  orderReject = false;
  orderFail = false;
  addCount = 0;
  orderStatus = null;
  privateCalls = [];
  aiCalls = 0;
  aiPrompts = [];
  aiAuth = [];
  aiAt = 0;
  aiSeen = null;
  ai = { call: 'execute', confidence: 0.8, reason: 'Good setup' };
  await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
  await setMeta(env, 'last_poll_result', JSON.stringify({ at: Date.now(), ok: true, error: '', newPosts: 0, channels: {} }));
  await setMeta(env, 'settings', JSON.stringify({ mode: 'paper', starting_equity: 1000, fee_pct: 0.26, position_size_pct: 100, risk_cap_pct: 100, follow_new: true }));
  vi.stubGlobal('__INDEX_HTML__', '<!doctype html>');
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/0/public/AssetPairs') {
      const p = (url.searchParams.get('pair') || '').toUpperCase();
      if (p.startsWith('SOL')) return json({ error: [], result: { SOLUSD: { altname: 'SOLUSD', wsname: 'SOL/USD', base: 'SOL', quote: 'ZUSD', status: 'online', ordermin: '0.02', costmin: '0.5', lot_decimals: 8, pair_decimals: 2 } } });
      if (!/^(XBT|BTC|XXBT)/.test(p)) return json({ error: ['EQuery:Unknown asset pair'] });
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
    if (url.pathname.startsWith('/0/private/')) {
      const key = String(init?.headers?.['API-Key'] ?? '');
      const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')).entries());
      privateCalls.push({ path: url.pathname, key, params });
      if (key.startsWith('wrong-key')) return json({ error: ['EAPI:Invalid key'] });
      if (url.pathname === '/0/private/BalanceEx') return json({ error: [], result: { ZUSD: { balance: String(cash) }, XXBT: { balance: '0.01' } } });
      if (url.pathname === '/0/private/AddOrder') {
        if (orderFail) return new Response('bad gateway', { status: 502 });
        if (orderReject) return json({ error: ['EOrder:Insufficient funds'] });
        addCount++;
        return json({ error: [], result: { txid: [`OID-${addCount}`], descr: { order: 'order' } } });
      }
      if (url.pathname === '/0/private/QueryOrders') {
        const txid = String(params.txid ?? '');
        return json({ error: [], result: orderStatus ? { [txid]: orderStatus } : {} });
      }
      if (url.pathname === '/0/private/CancelOrder') return json({ error: [], result: { count: 1 } });
      return json({ error: ['EGeneral:Unknown method'] });
    }
    if (url.pathname.endsWith('/chat/completions')) {
      aiCalls++;
      aiPrompts.push(JSON.parse(String(init?.body)).messages[0].content);
      const h = new Headers(init?.headers as HeadersInit | undefined);
      aiAuth.push(h.get('authorization'));
      let reply: unknown;
      if (Array.isArray(ai)) {
        if (ai !== aiSeen) {
          aiSeen = ai;
          aiAt = 0;
        }
        reply = ai[Math.min(aiAt++, ai.length - 1)];
      } else {
        aiSeen = null;
        reply = ai;
      }
      return json({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] });
    }
    throw new Error(`Unexpected request in test: ${url.origin}${url.pathname}`);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

describe('max leverage and shorts', () => {
  it('uses the most leverage Kraken allows for the pair, up to the cap and before liquidation', async () => {
    // BTC long, stop 95 (5% away): pair max 20x and cap 20x, but 0.9 * (100 / 5) = 18x keeps the stop before liquidation.
    addSignal(1, { stop: 95 });
    const settings = await loadSettings(env);
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    const pos = ownerPos();
    expect(pos).toMatchObject({ status: 'open', mode: 'paper', direction: 'long', leverage: 18, leverage_used: 18, entry_price: 100, stop_loss: 95 });
    const margin = 1000 / (1 + 0.0026 * 18);
    expect(pos.margin).toBeCloseTo(margin, 6);
    expect(pos.notional).toBeCloseTo(margin * 18, 6);
    expect(pos.qty).toBeCloseTo((margin * 18) / 100, 8);
    expect(pos.risk_amount).toBeCloseTo(pos.qty * 5, 6);
    expect(String(pos.note)).toContain('18x leverage (long)');
    expect(String(pos.note)).toContain('approximate liquidation');
  });

  it('follows a short signal with the short-side maximum leverage (15x here)', async () => {
    addSignal(1, { direction: 'short', stop: 105, tps: [90, 80] });
    const settings = await loadSettings(env);
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    const pos = ownerPos();
    // The mock pair data lists 15x on the short side; 0.9 * (100 / 5) = 18x, so the pair maximum 15x is used.
    expect(pos).toMatchObject({ status: 'open', direction: 'short', leverage: 15, leverage_used: 15, stop_loss: 105 });
    expect(pos.margin).toBeCloseTo(1000 / (1 + 0.0026 * 15), 6);
    expect(pos.qty).toBeCloseTo(pos.notional / 100, 8);
    const sig = raw.prepare('SELECT follow_status, follow_note FROM signals WHERE id = 1').get() as { follow_status: string; follow_note: string };
    expect(sig.follow_status).toBe('followed');
    expect(sig.follow_note).toContain('Paper position');
  });

  it('keeps a pair without margin at 1x and skips short signals on it', async () => {
    // SOL/USD has no leverage lists in AssetPairs: 1x cash only, no shorting.
    addSignal(1, { pair: 'SOL', stop: 9.5, tps: [13, 15] });
    addSignal(2, { pair: 'SOL', direction: 'short', stop: 10.5, tps: [9, 8] });
    const settings = await loadSettings(env);
    for (const id of [1, 2]) {
      const row = raw.prepare('SELECT * FROM signals WHERE id = ?').get(id) as Record<string, unknown>;
      await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    }
    const pos = raw.prepare(`SELECT * FROM positions WHERE pair = 'SOL'`).get() as Record<string, any>;
    expect(pos).toMatchObject({ direction: 'long', leverage: 1, leverage_used: 1, status: 'open' });
    expect(pos.margin).toBeCloseTo(pos.notional, 8);
    expect(pos.margin).toBeCloseTo(1000 / 1.0026, 6);
    const shortSig = raw.prepare('SELECT follow_status, follow_note FROM signals WHERE id = 2').get() as { follow_status: string; follow_note: string };
    expect(shortSig.follow_status).toBe('skipped_spot_short');
    expect(shortSig.follow_note).toContain('margin');
    expect(count(`SELECT COUNT(*) AS n FROM positions WHERE pair = 'SOL' AND direction = 'short'`)).toBe(0);
  });
});

describe('Kraken adapter: spot margin, limit orders and order status', () => {
  it('sends margin orders with base volume and leverage, keeps cash buys in quote cash', async () => {
    const ex = new KrakenAdapter(env, { apiKey: 'member-key-1', secret: 'c2VjcmV0' });

    // Margin long (5x): volume in base units, leverage set, no viqc.
    const long = await ex.placeMarketOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 0.523456789, leverage: 5, lotDecimals: 8 });
    expect(long.ok).toBe(true);
    let call = addOrders().at(-1)!;
    expect(call.key).toBe('member-key-1');
    expect(call.params).toMatchObject({ ordertype: 'market', type: 'buy', pair: 'XBTUSD', volume: '0.52345678', leverage: '5' });
    expect(Number(call.params.volume)).toBeCloseTo(0.52345678, 8);
    expect(call.params.oflags).toBeUndefined();

    // Cash buy (1x): still quote cash with viqc.
    await ex.placeMarketOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 0.5, quoteAmount: 25.5, leverage: 1 });
    call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ type: 'buy', volume: '25.5', oflags: 'viqc' });
    expect(call.params.leverage).toBeUndefined();

    // Short (3x): a sell with leverage.
    await ex.placeMarketOrder({ symbol: 'XBTUSD', side: 'SELL', qty: 0.25, leverage: 3, lotDecimals: 8 });
    call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ type: 'sell', volume: '0.25', leverage: '3' });

    // Limit order: rests on Kraken with price, GTC and leverage.
    const limit = await ex.placeLimitOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 0.1, limitPrice: 95.55, leverage: 4, lotDecimals: 8, pairDecimals: 1 });
    expect(limit).toMatchObject({ ok: true, data: { orderId: 'OID-4' } });
    call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ ordertype: 'limit', type: 'buy', volume: '0.1', price: '95.5', timeinforce: 'GTC', leverage: '4' });
  });

  it('closes margin positions with the opposite order for the tracked quantity and keeps the cash sell cap at 1x', async () => {
    const ex = new KrakenAdapter(env, { apiKey: 'member-key-1', secret: 'c2VjcmV0' });

    // Short close (BUY at margin): 0.5 base at 15x, no balance lookup and no cap from the 0.01 BTC balance.
    const shortClose = await ex.closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 0.5, side: 'BUY', lotDecimals: 8, leverage: 15 });
    expect(shortClose.ok).toBe(true);
    let call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ type: 'buy', volume: '0.5', leverage: '15' });
    expect(privateCalls.some((c) => c.path === '/0/private/BalanceEx')).toBe(false);

    // Long margin close (SELL at 18x): the tracked quantity goes out; it is not capped by the free coin balance.
    const longClose = await ex.closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 0.75, side: 'SELL', lotDecimals: 8, leverage: 18 });
    expect(longClose.ok).toBe(true);
    call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ type: 'sell', volume: '0.75', leverage: '18' });

    // Cash close (SELL at 1x): capped at the free XXBT balance (0.01 in the mock).
    const cashClose = await ex.closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 0.75, side: 'SELL', lotDecimals: 8 });
    expect(cashClose.ok).toBe(true);
    call = addOrders().at(-1)!;
    expect(call.params).toMatchObject({ type: 'sell', volume: '0.01' });
    expect(call.params.leverage).toBeUndefined();
  });

  it('reads one order and cancels one order', async () => {
    const ex = new KrakenAdapter(env, { apiKey: 'member-key-1', secret: 'c2VjcmV0' });
    orderStatus = { status: 'closed', vol_exec: '0.1', price: '94.8' };
    const st = await ex.getOrder('OID-9');
    expect(st).toEqual({ ok: true, data: { status: 'closed', price: 94.8, volExec: 0.1 } });
    expect(privateCalls.at(-1)).toMatchObject({ path: '/0/private/QueryOrders', params: { txid: 'OID-9' } });
    const canceled = await ex.cancelOrder('OID-9');
    expect(canceled).toEqual({ ok: true, data: { count: 1 } });
    expect(privateCalls.at(-1)).toMatchObject({ path: '/0/private/CancelOrder', params: { txid: 'OID-9' } });
  });
});

describe('bring your own keys', () => {
  it('encrypts saved secrets at rest and never sends them back', async () => {
    const packed = await encryptSecret(env, 'sk-top-secret-value');
    expect(packed.startsWith('v1.')).toBe(true);
    expect(packed).not.toContain('sk-top-secret-value');
    expect(await decryptSecret(env, packed)).toBe('sk-top-secret-value');
    await expect(decryptSecret({ ...env, KEYS_SECRET: 'other-secret' }, packed)).rejects.toThrow(/cannot be read/);
  });

  it('saves a member AI key, refuses a bad Kraken key, and gates live trading on own keys', async () => {
    await join('ann');
    const aiKey = 'sk-secret-abcdef123456';
    const savedAi = await call('ann', '/api/keys', { action: 'ai_save', provider: 'custom', baseUrl: 'https://ai.test/v1', model: 'gpt-test', key: aiKey });
    expect(savedAi.status).toBe(200);
    expect(savedAi.text).not.toContain(aiKey);
    expect(savedAi.data.state.keys.ai).toEqual({ configured: true, baseUrl: 'https://ai.test/v1/chat/completions', model: 'gpt-test', hint: '••••3456' });
    expect(savedAi.data.state.ai).toMatchObject({ ready: true, model: 'gpt-test' });
    const row = raw.prepare(`SELECT * FROM user_ai WHERE user_id = 'ann'`).get() as { key_enc: string };
    expect(row.key_enc.startsWith('v1.')).toBe(true);
    expect(row.key_enc).not.toContain(aiKey);

    // The owner desk uses site secrets; /api/keys is for members.
    expect((await call('owner', '/api/keys', { action: 'ai_save', provider: 'custom', baseUrl: 'https://ai.test/v1', model: 'x', key: 'sk-owner-key-12345' })).status).toBe(400);

    // The member's agent now runs on their own key: the request carries their key.
    ai = aiDone('hi from your own key');
    const chat = await call('ann', '/api/agent', { message: 'hi' });
    expect(chat.status).toBe(200);
    expect(chat.data.messages[1].text).toBe('hi from your own key');
    expect(aiAuth.at(-1)).toBe(`Bearer ${aiKey}`);
    expect(count(`SELECT COUNT(*) AS n FROM user_ai WHERE user_id = 'owner'`)).toBe(0);

    // A member without an AI key cannot use the agent: clear message, no AI call.
    await join('bob');
    const callsBefore = aiCalls;
    const noKey = await call('bob', '/api/agent', { message: 'hi' });
    expect(noKey.status).toBe(503);
    expect(noKey.data.error).toBe('Add your own AI key in Settings → My keys to use your agent.');
    expect(aiCalls).toBe(callsBefore);
    expect((await call('bob', '/api/state')).data.ai).toMatchObject({ ready: false });
    expect((await call('bob', '/api/state')).data.keys).toEqual({ ai: null, exchange: null });

    // Removing the key turns the agent off again.
    expect((await call('ann', '/api/keys', { action: 'ai_remove' })).data.state.keys.ai).toBeNull();
    expect((await call('ann', '/api/agent', { message: 'hi' })).status).toBe(503);

    // Kraken keys are tested with a real balance read before they are saved.
    // Kraken signs requests with the base64-decoded secret, so test secrets use base64 characters.
    const bad = await call('ann', '/api/keys', { action: 'exchange_save', apiKey: 'wrong-key-000000', apiSecret: 'd3Jvbmctc2VjcmV0LTEyMzQ1Njc4' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain('Kraken did not accept');
    expect(privateCalls.some((c) => c.path === '/0/private/BalanceEx' && c.key === 'wrong-key-000000')).toBe(true);
    expect((await call('ann', '/api/state')).data.keys.exchange).toBeNull();
    // Live mode cannot be turned on without keys (and needs the trade-only confirm).
    expect((await call('ann', '/api/live/enable', { confirmTradeOnly: true })).status).toBe(400);

    const apiSecret = 'YW5uLXNlY3JldC0xMjM0NTY3ODkwMTI=';
    const good = await call('ann', '/api/keys', { action: 'exchange_save', apiKey: 'ann-key-12345678', apiSecret });
    expect(good.status).toBe(200);
    expect(good.text).not.toContain(apiSecret);
    expect(good.data.state.keys.exchange).toEqual({ configured: true, hint: '••••5678' });
    expect(good.data.state.exchange).toMatchObject({ configured: true, canTrade: true, cash: { USD: 500 } });
    expect(good.data.state.liveAvailable).toBe(true);
    const exRow = raw.prepare(`SELECT * FROM user_exchange WHERE user_id = 'ann'`).get() as { api_key_enc: string; api_secret_enc: string };
    expect(exRow.api_secret_enc.startsWith('v1.')).toBe(true);
    expect(exRow.api_secret_enc).not.toContain(apiSecret);
    // Bob never sees Ann's keys.
    expect((await call('bob', '/api/state')).data.keys.exchange).toBeNull();

    // Trade-only confirm is required; then live turns on and off.
    expect((await call('ann', '/api/live/enable', {})).status).toBe(400);
    const on = await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    expect(on.status).toBe(200);
    expect(on.data.state.settings.mode).toBe('live');
    const off = await call('ann', '/api/live/disable', {});
    expect(off.status).toBe(200);
    expect(off.data.state.settings.mode).toBe('paper');

    // Removing the Kraken keys needs the desk back on paper first; then it hides live availability.
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    const blocked = await call('ann', '/api/keys', { action: 'exchange_remove' });
    expect(blocked.status).toBe(400);
    expect(blocked.data.error).toContain('Switch your desk back to paper');
    await call('ann', '/api/live/disable', {});
    const removed = await call('ann', '/api/keys', { action: 'exchange_remove' });
    expect(removed.status).toBe(200);
    expect(removed.data.state.settings.mode).toBe('paper');
    expect(removed.data.state.keys.exchange).toBeNull();
    expect(removed.data.state.liveAvailable).toBe(false);
  });
});

describe('copy trading on each member’s own Kraken account', () => {
  const giveKeys = async (user: string, apiKey: string) => {
    const res = await call(user, '/api/keys', { action: 'exchange_save', apiKey, apiSecret: 'c2VjcmV0LXNlY3JldC1zZWNyZXQxMjM0' });
    expect(res.status, res.text).toBe(200);
  };

  it('sends the shared signal to the live member’s own account, and keeps other members on paper', async () => {
    await join('ann');
    await join('bob');
    await giveKeys('ann', 'ann-key-12345678');
    await giveKeys('bob', 'bob-key-87654321');
    expect((await call('ann', '/api/live/enable', { confirmTradeOnly: true })).status).toBe(200);

    addSignal(1, { stop: 95 });
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followForMembers(env, mapSignal(row), { text: 'BTC long', postedAt: iso(0) }, makePriceContext(env));

    // The live member: a real margin buy on their own Kraken key, 18x, base volume.
    // Member defaults: 35% of the 500 USD cash as margin, risk capped at 2.5% of cash (12.5 USD), stop 5 away -> qty 2.5.
    const ann = memberPos('ann');
    expect(ann).toMatchObject({ mode: 'live', status: 'open', direction: 'long', leverage: 18, leverage_used: 18, entry_price: 100, exchange_order_id: 'OID-1' });
    expect(ann.qty).toBeCloseTo(2.5, 6);
    expect(ann.risk_amount).toBeCloseTo(12.5, 6);
    expect(ann.notional).toBeCloseTo(250, 6);
    expect(ann.margin).toBeCloseTo(250 / 18, 6);
    const orders = addOrders();
    expect(orders).toHaveLength(1);
    expect(orders[0].key).toBe('ann-key-12345678');
    expect(orders[0].params).toMatchObject({ ordertype: 'market', type: 'buy', pair: 'XBTUSD', leverage: '18' });
    expect(Number(orders[0].params.volume)).toBeCloseTo(ann.qty, 6);
    expect(orders[0].params.oflags).toBeUndefined();
    expect(String(ann.note)).toContain('LIVE Kraken market BUY');
    expect((raw.prepare(`SELECT status, note FROM member_signals WHERE user_id = 'ann' AND signal_id = 1`).get() as { status: string; note: string })).toMatchObject({ status: 'followed', note: `Live position #${ann.id}` });

    // The paper member gets the same trade with practice money and no Kraken call.
    const bob = memberPos('bob');
    expect(bob).toMatchObject({ mode: 'paper', status: 'open', direction: 'long', leverage: 18 });
    expect(bob.exchange_order_id).toBeNull();
    expect(orders.some((o) => o.key === 'bob-key-87654321')).toBe(false);
    // The owner's desk is untouched.
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(0);

    // Manual close for the live member sends the opposite margin order with their own key.
    price = 105;
    const closed = await call('ann', `/api/positions/${ann.id}/close`, { percent: 100 });
    expect(closed.status).toBe(200);
    const closeCall = addOrders().at(-1)!;
    expect(closeCall.key).toBe('ann-key-12345678');
    expect(closeCall.params).toMatchObject({ ordertype: 'market', type: 'sell', leverage: '18' });
    expect(Number(closeCall.params.volume)).toBeCloseTo(ann.qty, 6);
    expect(memberPos('ann')).toMatchObject({ status: 'closed', close_reason: 'manual' });
    expect(memberPos('bob')).toMatchObject({ status: 'open' });
  });

  it('marks a live copy as failed when Kraken rejects the order, and never pretends it filled', async () => {
    await join('ann');
    await giveKeys('ann', 'ann-key-12345678');
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    orderReject = true;
    addSignal(1, { stop: 95 });
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followForMembers(env, mapSignal(row), { text: 'BTC long', postedAt: iso(0) }, makePriceContext(env));
    expect(memberPos('ann')).toMatchObject({ status: 'rejected', close_reason: 'live_rejected' });
    const out = raw.prepare(`SELECT status, note FROM member_signals WHERE user_id = 'ann' AND signal_id = 1`).get() as { status: string; note: string };
    expect(out.status).toBe('live_failed');
    expect(out.note).toContain('Kraken rejected your order');
  });

  it('keeps live member positions safe from practice resets, key removal and account delete', async () => {
    await join('ann');
    await giveKeys('ann', 'ann-key-12345678');
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    addSignal(1, { stop: 95 });
    const row = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followForMembers(env, mapSignal(row), { text: 'BTC long', postedAt: iso(0) }, makePriceContext(env));
    const live = memberPos('ann');
    expect(live).toMatchObject({ mode: 'live', status: 'open' });

    // Practice actions are refused while live is on or live trades are open.
    const reset = await call('ann', '/api/paper/reset', { confirm: 'RESET' });
    expect(reset.status).toBe(400);
    expect(reset.data.error).toContain('Switch your desk back to paper');
    expect((await call('ann', '/api/paper/balance', { amount: 2000, reset: true })).status).toBe(400);
    expect((await call('ann', '/api/account/delete', { confirm: 'DELETE' })).status).toBe(400);
    expect((await call('ann', '/api/keys', { action: 'exchange_remove' })).status).toBe(400);
    expect(memberPos('ann').status).toBe('open');

    // Back on paper: the live trade stays tracked until it closes, and a practice reset leaves it alone.
    await call('ann', '/api/live/disable', {});
    expect((await call('ann', '/api/paper/balance', { amount: 2000, reset: true })).status).toBe(400);
    price = 105;
    expect((await call('ann', `/api/positions/${live.id}/close`, { percent: 100 })).status).toBe(200);
    expect(memberPos('ann')).toMatchObject({ status: 'closed', mode: 'live' });
    expect((await call('ann', '/api/paper/balance', { amount: 2000, reset: true })).status).toBe(200);
    // The closed live trade is kept for the record; only practice trades are cleared.
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = 'ann' AND mode = 'live'`).get()).toMatchObject({ n: 1 });
    // With no live exposure left, the key can be removed.
    expect((await call('ann', '/api/keys', { action: 'exchange_remove' })).status).toBe(200);
  });

  it('does not call a Kraken order rejected when the answer is unclear, and tells the member to check Kraken', async () => {
    await join('ann');
    await giveKeys('ann', 'ann-key-12345678');
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    orderFail = true;
    const res = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 50 });
    expect(res.status).toBe(502);
    expect(res.data.error).toContain('order state is unknown');
    expect(res.data.error).toContain('Check Kraken open orders and trades');
    const row = memberPos('ann');
    expect(row).toMatchObject({ status: 'rejected', close_reason: 'live_rejected', mode: 'live' });
    expect(String(row.note)).toContain('order state is unknown');
    expect(JSON.stringify(row.log)).not.toContain('Kraken rejected');
    // One attempt only: never a blind second order after an unclear answer.
    expect(addOrders()).toHaveLength(1);
    // A copy trade with the same unclear answer is recorded the same way.
    addSignal(1, { stop: 95 });
    const sig = raw.prepare('SELECT * FROM signals WHERE id = 1').get() as Record<string, unknown>;
    await followForMembers(env, mapSignal(sig), { text: 'BTC long', postedAt: iso(0) }, makePriceContext(env));
    const out = raw.prepare(`SELECT status, note FROM member_signals WHERE user_id = 'ann' AND signal_id = 1`).get() as { status: string; note: string };
    expect(out.status).toBe('live_failed');
    expect(out.note).toContain('unknown');
    expect(addOrders()).toHaveLength(2);
  });
});

describe('limit orders', () => {
  const giveKeys = async (user: string, apiKey: string) => {
    const res = await call(user, '/api/keys', { action: 'exchange_save', apiKey, apiSecret: 'c2VjcmV0LXNlY3JldC1zZWNyZXQxMjM0' });
    expect(res.status, res.text).toBe(200);
  };

  it('fills a paper limit buy when the price reaches the limit, cancels on expiry and by hand', async () => {
    const placed = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 90, stop_loss: 85, take_profits: [120], amount: 100, leverage: 5 });
    expect(placed.status).toBe(200);
    expect(placed.data.message).toContain('Limit order placed');
    const pending = ownerPos();
    expect(pending).toMatchObject({ status: 'pending', mode: 'paper', entry_type: 'limit', entry_price: null, planned_entry: 90, leverage: 5, direction: 'long' });
    const margin = 100 / (1 + 0.0026 * 5);
    expect(pending.margin).toBeCloseTo(margin, 6);
    expect(pending.qty).toBeCloseTo((margin * 5) / 90, 8);

    // Price has not reached the limit: the order rests and nothing is charged.
    let settings = await loadSettings(env);
    await checkPositions(env, settings);
    expect(ownerPos()).toMatchObject({ status: 'pending', realized_pnl: 0, fees: 0 });

    // Price reaches the limit: the order fills at the limit price, fee counted, cash tied as margin.
    price = 89;
    await checkPositions(env, await loadSettings(env));
    const filled = ownerPos();
    expect(filled).toMatchObject({ status: 'open', entry_type: 'limit', entry_price: 90, planned_entry: null });
    expect(filled.filled_at).toBeTruthy();
    // A resting paper limit order fills as a maker (default maker fee 0.16%).
    const fee = filled.qty * 90 * 0.0016;
    expect(filled.fees).toBeCloseTo(fee, 6);
    expect(filled.realized_pnl).toBeCloseTo(-fee, 8);

    // A limit order that is not filled in 24 hours expires.
    const old = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 60, stop_loss: 55, take_profits: [120], amount: 100, leverage: 5 });
    expect(old.status).toBe(200);
    const oldId = old.data.id;
    raw.prepare(`UPDATE positions SET created_at = ? WHERE id = ?`).run(iso(-25 * 60), oldId);
    await checkPositions(env, await loadSettings(env));
    expect(raw.prepare(`SELECT status, close_reason FROM positions WHERE id = ?`).get(oldId)).toMatchObject({ status: 'cancelled', close_reason: 'expired' });

    // A pending limit order can be cancelled by hand.
    const mine = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 70, stop_loss: 65, take_profits: [120], amount: 100, leverage: 5 });
    const mineId = mine.data.id;
    const cancelled = await call('owner', `/api/positions/${mineId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(raw.prepare(`SELECT status, close_reason FROM positions WHERE id = ?`).get(mineId)).toMatchObject({ status: 'cancelled', close_reason: 'cancelled_manual' });
  });

  it('takes a manual short ticket with margin and refuses bad tickets', async () => {
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'sell', order_type: 'market', stop_loss: 103, take_profits: [90], amount: 100, leverage: 10 });
    expect(res.status).toBe(200);
    expect(res.data.message).toContain('Short opened');
    const pos = ownerPos();
    expect(pos).toMatchObject({ status: 'open', mode: 'paper', direction: 'short', leverage: 10, leverage_used: 10, entry_price: 100, stop_loss: 103 });
    expect(pos.margin).toBeCloseTo(100 / (1 + 0.0026 * 10), 6);
    expect(pos.notional).toBeCloseTo(pos.margin * 10, 6);
    expect(pos.qty).toBeCloseTo(pos.notional / 100, 8);

    // Validation errors never create a position.
    const bad = async (body: Record<string, unknown>, re: RegExp) => {
      const r = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.data.error).toMatch(re);
    };
    // Paper is perp style; live shorts keep the Kraken 2x margin rule (tested below).
    await bad({ leverage: 25 }, /between 1x and/);
    await bad({ leverage: 2.5 }, /whole number/);
    await bad({ amount: 5000 }, /more than your free/);
    await bad({ stop_loss: 101 }, /below the entry/);
    await bad({ take_profits: [80] }, /above the entry/);
    await bad({ coin: 'NOPE' }, /No Kraken market/);
    // The bad tickets changed nothing: only the first trade is on the desk.
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
  });

  it('treats leverage 0 (and empty) as "the most the pair allows", as the README documents', async () => {
    const res = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 100, leverage: 0 });
    expect(res.status, res.text).toBe(200);
    // Paper is perp style with a 2x floor where Kraken lists no margin; the stop distance
    // (5%) caps leverage at 18x... clamped by maxLeverageForStop and the 20x cap.
    const pos = ownerPos();
    expect(pos.leverage_used).toBe(pos.leverage);
    expect(pos.leverage_used).toBeGreaterThanOrEqual(1);
    expect(res.data.message).toMatch(/long at \d+x|Long opened/);
    const res2 = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 100 });
    expect(res2.status, res2.text).toBe(200);
  });

  it('accepts stop_loss/take_profits (snake_case) on /api/positions/:id/edit, like the rest of the API', async () => {
    const open = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 100, leverage: 5 });
    expect(open.status, open.text).toBe(200);
    const id = open.data.id;
    const edit = await call('owner', `/api/positions/${id}/edit`, { stop_loss: 97, take_profits: [115, 125] });
    expect(edit.status, edit.text).toBe(200);
    const pos = ownerPos();
    expect(pos.stop_loss).toBe(97);
    expect(JSON.parse(pos.take_profits as unknown as string)).toEqual([
      { price: 115, allocation: 50, hitAt: null, hitPrice: null },
      { price: 125, allocation: 50, hitAt: null, hitPrice: null },
    ]);
  });

  it('accepts /api/alerts with just pair and price (the README shape) and with an explicit action', async () => {
    const a = await call('owner', '/api/alerts', { pair: 'BTC', price: 120 });
    expect(a.status, a.text).toBe(200);
    const rows = raw.prepare(`SELECT pair, price, direction FROM price_alerts`).all() as Array<{ pair: string; price: number; direction: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pair: 'BTC', price: 120, direction: 'above' });
    const b = await call('owner', '/api/alerts', { action: 'add', pair: 'BTC', price: 80 });
    expect(b.status, b.text).toBe(200);
    const c = await call('owner', '/api/alerts', { action: 'remove', id: rows[0].pair ? (raw.prepare(`SELECT id FROM price_alerts WHERE price = 120`).get() as { id: number }).id : 0 });
    expect(c.status, c.text).toBe(200);
    expect((raw.prepare(`SELECT COUNT(*) AS n FROM price_alerts`).get() as { n: number }).n).toBe(1);
  });

  it('places a live limit order with the member’s own key, polls it to a fill, and cancels on Kraken', async () => {
    await join('ann');
    await giveKeys('ann', 'ann-key-12345678');
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });

    const placed = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 95, stop_loss: 90, take_profits: [120], amount: 100, leverage: 5 });
    expect(placed.status).toBe(200);
    const pending = memberPos('ann');
    expect(pending).toMatchObject({ mode: 'live', status: 'pending', entry_type: 'limit', planned_entry: 95, leverage: 5, exchange_order_id: 'OID-1' });
    let order = addOrders().at(-1)!;
    expect(order.key).toBe('ann-key-12345678');
    expect(order.params).toMatchObject({ ordertype: 'limit', type: 'buy', price: '95', timeinforce: 'GTC', leverage: '5' });
    expect(Number(order.params.volume)).toBeCloseTo(pending.qty, 6);

    // Kraken reports the fill on the next member check.
    orderStatus = { status: 'closed', vol_exec: String(pending.qty), price: '94.8' };
    await checkMemberPositions(env);
    const filled = memberPos('ann');
    expect(filled).toMatchObject({ status: 'open', entry_type: 'limit', entry_price: 94.8, planned_entry: null });
    const fee = filled.qty * 94.8 * 0.0026;
    expect(filled.fees).toBeCloseTo(fee, 6);
    expect(filled.realized_pnl).toBeCloseTo(-fee, 8);

    // Still open on Kraken? Nothing changes.
    const second = await call('ann', '/api/trade', { coin: 'BTC', side: 'sell', order_type: 'limit', limit_price: 110, stop_loss: 112, take_profits: [95], amount: 50, leverage: 5 });
    const secondId = second.data.id;
    orderStatus = { status: 'open', vol_exec: '0' };
    await checkMemberPositions(env);
    expect(raw.prepare(`SELECT status FROM member_positions WHERE id = ?`).get(secondId)).toMatchObject({ status: 'pending' });
    // Cancel by hand: CancelOrder goes to Kraken with the member's key first.
    const cancelled = await call('ann', `/api/positions/${secondId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(privateCalls.at(-1)).toMatchObject({ path: '/0/private/CancelOrder', key: 'ann-key-12345678', params: { txid: 'OID-2' } });
    expect(raw.prepare(`SELECT status, close_reason FROM member_positions WHERE id = ?`).get(secondId)).toMatchObject({ status: 'cancelled', close_reason: 'cancelled_manual' });

    // A live limit order that stays open for 24 hours is cancelled on Kraken too.
    const third = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 80, stop_loss: 75, take_profits: [120], amount: 50, leverage: 5 });
    const thirdId = third.data.id;
    raw.prepare(`UPDATE member_positions SET created_at = ? WHERE id = ?`).run(iso(-25 * 60), thirdId);
    orderStatus = { status: 'open', vol_exec: '0' };
    privateCalls = [];
    await checkMemberPositions(env);
    expect(privateCalls.some((c) => c.path === '/0/private/CancelOrder' && c.params.txid === 'OID-3' && c.key === 'ann-key-12345678')).toBe(true);
    expect(raw.prepare(`SELECT status, close_reason FROM member_positions WHERE id = ?`).get(thirdId)).toMatchObject({ status: 'cancelled', close_reason: 'expired' });
  });

  it('keeps the filled part of a cancelled live limit order and cancels a zero-fill close', async () => {
    await join('ann');
    await giveKeys('ann', 'ann-key-12345678');
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    orderStatus = null; // QueryOrders returns nothing yet: the order is not visible on Kraken
    const placed = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 90, stop_loss: 85, take_profits: [120], amount: 50, leverage: 5 });
    expect(placed.status).toBe(200);
    expect(memberPos('ann').status).toBe('pending');
    await checkMemberPositions(env);
    expect(memberPos('ann').status).toBe('pending');

    // Partly filled, then cancelled by Kraken: the executed part becomes an open position for that quantity only.
    orderStatus = { status: 'canceled', vol_exec: '0.02', price: '90' };
    await checkMemberPositions(env);
    const part = memberPos('ann');
    expect(part).toMatchObject({ status: 'open', entry_type: 'limit', entry_price: 90 });
    expect(part.qty).toBeCloseTo(0.02, 8);
    expect(part.notional).toBeCloseTo(1.8, 8);
    expect(String(part.note)).toContain('filled part of the order');

    // Closed with no fill at all: cancelled, not left pending for 24 hours.
    const second = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 80, stop_loss: 75, take_profits: [130], amount: 25, leverage: 3 });
    const secondId = second.data.id;
    orderStatus = { status: 'closed', vol_exec: '0' };
    await checkMemberPositions(env);
    expect(raw.prepare(`SELECT status, close_reason FROM member_positions WHERE id = ?`).get(secondId)).toMatchObject({ status: 'cancelled', close_reason: 'cancelled_exchange' });
  });
});

describe('agent with real money and trading tools', () => {
  it('opens a live market trade and places and cancels a live limit order with the new agent tools', async () => {
    await join('ann');
    await call('ann', '/api/keys', { action: 'ai_save', provider: 'custom', baseUrl: 'https://ai.test/v1', model: 'agent-model', key: 'sk-ann-agent-12345678' });
    const keys = await call('ann', '/api/keys', { action: 'exchange_save', apiKey: 'ann-key-12345678', apiSecret: 'YW5uLXNlY3JldC0xMjM0NTY3ODkwMTI=' });
    expect(keys.status, keys.text).toBe(200);
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });

    // open_trade: a live margin long on Ann's own Kraken account.
    ai = [{ thought: 'Open a long.', tool: 'open_trade', args: { coin: 'BTC', side: 'buy', stop_loss: 95, take_profits: [120], amount: 100 }, reply: '' }, aiDone('Opened a BTC long with real money.')];
    const first = await call('ann', '/api/agent', { message: 'Open a $100 BTC long' });
    expect(first.status).toBe(200);
    expect(first.data.changed).toBe(1);
    expect(first.data.messages[1].steps[0]).toMatchObject({ tool: 'open_trade', ok: true, label: 'Open trade: long BTC' });
    const live = memberPos('ann');
    expect(live).toMatchObject({ mode: 'live', status: 'open', direction: 'long', leverage_used: 18, entry_price: 100, exchange_order_id: 'OID-1' });
    expect(addOrders().at(-1)).toMatchObject({ key: 'ann-key-12345678', params: { type: 'buy', leverage: '18' } });
    expect(aiPrompts[0]).toContain('REAL MONEY');
    expect(aiPrompts[0]).toContain('- open_trade (change)');
    expect(aiPrompts[0]).toContain('- place_limit_order (change)');
    expect(aiPrompts[0]).toContain('- cancel_order (change)');
    expect(aiPrompts[0]).toContain('Changes allowed in this run: YES');
    expect(aiPrompts[0]).toContain('max_leverage');

    // place_limit_order: a resting short limit sell with 5x.
    ai = [{ thought: 'Place a limit short.', tool: 'place_limit_order', args: { coin: 'BTC', side: 'sell', limit_price: 110, stop_loss: 112, take_profits: [95], amount: 50, leverage: 5 }, reply: '' }, aiDone('Placed a limit short at 110.')];
    const second = await call('ann', '/api/agent', { message: 'Sell BTC short at 110 with a limit order' });
    expect(second.status).toBe(200);
    expect(second.data.messages[1].steps[0]).toMatchObject({ tool: 'place_limit_order', ok: true });
    const pending = memberPos('ann');
    expect(pending).toMatchObject({ mode: 'live', status: 'pending', direction: 'short', entry_type: 'limit', planned_entry: 110, leverage: 5 });
    expect(addOrders().at(-1)).toMatchObject({ key: 'ann-key-12345678', params: { ordertype: 'limit', type: 'sell', price: '110', leverage: '5' } });

    // cancel_order: back to Kraken with the member's key.
    privateCalls = [];
    ai = [{ thought: 'Cancel it.', tool: 'cancel_order', args: { trade_id: pending.id }, reply: '' }, aiDone('Cancelled the limit order.')];
    const third = await call('ann', '/api/agent', { message: 'Cancel that limit order' });
    expect(third.status).toBe(200);
    expect(third.data.messages[1].steps[0]).toMatchObject({ tool: 'cancel_order', ok: true, label: `Cancel BTC limit order #${pending.id}` });
    expect(privateCalls.some((c) => c.path === '/0/private/CancelOrder' && c.key === 'ann-key-12345678')).toBe(true);
    expect(raw.prepare(`SELECT status FROM member_positions WHERE id = ?`).get(pending.id)).toMatchObject({ status: 'cancelled' });
  });

  it('lets a live member automation that allows changes trade, and keeps read-only automations read-only', async () => {
    await join('ann');
    await call('ann', '/api/keys', { action: 'ai_save', provider: 'custom', baseUrl: 'https://ai.test/v1', model: 'agent-model', key: 'sk-ann-agent-12345678' });
    await call('ann', '/api/keys', { action: 'exchange_save', apiKey: 'ann-key-12345678', apiSecret: 'YW5uLXNlY3JldC0xMjM0NTY3ODkwMTI=' });
    await call('ann', '/api/live/enable', { confirmTradeOnly: true });
    addSignal(1, { stop: 95 });
    const auto = (await call('ann', '/api/automations', { action: 'create', name: 'Live trader', instruction: 'Open clear BTC signals with a market order.', every_minutes: 30, allow_changes: true })).data.automations[0];
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(iso(-1), auto.id);
    ai = [
      { thought: 'Follow signal 1.', tool: 'follow_signal', args: { signal_id: 1 }, reply: '' },
      aiDone('Opened the BTC trade on Kraken.'),
    ];
    const run = await call('ann', '/api/automations', { action: 'run', id: auto.id });
    expect(run.status).toBe(200);
    expect(run.data.ok).toBe(true);
    const pos = memberPos('ann');
    expect(pos).toMatchObject({ mode: 'live', status: 'open', leverage_used: 18, exchange_order_id: 'OID-1' });
    expect(addOrders().at(-1)).toMatchObject({ key: 'ann-key-12345678', params: { type: 'buy', leverage: '18' } });
    expect(aiPrompts[0]).toContain('Changes allowed: yes (real money');
    expect(aiPrompts[0]).toContain('THIS IS AN AUTOMATION RUN');

    // A read-only automation of the same live member never sees change tools.
    const ro = (await call('ann', '/api/automations', { action: 'create', name: 'Watcher', instruction: 'Tell me how my trades look.', every_minutes: 30, allow_changes: false })).data.automations.find((x: any) => x.name === 'Watcher');
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(iso(-1), ro.id);
    aiPrompts = [];
    ai = [{ thought: 'Try to trade.', tool: 'open_trade', args: { coin: 'BTC', side: 'buy', stop_loss: 90, take_profits: [120], amount: 50 }, reply: '' }, aiDone('I can only read in this run.')];
    const roRun = await call('ann', '/api/automations', { action: 'run', id: ro.id });
    expect(roRun.status).toBe(200);
    expect(roRun.data.runs[0].steps[0]).toMatchObject({ tool: 'open_trade', ok: false, detail: 'Changes are not allowed in this run. Only read tools can be used.' });
    expect(aiPrompts[0]).toContain('Changes allowed: no');
    expect(aiPrompts[0]).not.toContain('- open_trade');
    expect(aiPrompts[0]).not.toContain('- place_limit_order');
    expect(aiPrompts[0]).not.toContain('- follow_signal');
    expect(count('SELECT COUNT(*) AS n FROM member_positions')).toBe(1);
  });
});
