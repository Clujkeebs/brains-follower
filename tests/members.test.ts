/// <reference types="node" />
// People who sign up: every request goes through the real worker, so the walls between the owner
// and members, and between two members, are tested where they matter.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

// Only the sign-in itself is replaced. The same-origin check is the real one.
vi.mock('@freebuff/auth', async (original) => ({
  ...(await original<typeof import('@freebuff/auth')>()),
  createFreebuffAuth: () => ({
    getUser: async (r: Request) => (r.headers.get('x-test-user') ? { sub: r.headers.get('x-test-user'), name: `Name ${r.headers.get('x-test-user')}` } : null),
    wrap: (h: unknown) => h,
  }),
}));

import worker from '../src/worker/index';
import type { D1Database, Env, ExecutionContext } from '../src/worker/env';
import { ensureSchema, mapSignal, setMeta } from '../src/worker/db';
import { checkAlerts, checkMemberPositions, followForMembers } from '../src/worker/core';
import { makePriceContext } from '../src/worker/prices';

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
let raw: DatabaseSync;
let env: Env;
let price = 100;
let low = 99;
let aiCalls = 0;
let aiPrompt = '';
let ai: any = { call: 'execute', confidence: 0.8, reason: 'Good reward for the risk' };
let privateKraken = 0;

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
async function call(user: string | null, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string; data: any }> {
  const h: Record<string, string> = { ...(body === undefined ? {} : { origin: SITE }), ...headers };
  if (user === 'owner') h['x-owner-token'] = OWNER;
  else if (user) h['x-test-user'] = user;
  const res = await worker.fetch(new Request(`${SITE}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  return { status: res.status, text, data: JSON.parse(text) };
}
const join = (user: string) => call(user, '/api/join', {});
const count = (sql: string) => Number((raw.prepare(sql).get() as { n: number }).n);
const iso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

function addSignal(id: number, o: { minutes?: number; channel?: string; stop?: number | null; direction?: string } = {}): void {
  const channel = o.channel ?? 'brainssignals';
  const uid = `${channel}:${id}`;
  raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'BTC long', ?, 'https://t.me/x/1', ?, ?)`).run(uid, id, channel, iso(o.minutes ?? 1), iso(0), iso(0));
  raw
    .prepare(
      `INSERT INTO signals (id, uid, channel, message_id, kind, pair, direction, entry_type, stop_loss, take_profits, confidence, needs_review, issues, follow_status, follow_note, ai_call, parsed_at)
       VALUES (?, ?, ?, ?, 'signal', 'BTC', ?, 'market', ?, '[120, 140]', 1, 0, '[]', 'followed', 'OWNER-NOTE', '{"final":"execute","error":"OWNER-AI"}', ?)`,
    )
    .run(id, uid, channel, id, o.direction ?? 'long', o.stop === undefined ? 90 : o.stop, iso(0));
}
const autoFollow = (id: number, minutes = 1) =>
  followForMembers(env, mapSignal(raw.prepare('SELECT * FROM signals WHERE id = ?').get(id) as Record<string, unknown>), { text: 'BTC long', postedAt: iso(minutes) }, makePriceContext(env));
const position = (user: string) => raw.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC`).get(user) as Record<string, any>;

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  await ensureSchema(d1(raw));
});
beforeEach(async () => {
  for (const t of ['members', 'member_positions', 'member_signals', 'shared_calls', 'price_alerts', 'leaderboard', 'agent_chats', 'posts', 'signals', 'positions', 'events', 'meta', 'post_changes']) raw.exec(`DELETE FROM ${t}`);
  env = { DB: d1(raw), OWNER_TOKEN: OWNER, FREEBUFF_CLIENT_ID: 'client', APP_ORIGIN: SITE } as Env;
  price = 100;
  low = 99;
  aiCalls = 0;
  privateKraken = 0;
  ai = { call: 'execute', confidence: 0.8, reason: 'Good reward for the risk' };
  await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
  // A read is not due, so no request reaches Telegram.
  await setMeta(env, 'last_poll_result', JSON.stringify({ at: Date.now(), ok: true, error: 'OWNER-FEED-ERROR', newPosts: 0, channels: {} }));
  vi.stubGlobal('__INDEX_HTML__', '<!doctype html>');
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: string }) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
    if (url.pathname.startsWith('/0/private')) privateKraken++;
    if (url.pathname === '/0/public/AssetPairs') return json({ error: [], result: { XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 } } });
    if (url.pathname === '/0/public/Ticker') return json({ error: [], result: { XBTUSD: { c: [String(price)] } } });
    if (url.pathname === '/0/public/OHLC') return json({ error: [], result: { XBTUSD: [0].map(() => [Math.floor(Date.now() / 60_000) * 60, price, price + 1, low, price, price, 1, 1]), last: 0 } });
    if (url.pathname.endsWith('/chat/completions')) {
      aiCalls++;
      aiPrompt = JSON.parse(String(init?.body)).messages[0].content;
      return json({ choices: [{ message: { content: JSON.stringify(ai) } }] });
    }
    throw new Error(`Unexpected request in test: ${url.origin}${url.pathname}`);
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

describe('signing up', () => {
  it('asks a visitor to sign in, and a signed-in visitor to create a desk first', async () => {
    expect(await call(null, '/api/state')).toMatchObject({ status: 401, data: { error: 'locked', signup: 'open' } });
    expect(await call('ann', '/api/state')).toMatchObject({ status: 403, data: { error: 'join', signup: 'open' } });
    expect(count('SELECT COUNT(*) AS n FROM members')).toBe(0);
    const res = await join('ann');
    expect(res.data.state).toMatchObject({ viewer: { role: 'member', name: 'Name ann' }, people: null, account: { freePaperCash: 1000 }, settings: { mode: 'paper', position_size_pct: 35 } });
    expect((await join('ann')).status).toBe(200);
    expect(count('SELECT COUNT(*) AS n FROM members')).toBe(1);
  });

  it('is off when sign-in is not set up', async () => {
    env = { ...env, FREEBUFF_CLIENT_ID: undefined };
    expect(await call('ann', '/api/state')).toMatchObject({ status: 401, data: { signup: 'off' } });
  });

  it('refuses writes that come from another site', async () => {
    expect((await call('ann', '/api/join', {}, { origin: 'https://evil.example' })).status).toBe(403);
    await join('ann');
    expect((await call('ann', '/api/paper/reset', { confirm: 'RESET' }, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('keeps to the number of places and lets the owner close sign-up', async () => {
    expect((await call('owner', '/api/people', { action: 'limits', open: true, max: 1 })).status).toBe(200);
    expect((await join('ann')).status).toBe(200);
    expect((await join('bob')).status).toBe(403);
    expect((await call(null, '/api/state')).data.signup).toBe('full');
    await call('owner', '/api/people', { action: 'limits', open: false, max: 5 });
    expect((await join('bob')).status).toBe(403);
    expect((await call('ann', '/api/state')).status).toBe(200);
    expect((await call('owner', '/api/people', { action: 'limits', open: true, max: 5000 })).status).toBe(400);
  });

  it('lets the owner pause a person and let them back in', async () => {
    await join('ann');
    const people = (await call('owner', '/api/state')).data.people;
    expect(people.members).toMatchObject([{ id: 'ann', active: true, open_trades: 0 }]);
    await call('owner', '/api/people', { action: 'access', id: 'ann', active: false });
    expect((await call('ann', '/api/state')).status).toBe(403);
    expect((await join('ann')).status).toBe(403);
    await call('owner', '/api/people', { action: 'access', id: 'ann', active: true });
    expect((await call('ann', '/api/state')).status).toBe(200);
  });
});

describe('the wall between owner and members', () => {
  it.each([
    ['/api/live/enable', { confirmTradeOnly: true }],
    ['/api/live/disable', {}],
    ['/api/channels', { action: 'remove', handle: 'brainssignals' }],
    ['/api/terminals', { action: 'add', name: 'x' }],
    ['/api/ai/models', { action: 'add', name: 'x', baseUrl: 'https://x.example', model: 'x' }],
    ['/api/backups', { action: 'create' }],
    ['/api/background/run', {}],
    ['/api/people', { action: 'limits', open: true, max: 50 }],
    ['/api/dev/ingest', { posts: [] }],
    ['/api/signals/1/ai-review', {}],
  ])('refuses %s for a member', async (path, body) => {
    await join('ann');
    const before = raw.prepare('SELECT * FROM meta ORDER BY key').all();
    expect((await call('ann', path, body)).status).toBe(404);
    expect(raw.prepare('SELECT * FROM meta ORDER BY key').all()).toEqual(before);
  });
  it('refuses the backup download', async () => {
    await join('ann');
    expect((await call('ann', '/api/backups/latest')).status).toBe(404);
  });

  it('never sends owner data to a member', async () => {
    await join('ann');
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live', custom_rules: 'OWNER-RULES', starting_equity: 77_777 }));
    await call('owner', '/api/terminals', { action: 'add', name: 'OWNER-TERMINAL' });
    addSignal(1);
    addSignal(2, { channel: 'terminal:secret-feed' });
    raw.exec(`INSERT INTO positions (mode, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, note, created_at, updated_at) VALUES ('live', 'OWNERCOIN', 'long', 'open', 'market', 1, 1, 1, '[]', 1, 1, 1, 1, 'x', '${iso(0)}', '${iso(0)}')`);
    const res = await call('ann', '/api/state');
    expect(res.status).toBe(200);
    for (const secret of ['OWNER', '77777', 'terminal:', 'webhookSecret', OWNER]) expect(res.text).not.toContain(secret);
    expect(res.data).toMatchObject({ positions: [], terminals: [], liveLog: [], liveAvailable: false, settings: { mode: 'paper' } });
    expect(res.data.signals).toHaveLength(1);
    expect((await call('ann', '/api/signals/2/follow', {})).status).toBe(404);
  });

  it('keeps a member on practice money even if the owner is live or the request asks for live', async () => {
    env = { ...env, KRAKEN_API_KEY: 'k', KRAKEN_API_SECRET: 'c2VjcmV0' };
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live', live_confirmed_trade_only: true, live_enabled_at: iso(0) }));
    await join('ann');
    addSignal(1);
    const res = await call('ann', '/api/settings', { mode: 'live', live_enabled_at: iso(0), poll_interval_sec: 30, custom_rules: 'hi', position_size_pct: 50 });
    expect(res.data.state.settings).toMatchObject({ mode: 'paper', live_enabled_at: null, custom_rules: '', position_size_pct: 50, poll_interval_sec: 120 });
    privateKraken = 0;
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(200);
    expect((await call('ann', `/api/positions/${position('ann').id}/close`, { percent: 100 })).status).toBe(200);
    expect(privateKraken).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM positions')).toBe(0);
  });
});

describe('the wall between two members', () => {
  it('shows and changes only your own trades', async () => {
    await join('ann');
    await join('bob');
    addSignal(1);
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(200);
    const id = position('ann').id;
    expect((await call('bob', '/api/state')).data).toMatchObject({ positions: [], trades: [], account: { freePaperCash: 1000 }, signals: [{ follow_status: 'not_followed' }] });
    for (const [action, body] of [['close', { percent: 100 }], ['edit', { stopLoss: 95 }]] as const) expect((await call('bob', `/api/positions/${id}/${action}`, body)).status).toBe(404);
    // A user id in the request is ignored.
    await call('bob', '/api/paper/reset', { confirm: 'RESET', user_id: 'ann' });
    await call('bob', '/api/settings', { user_id: 'ann', starting_equity: 5000 });
    expect(position('ann')).toMatchObject({ status: 'open', stop_loss: 90 });
    const ann = (await call('ann', '/api/state')).data;
    expect(ann.settings.starting_equity).toBe(1000);
    expect(ann.positions).toHaveLength(1);
    expect(ann.signals[0].follow_status).toBe('followed');
  });

  it('deletes one account completely and leaves the other alone', async () => {
    addSignal(1);
    for (const u of ['ann', 'bob']) {
      await join(u);
      await call(u, '/api/signals/1/follow', {});
    }
    expect((await call('ann', '/api/account/delete', { confirm: 'no' })).status).toBe(400);
    expect((await call('ann', '/api/account/delete', { confirm: 'DELETE' })).status).toBe(200);
    for (const t of ['members', 'member_positions', 'member_signals']) {
      expect(count(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = 'ann'`)).toBe(0);
      expect(count(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = 'bob'`)).toBe(1);
    }
  });
});

describe('member trading', () => {
  it('asks the AI once for everyone and applies each person’s own limits', async () => {
    for (const u of ['ann', 'bob', 'cat', 'dan']) await join(u);
    await call('bob', '/api/settings', { min_ai_confidence_pct: 95 });
    await call('cat', '/api/settings', { follow_new: false });
    addSignal(1);
    await autoFollow(1);
    expect(aiCalls).toBe(2);
    expect(position('ann')).toMatchObject({ status: 'open', entry_price: 100, stop_loss: 90 });
    // Balanced: the loss at the stop stays inside 2.5% of $1,000.
    expect(position('ann').risk_amount).toBeCloseTo(25, 1);
    expect(position('dan')).toBeTruthy();
    expect(position('bob')).toBeUndefined();
    expect((await call('bob', '/api/state')).data.signals[0]).toMatchObject({ follow_status: 'ai_skipped', follow_note: expect.stringContaining('95%') });
    expect((await call('cat', '/api/state')).data.signals[0]).toMatchObject({ follow_status: 'not_followed', follow_note: 'The AI said buy.' });
    await autoFollow(1);
    expect(aiCalls).toBe(2);
    expect(count('SELECT COUNT(*) AS n FROM member_positions')).toBe(2);
  });

  it('opens nothing when the AI says skip, and nothing for posts older than the account', async () => {
    await join('ann');
    addSignal(1, { minutes: -60 });
    await autoFollow(1, -60);
    expect(aiCalls).toBe(0);
    expect((await call('ann', '/api/state')).data.signals[0].follow_status).toBe('backfill');
    ai = { ...ai, call: 'skip' };
    addSignal(2);
    await autoFollow(2);
    expect(count('SELECT COUNT(*) AS n FROM member_positions')).toBe(0);
    expect((await call('ann', '/api/state')).data.signals[0].follow_status).toBe('ai_skipped');
  });

  it('does not ask the AI when nobody trades automatically', async () => {
    addSignal(1);
    await autoFollow(1);
    expect(aiCalls).toBe(0);
  });

  it('closes at the stop, without writing anything while a trade is unchanged', async () => {
    await join('ann');
    addSignal(1);
    await call('ann', '/api/signals/1/follow', {});
    const before = position('ann');
    expect(await checkMemberPositions(env)).toEqual({ checked: 1, error: '' });
    expect(position('ann')).toEqual(before);
    low = 85;
    await checkMemberPositions(env);
    expect(position('ann')).toMatchObject({ status: 'closed', close_reason: 'stop_loss', qty: 0 });
    const state = (await call('ann', '/api/state')).data;
    expect(state.stats).toMatchObject({ closedTrades: 1, losses: 1 });
    expect(state.account.freePaperCash).toBeCloseTo(1000 + position('ann').realized_pnl, 3);
    expect(state.events[position('ann').id].map((e: any) => e.type)).toEqual(['opened', 'sl_hit', 'closed']);
  });

  it('opens a trade once, closes part and all of it, and keeps the money right', async () => {
    await join('ann');
    addSignal(1);
    await call('ann', '/api/signals/1/follow', {});
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(400);
    const id = position('ann').id;
    const qty = position('ann').initial_qty;
    price = 110;
    await call('ann', `/api/positions/${id}/close`, { percent: 50 });
    expect(position('ann').qty).toBeCloseTo(qty / 2, 8);
    await call('ann', `/api/positions/${id}/close`, { percent: 100 });
    expect((await call('ann', `/api/positions/${id}/close`, { percent: 100 })).status).toBe(400);
    const fees = ((100 + 110) * qty * 0.26) / 100;
    expect(position('ann').realized_pnl).toBeCloseTo(10 * qty - fees, 4);
  });

  it('refuses short signals and signals with missing parts', async () => {
    await join('ann');
    addSignal(1, { direction: 'short' });
    addSignal(2, { stop: null });
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(400);
    expect((await call('ann', '/api/signals/2/follow', {})).status).toBe(400);
    expect(count('SELECT COUNT(*) AS n FROM member_positions')).toBe(0);
  });

  it('stops one person from using up the database limit', async () => {
    await join('ann');
    await join('bob');
    raw.prepare(`UPDATE members SET actions_day = ?, actions_n = 200 WHERE user_id = 'ann'`).run(new Date().toISOString().slice(0, 10));
    expect((await call('ann', '/api/settings', { follow_new: false })).status).toBe(429);
    expect((await call('ann', '/api/state')).status).toBe(200);
    expect((await call('bob', '/api/settings', { follow_new: false })).status).toBe(200);
    expect((await call('ann', '/api/account/delete', { confirm: 'DELETE' })).status).toBe(200);
  });
});

describe('the desk agent', () => {
  const ask = (user: string, message = 'Close my BTC trade') => call(user, '/api/agent', { message });

  it('answers from your own desk only, and needs a button press to change anything', async () => {
    await join('ann');
    await join('bob');
    addSignal(1);
    addSignal(2, { channel: 'terminal:secret' });
    await call('ann', '/api/signals/1/follow', {});
    const id = position('ann').id;
    ai = { reply: 'Press the button to **close** it.', action: { type: 'close', trade_id: id, percent: 100 } };
    const res = await ask('ann');
    expect(res.data).toMatchObject({ messages: [{ role: 'user' }, { role: 'agent', text: 'Press the button to close it.' }], action: { path: `/api/positions/${id}/close`, body: { percent: 100 } }, left: 19 });
    expect(position('ann').status).toBe('open');
    expect(aiPrompt).toContain(`"trade_id":${id}`);
    for (const secret of ['OWNER-', 'terminal:', 'Name bob', 'user_id']) expect(aiPrompt).not.toContain(secret);
    // Bob's agent cannot see or point at Ann's trade.
    const bob = await ask('bob');
    expect(bob.data.action).toBeNull();
    expect(aiPrompt).not.toContain('"trade_id":' + id);
    expect((await call('bob', '/api/agent')).data.messages).toHaveLength(2);
    expect((await call('ann', res.data.action.path, res.data.action.body)).status).toBe(200);
    expect(position('ann').status).toBe('closed');
  });

  it('drops suggestions that do not fit the desk', async () => {
    await join('ann');
    addSignal(1);
    await call('ann', '/api/signals/1/follow', {});
    const id = position('ann').id;
    for (const action of [{ type: 'close', trade_id: 999 }, { type: 'close', trade_id: id, percent: 500 }, { type: 'move_stop', trade_id: id, price: 5000 }, { type: 'follow', signal_id: 1 }, { type: 'risk', preset: 'Yolo' }, { type: 'live' }, 'close', { type: 'alert', coin: 'B/../x', price: 1 }]) {
      ai = { reply: 'ok', action };
      expect((await ask('ann')).data.action, JSON.stringify(action)).toBeNull();
    }
    ai = { reply: 'ok', action: { type: 'risk', preset: 'careful' } };
    const good = (await ask('ann')).data.action;
    expect((await call('ann', good.path, good.body)).data.state.settings).toMatchObject({ position_size_pct: 20, risk_cap_pct: 1 });
  });

  it('does not mention a button that is not there', async () => {
    await join('ann');
    ai = { reply: 'BTC is at 1.5. Press the button to sell.', action: null };
    expect((await ask('ann')).data.messages[1].text).toBe('BTC is at 1.5.');
    ai = { reply: 'I have set an alert for BTC.', action: { type: 'alert', coin: 'BTC', price: 200 } };
    expect((await ask('ann')).data.messages[1].text).toBe('Nothing has changed yet. Press the button to confirm: Alert me when BTC reaches 200.');
  });

  it('only answers when real money is on', async () => {
    addSignal(1);
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live' }));
    ai = { reply: 'ok', action: { type: 'auto_trade', on: false } };
    const res = await ask('owner');
    expect(res.status).toBe(200);
    expect(aiPrompt).toContain('REAL MONEY');
    expect(res.data.action).toBeNull();
  });

  it('has daily limits, an owner switch and needs a sign-in from this site', async () => {
    await join('ann');
    await join('bob');
    ai = { reply: 'hi', action: null };
    expect((await ask('ann', ' ')).status).toBe(400);
    expect((await ask('ann', 'x'.repeat(501))).status).toBe(400);
    expect((await call(null, '/api/agent', { message: 'hi' })).status).toBe(401);
    expect((await call('ann', '/api/agent', { message: 'hi' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(aiCalls).toBe(0);
    await ask('ann');
    raw.exec(`UPDATE agent_chats SET n = 20`);
    expect((await ask('ann')).status).toBe(429);
    await call('ann', '/api/agent', { action: 'clear' });
    expect((await call('ann', '/api/agent')).data).toEqual({ messages: [], left: 0 });
    expect((await ask('ann')).status).toBe(429);
    raw.exec(`UPDATE agent_chats SET n = 300`);
    expect((await ask('bob')).status).toBe(429);
    expect((await ask('owner')).status).toBe(200);
    raw.exec(`DELETE FROM agent_chats`);
    await call('owner', '/api/people', { action: 'limits', open: true, max: 5, chat: false });
    expect((await ask('bob')).status).toBe(403);
    // Changing another setting keeps the switch.
    await call('owner', '/api/people', { action: 'limits', open: true, max: 6 });
    expect((await call('bob', '/api/state')).data.agent).toBe(false);
  });
});

describe('price alerts and leaderboard', () => {
  it('fires an alert once, and keeps alerts private', async () => {
    await join('ann');
    await join('bob');
    expect((await call('ann', '/api/alerts', { action: 'add', pair: 'btc', price: 110 })).data.state.alerts).toMatchObject([{ pair: 'BTC', direction: 'above', hit_at: null }]);
    await call('owner', '/api/alerts', { action: 'add', pair: 'BTC', price: 90 });
    expect((await call('ann', '/api/alerts', { action: 'add', pair: 'B T C', price: 1 })).status).toBe(400);
    expect((await call('ann', '/api/alerts', { action: 'add', pair: 'BTC', price: -1 })).status).toBe(400);
    expect(await checkAlerts(env)).toBe(0);
    price = 111;
    expect(await checkAlerts(env)).toBe(1);
    expect(await checkAlerts(env)).toBe(0);
    const [alert] = (await call('ann', '/api/state')).data.alerts;
    expect(alert.hit_at).toBeTruthy();
    expect((await call('bob', '/api/state')).data.alerts).toEqual([]);
    await call('bob', '/api/alerts', { action: 'remove', id: alert.id });
    expect((await call('ann', '/api/state')).data.alerts).toHaveLength(1);
    expect((await call('owner', '/api/state')).data.alerts).toMatchObject([{ direction: 'below', price: 90 }]);
  });

  it('keeps at most ten alerts', async () => {
    await join('ann');
    for (let i = 0; i < 10; i++) expect((await call('ann', '/api/alerts', { action: 'add', pair: 'BTC', price: 200 + i })).status).toBe(200);
    expect((await call('ann', '/api/alerts', { action: 'add', pair: 'BTC', price: 300 })).status).toBe(400);
  });

  it('lists only people who chose a public name, without their ids', async () => {
    addSignal(1);
    for (const u of ['ann', 'bob']) {
      await join(u);
      await call(u, '/api/signals/1/follow', {});
      await call(u, `/api/positions/${position(u).id}/close`, { percent: 100 });
    }
    expect((await call('ann', '/api/board', { action: 'join', nick: 'Moon Cat' })).status).toBe(200);
    expect((await call('bob', '/api/board', { action: 'join', nick: 'moon cat' })).status).toBe(400);
    expect((await call('bob', '/api/board', { action: 'join', nick: '<b>' })).status).toBe(400);
    const { board } = (await call('bob', '/api/state')).data;
    expect(board).toMatchObject({ nick: null, rows: [{ nick: 'Moon Cat', trades: 1, wins: 0, you: false }] });
    expect(JSON.stringify(board)).not.toContain('ann');
    await call('owner', '/api/people', { action: 'access', id: 'ann', active: false });
    expect((await call('bob', '/api/state')).data.board.rows).toEqual([]);
  });

  it('deletes chat, alerts and public name with the account', async () => {
    await join('ann');
    ai = { reply: 'hi', action: null };
    await call('ann', '/api/agent', { message: 'hi' });
    await call('ann', '/api/alerts', { action: 'add', pair: 'BTC', price: 110 });
    await call('ann', '/api/board', { action: 'join', nick: 'Ann' });
    await call('ann', '/api/account/delete', { confirm: 'DELETE' });
    for (const t of ['agent_chats', 'price_alerts', 'leaderboard']) expect(count(`SELECT COUNT(*) AS n FROM ${t}`)).toBe(0);
  });
});
