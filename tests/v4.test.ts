/// <reference types="node" />
// Outbound tool connections, the perp fee simulator, paper maker/slippage fees, and custom bots.
// Every request goes through the real worker. Kraken, the webhook receivers and Discord/Slack
// are replaced by a fetch mock that records calls.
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
import { checkAlerts, checkPositions, followSignal, runBots } from '../src/worker/core';
import { makePriceContext } from '../src/worker/prices';
import { simulateFees, worseFill } from '../src/lib/fees';

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
let raw: DatabaseSync;
let env: Env;
let price = 100;
let hourlyBase = 100;
let webhooks: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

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
const ownerPos = (id: number) => raw.prepare(`SELECT * FROM positions WHERE id = ?`).get(id) as Record<string, any>;
const lastPos = () => raw.prepare(`SELECT * FROM positions ORDER BY id DESC`).get() as Record<string, any> | undefined;
const memberPos = (user: string) => raw.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC`).get(user) as Record<string, any> | undefined;
const hookCalls = (event: string) => webhooks.filter((w) => w.headers['x-signaldeck-event'] === event);

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  await ensureSchema(d1(raw));
});

beforeEach(async () => {
  for (const t of ['members', 'member_positions', 'member_signals', 'shared_calls', 'price_alerts', 'leaderboard', 'agent_chats', 'agent_automations', 'agent_runs', 'posts', 'signals', 'positions', 'events', 'meta', 'post_changes', 'user_ai', 'user_exchange', 'live_log', 'bots', 'bot_runs']) raw.exec(`DELETE FROM ${t}`);
  env = { DB: d1(raw), OWNER_TOKEN: OWNER, FREEBUFF_CLIENT_ID: 'client', APP_ORIGIN: SITE, KEYS_SECRET: 'test-keys-secret-0123456789' } as Env;
  price = 100;
  hourlyBase = 100;
  webhooks = [];
  await setMeta(env, 'channels:list', '[]');
  await setMeta(env, 'last_poll_result', JSON.stringify({ at: Date.now(), ok: true, error: '', newPosts: 0, channels: {} }));
  await setMeta(env, 'settings', JSON.stringify({ mode: 'paper', starting_equity: 1000, fee_pct: 0.26, position_size_pct: 100, risk_cap_pct: 100, follow_new: true }));
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    const toolHost = url.hostname === 'hooks.example.test' || (url.hostname.endsWith('discord.com') && url.pathname.startsWith('/api/webhooks/')) || url.hostname === 'hooks.slack.com';
    if (toolHost) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      webhooks.push({ url: url.toString(), headers, body });
      if (url.pathname === '/fail') return new Response('receiver down', { status: 500 });
      return url.hostname === 'hooks.slack.com' ? new Response('ok', { status: 200 }) : json({ ok: true });
    }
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
      return json({ error: [], result: { [p]: { c: [String(price)] } } });
    }
    if (url.pathname === '/0/public/OHLC') {
      const p = (url.searchParams.get('pair') || 'XBTUSD').toUpperCase();
      const interval = url.searchParams.get('interval');
      if (interval === '60') {
        const tHour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        const rows = Array.from({ length: 30 }, (_, i) => {
          const c = i === 29 ? price : hourlyBase;
          return [Math.floor((tHour - (29 - i) * 3_600_000) / 1000), c, c, c, c, 1, 1];
        });
        return json({ error: [], result: { [p]: rows, last: 0 } });
      }
      const t = Math.floor(Date.now() / 60_000) * 60_000;
      return json({ error: [], result: { [p]: [[t / 1000, price, price + 1, price - 1, price, 1, 1], [(t + 60_000) / 1000, price, price + 1, price - 1, price, 1, 1]], last: 0 } });
    }
    throw new Error(`Unexpected request in test: ${url.origin}${url.pathname}`);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

// ---------------------------------------------------------------------------
// Fee simulator (perp style)
// ---------------------------------------------------------------------------

describe('perp fee simulator', () => {
  it('charges fees on the leveraged notional on both sides and shows return on margin', () => {
    const r = simulateFees({ side: 'long', margin: 100, leverage: 10, entry: 100, exit: 110, feePct: 0.26 });
    expect(r.ok).toBe(true);
    expect(r.notional).toBe(1000);
    expect(r.qty).toBeCloseTo(10, 8);
    expect(r.entryFee).toBeCloseTo(2.6, 6);
    expect(r.exitFee).toBeCloseTo(2.86, 6);
    expect(r.feesTotal).toBeCloseTo(5.46, 6);
    expect(r.grossPnl).toBeCloseTo(100, 6);
    expect(r.netPnl).toBeCloseTo(94.54, 6);
    expect(r.netPnlPct).toBeCloseTo(94.54, 4);
    expect(r.liquidationPrice).toBeCloseTo(90, 8);
    // Breakeven: 0.26% fee on each side of the notional = about 0.52% of price.
    expect(r.breakevenPrice).toBeCloseTo(1002.6 / (10 * 0.9974), 6);
    expect(r.breakevenMovePct).toBeGreaterThan(0.5);
    expect(r.breakevenMovePct).toBeLessThan(0.53);
  });

  it('handles shorts, limit maker fees, slippage and funding', () => {
    const short = simulateFees({ side: 'short', margin: 50, leverage: 5, entry: 100, exit: 90, feePct: 0.26 });
    expect(short.ok).toBe(true);
    expect(short.notional).toBe(250);
    expect(short.grossPnl).toBeCloseTo(25, 6);
    expect(short.netPnl).toBeCloseTo(25 - 250 * 0.0026 - 225 * 0.0026, 6);
    expect(short.liquidationPrice).toBeCloseTo(120, 8);

    // Market entry pays taker fee + slippage on both fills; a limit entry pays maker fee and no entry slippage.
    const market = simulateFees({ side: 'long', margin: 100, leverage: 10, entry: 100, exit: 110, feePct: 0.26, makerFeePct: 0.16, slippageBps: 10 });
    expect(market.entryFill).toBe(100.1);
    expect(market.exitFill).toBe(109.89);
    expect(market.entryFeePct).toBe(0.26);
    expect(market.entryFee).toBeCloseTo(1000 * 0.0026, 6);
    expect(market.slippageCost).toBeCloseTo(0.1 * (1000 / 100.1) + 0.11 * (1000 / 100.1), 6);

    const limit = simulateFees({ side: 'long', margin: 100, leverage: 10, entry: 100, exit: 110, feePct: 0.26, makerFeePct: 0.16, orderType: 'limit', slippageBps: 10 });
    expect(limit.entryFill).toBe(100);
    expect(limit.exitFill).toBe(109.89);
    expect(limit.entryFeePct).toBe(0.16);
    expect(limit.entryFee).toBeCloseTo(1000 * 0.0016, 6);

    // Funding: 0.01% per 8h on 1000 notional for 24h = 0.30. Longs pay it, shorts receive it.
    const longFund = simulateFees({ side: 'long', margin: 100, leverage: 10, entry: 100, exit: 100, feePct: 0.26, fundingRatePct8h: 0.01, holdHours: 24 });
    expect(longFund.fundingCost).toBeCloseTo(0.3, 6);
    expect(longFund.netPnl).toBeCloseTo(-5.2 - 0.3, 6);
    const shortFund = simulateFees({ side: 'short', margin: 100, leverage: 10, entry: 100, exit: 100, feePct: 0.26, fundingRatePct8h: 0.01, holdHours: 24 });
    expect(shortFund.fundingCost).toBeCloseTo(-0.3, 6);
    expect(shortFund.netPnl).toBeCloseTo(-5.2 + 0.3, 6);
  });

  it('refuses bad input and prices worse fills in the right direction', () => {
    expect(simulateFees({ margin: 0, leverage: 5, entry: 100, exit: 110, feePct: 0.26 })).toMatchObject({ ok: false, error: 'Enter a margin above 0' });
    expect(simulateFees({ margin: 100, leverage: 0, entry: 100, exit: 110, feePct: 0.26 }).ok).toBe(false);
    expect(simulateFees({ margin: 100, leverage: 5, entry: 0, exit: 110, feePct: 0.26 }).ok).toBe(false);
    expect(simulateFees({ margin: 100, leverage: 5, entry: 100, exit: 110, feePct: 9 }).ok).toBe(false);
    expect(worseFill(100, 'long', 50, 'entry')).toBe(100.5);
    expect(worseFill(100, 'short', 50, 'entry')).toBe(99.5);
    expect(worseFill(100, 'long', 50, 'exit')).toBe(99.5);
    expect(worseFill(100, 'short', 50, 'exit')).toBe(100.5);
    expect(worseFill(100, 'long', 0, 'entry')).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Tool connections
// ---------------------------------------------------------------------------

describe('tool connections', () => {
  it('checks URLs by kind, stores tools, sends a test message and hides tools from members', async () => {
    const badDiscord = await call('owner', '/api/tools', { action: 'add', name: 'Bad', kind: 'discord', url: 'https://example.com/hook' });
    expect(badDiscord.status).toBe(400);
    expect(badDiscord.data.error).toMatch(/Discord webhook URL/);
    expect((await call('owner', '/api/tools', { action: 'add', name: 'Bad', kind: 'slack', url: 'https://example.com/hook' })).status).toBe(400);
    expect((await call('owner', '/api/tools', { action: 'add', name: 'Bad', kind: 'webhook', url: 'http://example.com/hook' })).data.error).toMatch(/https/);
    expect((await call('owner', '/api/tools', { action: 'add', name: 'Bad', kind: 'webhook', url: 'https://hooks.example.test/a', secret: 'short' })).status).toBe(400);

    const added = await call('owner', '/api/tools', {
      action: 'add',
      name: 'My alerts',
      kind: 'webhook',
      url: 'https://hooks.example.test/a',
      events: ['trade_opened', 'trade_closed', 'price_alert'],
    });
    expect(added.status, added.text).toBe(200);
    expect(added.data.message).toContain('My alerts');
    const tool = added.data.state.tools[0];
    expect(tool).toMatchObject({ name: 'My alerts', kind: 'webhook', url: 'https://hooks.example.test/a', enabled: true, sent: 0, last_at: null });
    expect(tool.secret).toMatch(/^[0-9a-f]{48}$/);

    const discord = await call('owner', '/api/tools', { action: 'add', kind: 'discord', url: 'https://discord.com/api/webhooks/123/abc', events: ['trade_opened'] });
    expect(discord.status).toBe(200);
    expect(discord.data.state.tools[1]).toMatchObject({ name: 'Discord', kind: 'discord', secret: '' });

    // Toggle off, then on again.
    const off = await call('owner', '/api/tools', { action: 'toggle', id: tool.id, enabled: false });
    expect(off.data.state.tools.find((t: any) => t.id === tool.id).enabled).toBe(false);
    await call('owner', '/api/tools', { action: 'toggle', id: tool.id, enabled: true });

    // Test message: secret header, event header and JSON body.
    const test = await call('owner', '/api/tools', { action: 'test', id: tool.id });
    expect(test.status).toBe(200);
    expect(test.data).toMatchObject({ ok: true });
    expect(test.data.message).toContain('Test sent');
    const sent = webhooks.at(-1)!;
    expect(sent.url).toBe('https://hooks.example.test/a');
    expect(sent.headers['content-type']).toBe('application/json');
    expect(sent.headers['x-signaldeck-secret']).toBe(tool.secret);
    expect(sent.headers['x-signaldeck-event']).toBe('test');
    expect(sent.body).toMatchObject({ event: 'test', desk: 'SignalDesk' });
    expect(test.data.state.tools.find((t: any) => t.id === tool.id)).toMatchObject({ sent: 1, last_ok: true, last_error: null });

    // A failed test reports the error and saves it.
    const failing = await call('owner', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/fail', events: ['trade_opened'] });
    const failingId = failing.data.id;
    const bad = await call('owner', '/api/tools', { action: 'test', id: failingId });
    expect(bad.data.ok).toBe(false);
    expect(bad.data.message).toMatch(/HTTP 500/);
    expect(bad.data.state.tools.find((t: any) => t.id === failingId)).toMatchObject({ last_ok: false });
    expect(bad.data.state.tools.find((t: any) => t.id === failingId).last_error).toMatch(/HTTP 500/);

    // Members cannot reach /api/tools.
    await join('ann');
    const denied = await call('ann', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/ann' });
    expect(denied.status).toBe(404);
    expect((await call('ann', '/api/state')).data.tools).toEqual([]);

    // Remove.
    const removed = await call('owner', '/api/tools', { action: 'remove', id: failingId });
    expect(removed.status).toBe(200);
    expect(removed.data.state.tools.some((t: any) => t.id === failingId)).toBe(false);
  });

  it('sends trade and alert events for the owner desk only, and a broken tool never blocks a trade', async () => {
    const hook = await call('owner', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/events', events: ['trade_opened', 'trade_closed', 'price_alert'] });
    const secret = hook.data.state.tools[0].secret;
    const dc = await call('owner', '/api/tools', { action: 'add', kind: 'discord', url: 'https://discord.com/api/webhooks/1/xyz', events: ['trade_opened'] });
    expect(dc.status).toBe(200);
    await call('owner', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/fail', events: ['trade_opened'] });

    // Owner paper trade -> webhook trade_opened + Discord message; the failing tool does not stop the trade.
    const opened = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 100, leverage: 5 });
    expect(opened.status, opened.text).toBe(200);
    const posId = opened.data.id;
    const openedCalls = hookCalls('trade_opened');
    expect(openedCalls).toHaveLength(2); // the working hook and the failing hook
    const good = openedCalls.find((w) => w.url.endsWith('/events'))!;
    expect(good.headers['x-signaldeck-secret']).toBe(secret);
    expect(good.body).toMatchObject({ event: 'trade_opened', data: { position_id: posId, pair: 'BTC', direction: 'long', leverage: 5 } });
    expect(good.body.text).toContain('Long BTC opened');
    const discordCall = webhooks.find((w) => w.url.includes('discord.com'))!;
    expect(discordCall.body.content).toContain('BTC');

    const state = (await call('owner', '/api/state')).data;
    const failing = state.tools.find((t: any) => t.url.endsWith('/fail'));
    expect(failing).toMatchObject({ last_ok: false });
    expect(failing.last_error).toMatch(/HTTP 500/);

    // Member paper trade -> no owner tool messages.
    await join('ann');
    const before = webhooks.length;
    const memberTrade = await call('ann', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 50 });
    expect(memberTrade.status, memberTrade.text).toBe(200);
    expect(webhooks.length).toBe(before);

    // Close the owner trade -> trade_closed.
    const closed = await call('owner', `/api/positions/${posId}/close`, { percent: 100 });
    expect(closed.status, closed.text).toBe(200);
    const closeCalls = hookCalls('trade_closed');
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0].body.data).toMatchObject({ position_id: posId, pair: 'BTC', reason: 'manual', partial: false });

    // Price alert -> price_alert.
    const alert = await call('owner', '/api/alerts', { action: 'add', pair: 'BTC', price: 120 });
    expect(alert.status, alert.text).toBe(200);
    price = 125;
    await checkAlerts(env);
    const alertCalls = hookCalls('price_alert');
    expect(alertCalls).toHaveLength(1);
    expect(alertCalls[0].body.data).toMatchObject({ pair: 'BTC', direction: 'above', target: 120 });
    expect(alertCalls[0].body.text).toContain('Price alert: BTC');
  });
});

// ---------------------------------------------------------------------------
// Paper fees: maker fee on resting limits, slippage on paper market fills
// ---------------------------------------------------------------------------

describe('paper fees and slippage', () => {
  it('validates and saves maker_fee_pct and slippage_bps', async () => {
    const s0 = (await call('owner', '/api/state')).data.settings;
    expect(s0).toMatchObject({ maker_fee_pct: 0.16, slippage_bps: 0 });
    expect((await call('owner', '/api/settings', { maker_fee_pct: 2 })).status).toBe(400);
    expect((await call('owner', '/api/settings', { slippage_bps: 101 })).status).toBe(400);
    const saved = await call('owner', '/api/settings', { maker_fee_pct: 0.1, slippage_bps: 50 });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.data.state.settings).toMatchObject({ maker_fee_pct: 0.1, slippage_bps: 50 });
    expect((await loadSettings(env))).toMatchObject({ maker_fee_pct: 0.1, slippage_bps: 50 });
  });

  it('applies paper slippage to automatic follows and sends the trade_opened event', async () => {
    const hook = await call('owner', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/follow', events: ['trade_opened'] });
    expect(hook.status).toBe(200);
    await call('owner', '/api/settings', { slippage_bps: 50 });
    raw.prepare(`INSERT INTO signals (id, uid, channel, message_id, kind, pair, direction, entry_type, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at) VALUES (1, 'brainssignals:1', 'brainssignals', 1, 'signal', 'BTC', 'long', 'market', 95, '[120]', 1, 0, '[]', 'new', ?)`).run(iso(0));
    const rawSig = raw.prepare(`SELECT * FROM signals WHERE id = 1`).get() as Record<string, unknown>;
    await followSignal(env, await loadSettings(env), mapSignal(rawSig), makePriceContext(env), true);
    const pos = lastPos()!;
    expect(pos).toMatchObject({ pair: 'BTC', direction: 'long', status: 'open', entry_price: 100.5 });
    const calls = hookCalls('trade_opened');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://hooks.example.test/follow');
    expect(calls[0].body.data).toMatchObject({ position_id: pos.id, source: 'signal', pair: 'BTC', price: 100.5 });
    expect(calls[0].body.text).toContain('Signal long BTC opened');
  });

  it('fills paper market buys and shorts with slippage, allows 1x paper shorts, and uses the maker fee for resting limits', async () => {
    await call('owner', '/api/settings', { maker_fee_pct: 0.2, slippage_bps: 50, fee_pct: 0.3 });
    const buy = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'market', stop_loss: 95, take_profits: [120], amount: 100, leverage: 2 });
    expect(buy.status, buy.text).toBe(200);
    const longPos = ownerPos(buy.data.id);
    expect(longPos.entry_price).toBe(100.5);
    expect(longPos.status).toBe('open');
    const longEvent = raw.prepare(`SELECT message FROM events WHERE position_id = ? AND type = 'opened'`).get(buy.data.id) as { message: string };
    expect(longEvent.message).toContain('50 bps slippage');

    // Paper is perp style: a 1x short works on any paper coin.
    const sell = await call('owner', '/api/trade', { coin: 'BTC', side: 'sell', order_type: 'market', stop_loss: 103, take_profits: [90], amount: 50, leverage: 1 });
    expect(sell.status, sell.text).toBe(200);
    const shortPos = ownerPos(sell.data.id);
    expect(shortPos).toMatchObject({ direction: 'short', leverage: 1, leverage_used: 1 });
    expect(shortPos.entry_price).toBe(99.5);

    // Manual close fills with exit slippage: a long sells 50 bps under the shown price (100 -> 99.5).
    const closed = await call('owner', `/api/positions/${buy.data.id}/close`, { percent: 100 });
    expect(closed.status, closed.text).toBe(200);
    const closedPos = ownerPos(buy.data.id);
    expect(closedPos.status).toBe('closed');
    const closeEvent = raw.prepare(`SELECT price, qty, pnl FROM events WHERE position_id = ? AND type = 'manual_close'`).get(buy.data.id) as { price: number; qty: number; pnl: number };
    expect(closeEvent.price).toBe(99.5);
    const exitFill = 99.5;
    const entryFill = 100.5;
    expect(closedPos.current_price).toBe(closeEvent.price);
    // PnL = (exit - entry) * qty - exit fee (taker 0.3% on exit notional) + entry fee already booked at open.
    expect(closeEvent.pnl).toBeCloseTo((exitFill - entryFill) * closeEvent.qty - exitFill * closeEvent.qty * 0.003, 6);

    // Resting paper limit: fills at the limit and pays the maker fee (0.2%), not the taker fee.
    const placed = await call('owner', '/api/trade', { coin: 'BTC', side: 'buy', order_type: 'limit', limit_price: 90, stop_loss: 85, take_profits: [120], amount: 100, leverage: 5 });
    expect(placed.status, placed.text).toBe(200);
    price = 89;
    await checkPositions(env, await loadSettings(env));
    const filled = ownerPos(placed.data.id);
    expect(filled).toMatchObject({ status: 'open', entry_price: 90 });
    const makerFee = filled.qty * 90 * 0.002;
    expect(filled.fees).toBeCloseTo(makerFee, 6);
    expect(filled.realized_pnl).toBeCloseTo(-makerFee, 8);
  });
});

// ---------------------------------------------------------------------------
// Custom bots
// ---------------------------------------------------------------------------

describe('custom bots', () => {
  const createBot = (user: string, body: Record<string, unknown>) => call(user, '/api/bots', { action: 'create', stop_pct: 2, tp_pct: 6, ...body });

  it('validates bot input and keeps bots scoped to their desk', async () => {
    const bad = async (body: Record<string, unknown>, re: RegExp) => {
      const r = await call('owner', '/api/bots', { action: 'create', ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.data.error).toMatch(re);
    };
    await bad({ coin: '', side: 'long', trigger: 'price_below', trigger_price: 90, stop_pct: 2, tp_pct: 6 }, /Choose a coin/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', stop_pct: 2, tp_pct: 6 }, /trigger price/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'nope', trigger_price: 90, stop_pct: 2, tp_pct: 6 }, /Choose a trigger/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'drop_24h', trigger_pct: 0, stop_pct: 2, tp_pct: 6 }, /24h move/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, stop_pct: 60, tp_pct: 6 }, /Stop loss/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, stop_pct: 2, tp_pct: 0 }, /Take profit/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, leverage: 21, stop_pct: 2, tp_pct: 6 }, /Leverage/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, leverage: 2.5, stop_pct: 2, tp_pct: 6 }, /Leverage/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, cooldown_minutes: 1, stop_pct: 2, tp_pct: 6 }, /Cooldown/);
    await bad({ coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, amount: 0.5, stop_pct: 2, tp_pct: 6 }, /Trade amount/);
    expect(count('SELECT COUNT(*) AS n FROM bots')).toBe(0);

    // A member must join first, can keep 3 bots, and another desk cannot see or change them.
    expect((await call('newbie', '/api/bots', { action: 'create', coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50, stop_pct: 2, tp_pct: 6 })).status).toBe(403);
    await join('ann');
    const first = await createBot('ann', { coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50 });
    expect(first.status, first.text).toBe(200);
    expect(first.data.state.bots[0]).toMatchObject({ name: 'BTC long bot', enabled: true, leverage: 0, cooldown_minutes: 60, trades_count: 0 });
    expect((await createBot('ann', { coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50 })).status).toBe(200);
    expect((await createBot('ann', { coin: 'BTC', side: 'short', trigger: 'price_below', trigger_price: 150 })).status).toBe(200);
    expect((await createBot('ann', { coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50 })).data.error).toMatch(/keep 3 bots/);
    // The owner desk sees none of the member's bots.
    const ownerState = (await call('owner', '/api/state')).data;
    expect(ownerState.bots).toEqual([]);
    expect((await call('owner', '/api/bots', { action: 'delete', id: first.data.id })).status).toBe(404);
    expect((await call('ann', '/api/state')).data.bots).toHaveLength(3);
  });

  it('waits when the rule is not met, then opens a leveraged long with stop and target when it is', async () => {
    const hook = await call('owner', '/api/tools', { action: 'add', kind: 'webhook', url: 'https://hooks.example.test/bots', events: ['bot_trade'] });
    expect(hook.status).toBe(200);
    const created = await createBot('owner', { name: 'BTC dip', coin: 'BTC', side: 'long', trigger: 'price_below', trigger_price: 90, amount: 100, leverage: 5, stop_pct: 2, tp_pct: 6, one_shot: true });
    expect(created.status, created.text).toBe(200);
    const id = created.data.id as number;

    // Price 100 is above the 90 trigger: Run now checks and says so.
    const idle = await call('owner', '/api/bots', { action: 'run', id });
    expect(idle.status, idle.text).toBe(200);
    expect(idle.data.ok).toBe(true);
    expect(idle.data.message).toMatch(/^Not triggered\./);
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM bot_runs')).toBe(0);

    // Move the trigger to 100: the next background run fires.
    const edited = await call('owner', '/api/bots', { action: 'update', id, trigger: 'price_below', trigger_price: 100 });
    expect(edited.status, edited.text).toBe(200);
    const res = await runBots(env);
    expect(res).toMatchObject({ checked: 1, triggered: 1 });
    expect(res.errors).toEqual([]);
    const pos = lastPos()!;
    expect(pos).toMatchObject({ pair: 'BTC', direction: 'long', status: 'open', mode: 'paper', leverage: 5, leverage_used: 5 });
    expect(pos.stop_loss).toBe(98);
    expect(JSON.parse(pos.take_profits)[0].price).toBe(106);
    expect(pos.margin).toBeCloseTo(100 / (1 + 0.0026 * 5), 6);

    // One shot: the bot pauses after the trade and its run is logged.
    const bot = raw.prepare(`SELECT * FROM bots WHERE id = ?`).get(id) as Record<string, any>;
    expect(bot).toMatchObject({ enabled: 0, last_status: 'triggered', trades_count: 1 });
    expect(bot.last_trade_at).toBeTruthy();
    const run = raw.prepare(`SELECT * FROM bot_runs WHERE bot_id = ? ORDER BY id DESC`).get(id) as Record<string, any>;
    expect(run).toMatchObject({ ok: 1, trade_id: pos.id, user_id: '@owner' });
    expect(run.message).toContain('Trade #' + pos.id);

    // bot_trade tool event (and the normal trade_opened event) reached the webhook.
    const botEvents = hookCalls('bot_trade');
    expect(botEvents).toHaveLength(1);
    expect(botEvents[0].body.data).toMatchObject({ bot_id: id, bot: 'BTC dip', coin: 'BTC', side: 'long', trade_id: pos.id });

    // Disabled one-shot bot: a new background run does nothing.
    expect(await runBots(env)).toMatchObject({ checked: 0, triggered: 0 });
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
  });

  it('uses max leverage when leverage is 0, respects cooldown, and runs 24h change bots', async () => {
    // Short with leverage 0 = the most allowed for the stop distance (mock BTC short pair max 15x, cap 20x, stop 3% -> 15x).
    const short = await createBot('owner', { coin: 'BTC', side: 'short', trigger: 'price_above', trigger_price: 95, amount: 50, stop_pct: 3, tp_pct: 5, cooldown_minutes: 30 });
    expect(short.status, short.text).toBe(200);
    const shortId = short.data.id as number;
    expect(await runBots(env)).toMatchObject({ checked: 1, triggered: 1 });
    const sPos = lastPos()!;
    expect(sPos).toMatchObject({ direction: 'short', leverage: 15, leverage_used: 15, stop_loss: 103 });
    expect(JSON.parse(sPos.take_profits)[0].price).toBe(95);

    // Cooldown: still triggered, but no new trade until 30 minutes pass.
    expect(await runBots(env)).toMatchObject({ checked: 1, triggered: 0 });
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
    raw.prepare(`UPDATE bots SET last_attempt_at = ? WHERE id = ?`).run(iso(-31), shortId);
    expect(await runBots(env)).toMatchObject({ checked: 1, triggered: 1 });
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(2);
    expect((raw.prepare(`SELECT trades_count FROM bots WHERE id = ?`).get(shortId) as { trades_count: number }).trades_count).toBe(2);

    // 24h change bot: hourly base 105 -> price 100 is -4.76%, not a 5% rise.
    hourlyBase = 105;
    const rise = await createBot('owner', { coin: 'BTC', side: 'long', trigger: 'rise_24h', trigger_pct: 5, amount: 100, leverage: 2, stop_pct: 2, tp_pct: 6, cooldown_minutes: 60 });
    expect(rise.status, rise.text).toBe(200);
    const riseId = rise.data.id as number;
    expect(await runBots(env)).toMatchObject({ checked: 2, triggered: 0 });
    // Base 90 -> +11.1% in 24h: triggers. (The short bot above is still in cooldown, so it does not fire again.)
    hourlyBase = 90;
    expect(await runBots(env)).toMatchObject({ checked: 2, triggered: 1 });
    const rPos = lastPos()!;
    expect(rPos).toMatchObject({ direction: 'long', mode: 'paper' });
    expect((raw.prepare(`SELECT trades_count FROM bots WHERE id = ?`).get(riseId) as { trades_count: number }).trades_count).toBe(1);
  });

  it('runs member bots on the member desk only, pauses with the member, and fails safe when a trade cannot open', async () => {
    await join('ann');
    const bot = await createBot('ann', { name: 'Ann BTC', coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50, amount: 100, leverage: 3, stop_pct: 2, tp_pct: 5 });
    expect(bot.status, bot.text).toBe(200);
    const botId = bot.data.id as number;
    expect(await runBots(env)).toMatchObject({ checked: 1, triggered: 1 });
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(0); // owner desk untouched
    const mPos = memberPos('ann')!;
    expect(mPos).toMatchObject({ user_id: 'ann', pair: 'BTC', direction: 'long', status: 'open', mode: 'paper', leverage: 3, leverage_used: 3 });
    expect(mPos.stop_loss).toBe(98);
    expect(JSON.parse(mPos.take_profits)[0].price).toBe(105);
    const runs = (await call('ann', '/api/state')).data.botRuns;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ bot_id: botId, ok: true, trade_id: mPos.id });

    // Member manual close fills with exit slippage too: 50 bps under the shown 100 -> 99.5.
    const savedSlip = await call('ann', '/api/settings', { slippage_bps: 50 });
    expect(savedSlip.status, savedSlip.text).toBe(200);
    expect(savedSlip.data.state.settings.slippage_bps).toBe(50);
    const mClose = await call('ann', `/api/positions/${mPos.id}/close`, { percent: 100 });
    expect(mClose.status, mClose.text).toBe(200);
    const closedPos = memberPos('ann')!;
    expect(closedPos.status).toBe('closed');
    expect(closedPos.current_price).toBe(99.5);

    // Trade attempt that cannot open (amount above free cash): logged as failed, no trade, and the run waits for its cooldown.
    const tooBig = await createBot('ann', { name: 'Too big', coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50, amount: 5000, leverage: 2 });
    expect(tooBig.status, tooBig.text).toBe(200);
    const bigId = tooBig.data.id as number;
    const r = await runBots(env);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]).toContain('Too big');
    const bigBot = raw.prepare(`SELECT * FROM bots WHERE id = ?`).get(bigId) as Record<string, any>;
    expect(bigBot).toMatchObject({ last_status: 'skipped', trades_count: 0 });
    expect(bigBot.last_note).toContain('No trade');
    const bigRun = raw.prepare(`SELECT * FROM bot_runs WHERE bot_id = ?`).get(bigId) as Record<string, any>;
    expect(bigRun).toMatchObject({ ok: 0, trade_id: null });
    expect(count(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = 'ann'`)).toBe(1);
    // Cooldown stops a retry on the next run.
    expect(await runBots(env)).toMatchObject({ checked: 2, triggered: 0 });

    // Paused member: their bots do not run, even after the cooldown.
    raw.prepare(`UPDATE members SET status = 'paused' WHERE user_id = 'ann'`).run();
    raw.prepare(`UPDATE bots SET last_attempt_at = NULL WHERE user_id = 'ann'`).run();
    expect(await runBots(env)).toMatchObject({ checked: 0, triggered: 0 });
    expect(count(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = 'ann'`)).toBe(1);

    // Delete removes the bot and its runs.
    raw.prepare(`UPDATE members SET status = 'active' WHERE user_id = 'ann'`).run();
    const del = await call('ann', '/api/bots', { action: 'delete', id: botId });
    expect(del.status, del.text).toBe(200);
    expect(del.data.state.bots.some((b: any) => b.id === botId)).toBe(false);
    expect(del.data.state.botRuns.some((x: any) => x.bot_id === botId)).toBe(false);

    // Deleting the account removes the member's remaining bots and runs.
    expect(count(`SELECT COUNT(*) AS n FROM bots WHERE user_id = 'ann'`)).toBe(1);
    const gone = await call('ann', '/api/account/delete', { confirm: 'DELETE' });
    expect(gone.status, gone.text).toBe(200);
    expect(count(`SELECT COUNT(*) AS n FROM bots WHERE user_id = 'ann'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM bot_runs WHERE user_id = 'ann'`)).toBe(0);
  });

  it('runs due bots from the background sync (runSync) and refuses a run on a paused bot', async () => {
    const bot = await createBot('owner', { name: 'Sync bot', coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50, amount: 100, leverage: 2, stop_pct: 2, tp_pct: 6 });
    const id = bot.data.id as number;
    await runSyncForTest();
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
    expect((raw.prepare(`SELECT trades_count FROM bots WHERE id = ?`).get(id) as { trades_count: number }).trades_count).toBe(1);

    // Pause, then Run now is refused.
    await call('owner', '/api/bots', { action: 'toggle', id, enabled: false });
    const paused = await call('owner', '/api/bots', { action: 'run', id });
    expect(paused.status).toBe(400);
    expect(paused.data.error).toMatch(/Start the bot first/);
  });

  it('does not open two trades when Run now is pressed twice at the same time', async () => {
    const bot = await createBot('owner', { name: 'Double', coin: 'BTC', side: 'long', trigger: 'price_above', trigger_price: 50, amount: 100, leverage: 2, stop_pct: 2, tp_pct: 6 });
    const id = bot.data.id as number;
    const [a, b] = await Promise.all([call('owner', '/api/bots', { action: 'run', id }), call('owner', '/api/bots', { action: 'run', id })]);
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(1);
    const messages = [String(a.data.message), String(b.data.message)];
    expect(messages.some((m) => /Trade #\d+/.test(m))).toBe(true);
    expect(messages.some((m) => /running now|Not triggered/.test(m))).toBe(true);
  });
});

async function runSyncForTest(): Promise<void> {
  const { runSync } = await import('../src/worker/core');
  const res = await runSync(env, { force: true });
  expect(res.errors, JSON.stringify(res.errors)).toEqual([]);
}
