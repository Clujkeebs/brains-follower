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
import { ensureSchema, getMeta, mapSignal, setMeta } from '../src/worker/db';
import { checkAlerts, checkMemberPositions, followForMembers, runDueAutomations } from '../src/worker/core';
import { checkAutomationDraft, claimDueAutomation, nextAutomationRun } from '../src/worker/core/automations';
import { AUTOMATION_PRESETS } from '../src/config/automations';
import { parseAgentDecision } from '../src/worker/core/agent';
import { riskInDollars } from '../src/components/Setup';
import { makePriceContext } from '../src/worker/prices';

const SITE = 'https://desk.example';
const OWNER = 'test-owner-password';
let raw: DatabaseSync;
let env: Env;
let price = 100;
let low = 99;
let aiCalls = 0;
let aiPrompts: string[] = [];
let aiAt = 0;
let aiSeen: any[] | null = null;
/** One AI reply for every call, or a queue (array) of replies for the agent's tool loop. */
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
/** Bring your own key: a member saves their own AI key. The fetch mock answers any .../chat/completions. */
const giveAiKey = (user: string) => call(user, '/api/keys', { action: 'ai_save', provider: 'custom', baseUrl: 'https://ai.test/v1', model: 'test-model', key: 'sk-test-12345678' });
const count = (sql: string) => Number((raw.prepare(sql).get() as { n: number }).n);
const iso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const getMetaText = async (e: Env, key: string): Promise<string> => (await getMeta(e, key)) ?? '';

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
  for (const t of ['members', 'member_positions', 'member_signals', 'shared_calls', 'price_alerts', 'leaderboard', 'agent_chats', 'agent_automations', 'agent_runs', 'posts', 'signals', 'positions', 'events', 'meta', 'post_changes']) raw.exec(`DELETE FROM ${t}`);
  env = { DB: d1(raw), OWNER_TOKEN: OWNER, FREEBUFF_CLIENT_ID: 'client', APP_ORIGIN: SITE } as Env;
  price = 100;
  low = 99;
  aiCalls = 0;
  aiPrompts = [];
  aiAt = 0;
  aiSeen = null;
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
      aiPrompts.push(JSON.parse(String(init?.body)).messages[0].content);
      // A new array is a new script for the tool loop, so it starts again from its first reply.
      let reply: any;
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
      // Strings are sent as raw model text (for broken-output tests); objects as JSON.
      return json({ choices: [{ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] });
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

  it('uses the sign-up answers, refuses bad ones, and never lets a second join overwrite a desk', async () => {
    for (const bad of [{ starting_equity: 1 }, { starting_equity: '1000' }, { preset: 'Yolo' }, { follow_new: 'yes' }]) expect((await call('ann', '/api/join', bad)).status, JSON.stringify(bad)).toBe(400);
    expect(count('SELECT COUNT(*) AS n FROM members')).toBe(0);
    const res = await call('ann', '/api/join', { starting_equity: 10000, preset: 'Careful', follow_new: false, mode: 'live' });
    const want = { mode: 'paper', starting_equity: 10000, position_size_pct: 20, risk_cap_pct: 1, follow_new: false };
    expect(res.data.state).toMatchObject({ settings: want, account: { freePaperCash: 10000 }, asked_agent: false });
    await call('ann', '/api/join', { starting_equity: 100, preset: 'All in' });
    expect((await call('ann', '/api/state')).data.settings).toMatchObject(want);
  });

  it('explains risk in dollars', () => {
    expect(riskInDollars('Balanced', 1000)).toContain('up to $350 and is planned to lose about $25');
    expect(riskInDollars('All in', 100)).toContain('all of it');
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
    expect((await call('cat', '/api/state')).data.signals[0]).toMatchObject({ follow_status: 'not_followed', follow_note: 'The AI said take the trade.' });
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

describe('practice balance', () => {
  it('lets a member choose a new practice balance and start over cleanly', async () => {
    await join('ann');
    addSignal(1);
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(200);
    expect(position('ann')).toBeTruthy();
    const res = await call('ann', '/api/paper/balance', { amount: 25000.5, reset: true });
    expect(res.status).toBe(200);
    expect(res.data.message).toBe('Practice balance set to $25,000.50');
    expect(res.data.state.settings.starting_equity).toBe(25000.5);
    expect(res.data.state.account).toMatchObject({ equity: 25000.5, startingEquity: 25000.5, freePaperCash: 25000.5 });
    expect(res.data.state.positions).toEqual([]);
    expect(res.data.state.trades).toEqual([]);
    expect(count(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = 'ann'`)).toBe(0);
    // Other settings stay, and another member's desk does not move.
    await join('bob');
    expect((await call('bob', '/api/paper/balance', { amount: 500 })).status).toBe(200);
    const bob = (await call('bob', '/api/state')).data;
    expect(bob.settings).toMatchObject({ starting_equity: 500, position_size_pct: 35 });
    expect((await call('ann', '/api/state')).data.settings.starting_equity).toBe(25000.5);
  });

  it('keeps open trades when reset is false, and refuses bad amounts or another site', async () => {
    await join('ann');
    addSignal(1);
    expect((await call('ann', '/api/signals/1/follow', {})).status).toBe(200);
    const keep = await call('ann', '/api/paper/balance', { amount: 2000, reset: false });
    expect(keep.status).toBe(200);
    expect(keep.data.state.positions).toHaveLength(1);
    expect(keep.data.state.settings.starting_equity).toBe(2000);
    for (const amount of [9.99, 100_000_001, 'abc', '', null]) {
      expect((await call('ann', '/api/paper/balance', { amount })).status, JSON.stringify(amount)).toBe(400);
    }
    const foreign = await call('ann', '/api/paper/balance', { amount: 100 }, { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    expect((await call('ann', '/api/state')).data.settings.starting_equity).toBe(2000);
  });
});

describe('the desk agent', () => {
  const ask = (user: string, message = 'Close my BTC trade') => call(user, '/api/agent', { message });
  const done = (reply: string) => ({ thought: 'Answer.', tool: null, args: {}, reply });

  it('knows who it works for, closes a trade with a tool, and sees only its own desk', async () => {
    await join('ann');
    await join('bob');
    await giveAiKey('ann');
    await giveAiKey('bob');
    addSignal(1);
    addSignal(2, { channel: 'terminal:secret' });
    await call('ann', '/api/signals/1/follow', {});
    const id = position('ann').id;

    // Bob asks to close Ann's trade: tools only reach Bob's own desk, so the close fails.
    ai = [{ thought: 'Close the trade.', tool: 'close_trade', args: { trade_id: id, percent: 100 }, reply: '' }, done('I could not find that trade on your desk.')];
    const bob = await ask('bob', `Close trade ${id}`);
    expect(bob.status).toBe(200);
    expect(bob.data.changed).toBe(0);
    expect(bob.data.messages[1]).toMatchObject({
      role: 'agent',
      text: 'I could not find that trade on your desk.',
      steps: [{ tool: 'close_trade', ok: false, label: `Close trade #${id}`, detail: 'Trade not found on this desk' }],
    });
    expect(position('ann').status).toBe('open');

    // Bob's prompt: his own identity, practice money, and no sign of Ann's desk or the owner.
    expect(aiPrompts[0]).toContain('SignalDesk Agent');
    expect(aiPrompts[0]).toContain('Name: Name bob');
    expect(aiPrompts[0]).toContain('member with a private desk');
    expect(aiPrompts[0]).toContain('practice money only');
    expect(aiPrompts[0]).toContain('Changes allowed in this run: YES');
    for (const secret of ['OWNER-', 'terminal:', 'Name ann', 'user_id']) expect(aiPrompts[0]).not.toContain(secret);
    expect(aiPrompts[0]).not.toContain(`"trade_id":${id}`);

    // Ann asks: the agent uses the real trade id and closes the trade through the same code as the buttons.
    aiPrompts = [];
    ai = [{ thought: 'Trade is open in the snapshot; close it.', tool: 'close_trade', args: { trade_id: id, percent: 100 }, reply: '' }, done('I closed your BTC trade.')];
    const res = await ask('ann');
    expect(res.status).toBe(200);
    expect(res.data.left).toBe(19);
    expect(res.data.changed).toBe(1);
    expect(res.data.messages).toMatchObject([
      { role: 'user', text: 'Close my BTC trade' },
      { role: 'agent', text: 'I closed your BTC trade.', steps: [{ tool: 'close_trade', ok: true, label: 'Close BTC trade', detail: expect.stringContaining('closed') }] },
    ]);
    expect(position('ann').status).toBe('closed');
    expect(position('ann').close_reason).toBe('manual');
    // The prompt carries Ann's identity and only her desk, and the second turn carries the tool result.
    expect(aiPrompts[0]).toContain('Name: Name ann');
    expect(aiPrompts[0]).toContain(`"trade_id":${id}`);
    for (const secret of ['OWNER-', 'terminal:', 'Name bob', 'user_id']) expect(aiPrompts[0]).not.toContain(secret);
    expect(aiPrompts[1]).toContain('close_trade → ok');
    expect(aiPrompts[1]).toContain('closed. Result after fees');
    expect(aiPrompts[1]).toContain('"status":"closed"');
    // The saved chat keeps the steps, so a reload shows what the agent did.
    expect((await call('ann', '/api/agent')).data.messages[1].steps).toHaveLength(1);
    expect((await call('bob', '/api/agent')).data.messages).toHaveLength(2);
  });

  it('can read every trade and the full record, not only the last few', async () => {
    // 15 finished paper trades: more than the snapshot shows. 8 win $19 after fees, 7 lose $11.
    const now = Date.now();
    for (let i = 1; i <= 15; i++) {
      const at = new Date(now - i * 3600_000).toISOString();
      raw
        .prepare(
          `INSERT INTO positions (mode, pair, symbol, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, close_reason, filled_at, closed_at, created_at, updated_at)
           VALUES ('paper', ?, 'XBTUSD', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, ?, 1, 'target', ?, ?, ?, ?)`,
        )
        .run(`COIN${i}/USD`, i % 2 ? 20 : -10, at, at, at, at);
    }
    ai = [
      { thought: 'Read all trades.', tool: 'list_trades', args: { limit: 10 }, reply: '' },
      { thought: 'Read the results.', tool: 'performance', args: {}, reply: '' },
      done('I checked all 15 finished trades.'),
    ];
    const res = await ask('owner', 'Review every trade I ever made');
    expect(res.status).toBe(200);
    expect(res.data.messages[1]).toMatchObject({
      text: 'I checked all 15 finished trades.',
      steps: [
        { tool: 'list_trades', ok: true, label: 'List all trades', detail: 'Showing 10 of 15 trades (more exist; use offset).' },
        { tool: 'performance', ok: true, label: 'Read trade results', detail: '15 finished trades, result $75.00.' },
      ],
    });
    // Tool results go back to the AI, with paging facts and results over every finished trade.
    expect(aiPrompts[0]).toContain('the owner of this site');
    expect(aiPrompts[1]).toContain('"total":15');
    expect(aiPrompts[1]).toContain('"has_more":true');
    expect(aiPrompts[2]).toContain('"finished_trades":15');
    expect(aiPrompts[2]).toContain('"win_rate_pct":53.3');
    expect(aiPrompts[2]).toContain('"profit_factor":1.97');
    expect(aiPrompts[2]).toContain('"by_coin"');
  });

  it('allows changes when real money is on, and tells the AI plainly', async () => {
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live' }));
    ai = [
      { thought: 'Turn off automatic trading.', tool: 'update_settings', args: { follow_new: false }, reply: '' },
      { thought: 'Saved.', tool: null, args: {}, reply: 'Automatic trading is off.' },
    ];
    const res = await ask('owner', 'Stop following new signals');
    expect(res.status).toBe(200);
    expect(res.data.changed).toBe(1);
    expect(res.data.messages[1]).toMatchObject({ text: 'Automatic trading is off.', steps: [{ tool: 'update_settings', ok: true }] });
    expect(aiPrompts[0]).toContain('REAL MONEY');
    expect(aiPrompts[0]).toContain('Changes allowed in this run: YES');
    expect(aiPrompts[0]).toContain('REAL order');
    // The change tools, including the manual trade tools, are offered in live mode.
    expect(aiPrompts[0]).toContain('update_settings');
    expect(aiPrompts[0]).toContain('open_trade');
    expect(aiPrompts[0]).toContain('place_limit_order');
    expect(aiPrompts[0]).toContain('close_trade');
    expect(JSON.parse(await getMetaText(env, 'settings')).follow_new).toBe(false);
    expect(JSON.parse(await getMetaText(env, 'settings')).mode).toBe('live');
  });

  it('handles unknown tools, failed calls and repeated calls without looping forever', async () => {
    await join('ann');
    await giveAiKey('ann');
    ai = [
      { thought: 'Try a tool that does not exist.', tool: 'make_coffee', args: {}, reply: '' },
      { thought: 'Close a trade that does not exist.', tool: 'close_trade', args: { trade_id: 999, percent: 100 }, reply: '' },
      { thought: 'Same call again.', tool: 'close_trade', args: { trade_id: 999, percent: 100 }, reply: '' },
      done('That trade is not on your desk.'),
    ];
    const res = await ask('ann', 'Close trade 999');
    expect(res.status).toBe(200);
    expect(aiCalls).toBe(4);
    expect(res.data.messages[1].text).toBe('That trade is not on your desk.');
    expect(res.data.messages[1].steps.map((s: any) => [s.tool, s.ok])).toEqual([['make_coffee', false], ['close_trade', false]]);
    expect(res.data.messages[1].steps[0].detail).toContain('no tool called');
    // The repeat was skipped and the AI was told to finish.
    expect(aiPrompts[3]).toContain('Skipped: you just ran this exact call');

    // An AI that never stops asking for tools is cut off at the step limit. One last call with no
    // tools offered still gets a plain answer for the person.
    const before = aiCalls;
    aiPrompts = [];
    ai = [1, 2, 3, 4].map((n) => ({ thought: 'Keep looking.', tool: 'list_signals', args: { limit: n }, reply: '' }));
    ai.push(done('I checked the latest signals and none are waiting.'));
    const loop = await ask('ann', 'Keep looking at signals');
    expect(loop.status).toBe(200);
    expect(aiCalls - before).toBe(5);
    expect(loop.data.messages[1].text).toBe('I checked the latest signals and none are waiting.');
    expect(loop.data.messages[1].steps).toHaveLength(3);
    expect(aiPrompts[4]).toContain('FINAL ANSWER ONLY');
    expect(aiPrompts[4]).toContain('No tools on this final turn');
    expect(aiPrompts[4]).not.toContain('- close_trade (change)');
    expect(aiPrompts[4]).toContain('list_signals → ok');
    // If even the final call fails, the person still gets a plain list of what was checked.
    ai = [1, 2, 3, 4, 5].map((n) => ({ thought: 'Keep looking.', tool: 'list_signals', args: { limit: n + 10 }, reply: '' }));
    const stuck = await ask('ann', 'Keep looking again');
    expect(stuck.status).toBe(200);
    expect(stuck.data.messages[1].text).toContain('Checked: List signals');
    expect(stuck.data.messages[1].steps).toHaveLength(3);
  });

  it('reports work that already ran when the AI stops answering, and fails cleanly when nothing ran', async () => {
    await join('ann');
    await giveAiKey('ann');
    addSignal(1);
    await call('ann', '/api/signals/1/follow', {});
    const id = position('ann').id;
    // First turn closes the trade; the next AI answer is broken, so the AI chain gives up.
    ai = [{ thought: 'Close it.', tool: 'close_trade', args: { trade_id: id, percent: 100 }, reply: '' }, '{"tool": "close_trade", "args": {'];
    const res = await ask('ann');
    expect(res.status).toBe(200);
    expect(res.data.changed).toBe(1);
    expect(position('ann').status).toBe('closed');
    expect(res.data.messages[1]).toMatchObject({ text: 'Done: Close BTC trade.', steps: [{ tool: 'close_trade', ok: true, label: 'Close BTC trade' }] });

    // If the AI never answers at the first step, nothing can be done and the person is told plainly.
    ai = '{"tool": "get_desk", "args": {';
    const bad = await ask('ann', 'How is my desk?');
    expect(bad.status).toBe(503);
    expect(bad.data.error).toBe('The AI is not answering right now. Try again in a minute.');
  });

  it('has daily limits, an owner switch and needs a sign-in from this site', async () => {
    await join('ann');
    await join('bob');
    await giveAiKey('ann');
    await giveAiKey('bob');
    ai = done('hi');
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

describe('agent decision parser', () => {
  it('reads tool calls and answers from many model styles, and keeps weak answers usable', () => {
    expect(parseAgentDecision('{"thought":"look","tool":"list_trades","args":{"status":"open"},"reply":""}')).toEqual({ thought: 'look', tool: 'list_trades', args: { status: 'open' }, reply: '' });
    // Code fence around the JSON.
    expect(parseAgentDecision('```json\n{"tool": "get_desk", "args": {}}\n```')).toMatchObject({ tool: 'get_desk', args: {} });
    // Arguments sent as a JSON string, and a trailing comma.
    expect(parseAgentDecision('{"tool":"close_trade","args":"{\\"trade_id\\":3,\\"percent\\":50}",}')).toMatchObject({ tool: 'close_trade', args: { trade_id: 3, percent: 50 } });
    // OpenAI-style nested tool object.
    expect(parseAgentDecision('{"tool":{"name":"market_price","arguments":{"coin":"BTC"}},"reply":""}')).toMatchObject({ tool: 'market_price', args: { coin: 'BTC' } });
    // "finish" as tool name means: no tool.
    expect(parseAgentDecision('{"tool":"finish","reply":"All done."}')).toMatchObject({ tool: null, reply: 'All done.' });
    // Other common answer keys.
    expect(parseAgentDecision('{"tool":null,"answer":"**Your desk** is quiet."}')).toMatchObject({ tool: null, reply: 'Your desk is quiet.' });
    // A valid decision with no reply is kept, so the run can still fall back to a plain summary.
    expect(parseAgentDecision('{"thought":"done","tool":null,"args":{},"reply":""}')).toMatchObject({ tool: null, reply: '', thought: 'done' });
    // Plain prose is a final answer.
    expect(parseAgentDecision('All is quiet on your desk.')).toEqual({ thought: '', tool: null, args: {}, reply: 'All is quiet on your desk.' });
    // Empty output is not a decision, so another model can try.
    expect(parseAgentDecision('   ')).toBeNull();
    // Broken JSON that looks like a tool call is rejected so another model can try.
    expect(parseAgentDecision('{"tool": "close_trade", "args": {"trade_id": 1')).toBeNull();
  });
});

describe('agent automations', () => {
  const autos = (user: string) => call(user, '/api/automations');
  const make = (user: string, body: Record<string, unknown> = {}) => call(user, '/api/automations', { action: 'create', name: 'Morning briefing', instruction: 'Tell me how my trades look.', daily_at: '08:00', ...body });
  const due = (id: number, minutes = 1) => raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(iso(-minutes), id);
  const done = (reply: string) => ({ thought: 'Answer.', tool: null, args: {}, reply });

  it('computes when a daily, weekday and repeated automation runs next', () => {
    const friday = Date.parse('2026-12-25T20:00:00.000Z'); // a Friday
    expect(nextAutomationRun({ every_minutes: 0, daily_at: '21:00', weekdays_only: true }, friday)).toBe('2026-12-25T21:00:00.000Z');
    const fridayLate = Date.parse('2026-12-25T21:30:00.000Z');
    expect(nextAutomationRun({ every_minutes: 0, daily_at: '21:00', weekdays_only: true }, fridayLate)).toBe('2026-12-28T21:00:00.000Z');
    expect(nextAutomationRun({ every_minutes: 0, daily_at: '21:00', weekdays_only: false }, fridayLate)).toBe('2026-12-26T21:00:00.000Z');
    expect(nextAutomationRun({ every_minutes: 60, daily_at: '', weekdays_only: false }, Date.parse('2026-12-25T10:00:00.000Z'))).toBe('2026-12-25T11:00:00.000Z');
  });

  it('offers four ready-made automations that the server accepts', () => {
    expect(AUTOMATION_PRESETS.map((p) => p.name)).toEqual(['Morning briefing', 'Trade check', 'Signal triage', 'Evening wrap', 'Weekly review', 'Stop guard']);
    for (const p of AUTOMATION_PRESETS) expect(() => checkAutomationDraft({ ...p })).not.toThrow();
    expect(checkAutomationDraft({ ...AUTOMATION_PRESETS[2] })).toMatchObject({ every_minutes: 30, allow_changes: true });
    expect(checkAutomationDraft({ ...AUTOMATION_PRESETS[3] })).toMatchObject({ daily_at: '21:00', weekdays_only: true, allow_changes: false });
    for (const preset of AUTOMATION_PRESETS.filter((p) => p.allow_changes)) expect(preset.instruction.toLowerCase()).toContain('trade');
  });

  it('keeps every desk to its own automations and checks what goes in', async () => {
    await join('ann');
    await join('bob');
    expect((await call(null, '/api/automations')).status).toBe(401);
    expect((await call('ann', '/api/automations', { action: 'create', name: 'x', instruction: 'y' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await autos('ann')).data).toEqual({ automations: [], runs: [] });

    const created = await make('ann');
    expect(created.status).toBe(200);
    expect(created.data.message).toBe('Automation "Morning briefing" added');
    expect(created.data.automations).toMatchObject([{ name: 'Morning briefing', every_minutes: 0, daily_at: '08:00', weekdays_only: false, allow_changes: false, enabled: true, last_run_at: null, last_status: null, run_count: 0 }]);
    const a = created.data.automations[0];
    expect(a.next_run_at.endsWith('T08:00:00.000Z')).toBe(true);
    expect(Date.parse(a.next_run_at)).toBeGreaterThan(Date.now());
    expect(created.data.state).toMatchObject({ viewer: { role: 'member' } });

    // Bob sees nothing and cannot touch Ann's automation.
    expect((await autos('bob')).data.automations).toEqual([]);
    expect((await call('bob', '/api/automations', { action: 'update', id: a.id, enabled: false })).status).toBe(404);
    expect((await call('bob', '/api/automations', { action: 'delete', id: a.id })).status).toBe(404);
    expect((await call('bob', '/api/automations', { action: 'run', id: a.id })).status).toBe(404);
    expect((await autos('ann')).data.automations[0].enabled).toBe(true);

    // Bad input is refused with a plain reason.
    for (const bad of [{ name: '' }, { name: 'x'.repeat(61) }, { instruction: '   ' }, { instruction: 'x'.repeat(601) }, { every_minutes: 5, daily_at: '' }, { every_minutes: 10081, daily_at: '' }, { every_minutes: 30.5, daily_at: '' }, { daily_at: '25:00' }, { daily_at: '' }]) {
      const res = await make('ann', bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    // Switching to a repeat clears the daily time; switching back clears the repeat.
    const hourly = await call('ann', '/api/automations', { action: 'update', id: a.id, every_minutes: 60, enabled: false });
    expect(hourly.data.automations[0]).toMatchObject({ every_minutes: 60, daily_at: '', weekdays_only: false, enabled: false });
    const nightly = await call('ann', '/api/automations', { action: 'update', id: a.id, daily_at: '21:30', weekdays_only: true, enabled: true });
    expect(nightly.data.automations[0]).toMatchObject({ name: 'Morning briefing', every_minutes: 0, daily_at: '21:30', weekdays_only: true, enabled: true });
    expect(nightly.data.automations[0].next_run_at.endsWith('T21:30:00.000Z')).toBe(true);
    expect([1, 2, 3, 4, 5]).toContain(new Date(nightly.data.automations[0].next_run_at).getUTCDay());

    // At most ten per desk.
    for (let i = 0; i < 9; i++) expect((await make('ann', { name: `Task ${i}` })).status).toBe(200);
    expect((await make('ann', { name: 'One too many' })).status).toBe(400);

    // The owner has the same controls on the owner desk.
    const mine = await make('owner', { name: 'Owner wrap', every_minutes: 120 });
    expect(mine.status).toBe(200);
    expect(mine.data.automations).toMatchObject([{ name: 'Owner wrap', every_minutes: 120, daily_at: '' }]);
    expect((await autos('ann')).data.automations).toHaveLength(10);

    expect((await call('ann', '/api/automations', { action: 'delete', id: a.id })).data.automations).toHaveLength(9);
    expect((await call('ann', '/api/automations', { action: 'run' })).status).toBe(404);
  });

  it('runs a due automation with desk tools, records the steps, and respects read-only', async () => {
    await join('ann');
    await giveAiKey('ann');
    addSignal(1);
    const readOnly = (await make('ann', { instruction: 'Review my open trades.', every_minutes: 60 })).data.automations[0];
    due(readOnly.id);
    // This automation is read-only, so the trade the AI tries to open is refused.
    ai = [
      { thought: 'Try to follow the signal.', tool: 'follow_signal', args: { signal_id: 1 }, reply: '' },
      { thought: 'Not allowed; report only.', tool: 'performance', args: {}, reply: '' },
      done('No open trades and no finished trades yet.'),
    ];
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 1 });
    expect(count('SELECT COUNT(*) AS n FROM member_positions')).toBe(0);
    const saved = (await autos('ann')).data.automations[0];
    expect(saved).toMatchObject({ last_status: 'ok', last_summary: 'No open trades and no finished trades yet.', run_count: 1 });
    expect(saved.last_run_at).toBeTruthy();
    expect(Date.parse(saved.next_run_at)).toBeGreaterThan(Date.now());
    expect(aiPrompts[0]).toContain('THIS IS AN AUTOMATION RUN');
    expect(aiPrompts[0]).toContain('Automation name: Morning briefing');
    expect(aiPrompts[0]).toContain('Changes allowed: no');
    expect(aiPrompts[0]).toContain('Name: Name ann');
    expect(aiPrompts[0]).not.toContain('follow_signal');
    const runs = (await autos('ann')).data.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      automation_id: readOnly.id,
      title: 'Morning briefing',
      status: 'ok',
      summary: 'No open trades and no finished trades yet.',
      steps: [{ tool: 'follow_signal', ok: false, detail: 'Changes are not allowed in this run. Only read tools can be used.' }, { tool: 'performance', ok: true, label: 'Read trade results' }],
    });
    // It is no longer due, so the next background call does no work and makes no AI call.
    const calls = aiCalls;
    expect(await runDueAutomations(env)).toEqual({ ran: 0, ok: 0 });
    expect(aiCalls).toBe(calls);

    // A triage automation that allows changes opens the trade itself.
    const triage = (await make('ann', { name: 'Signal triage', instruction: 'Open clear buy signals.', every_minutes: 30, allow_changes: true })).data.automations.find((x: any) => x.name === 'Signal triage');
    expect(triage).toMatchObject({ allow_changes: true, daily_at: '' });
    due(triage.id);
    aiPrompts = [];
    ai = [{ thought: 'Signal 1 is a clear BTC buy; open it.', tool: 'follow_signal', args: { signal_id: 1 }, reply: '' }, done('I opened the BTC trade from signal 1.')];
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 1 });
    expect(position('ann')).toMatchObject({ status: 'open', signal_id: 1 });
    expect(aiPrompts[0]).toContain('Changes allowed: yes');
    expect(aiPrompts[0]).toContain('follow_signal');
    expect((await autos('ann')).data.runs[0]).toMatchObject({
      automation_id: triage.id,
      title: 'Signal triage',
      status: 'ok',
      summary: 'I opened the BTC trade from signal 1.',
      steps: [{ tool: 'follow_signal', ok: true, label: 'Follow signal #1', detail: expect.stringContaining('BTC trade #') }],
    });
  });

  it('lets an owner automation that allows changes act in live mode, and tells the AI real money is on', async () => {
    await setMeta(env, 'settings', JSON.stringify({ mode: 'live' }));
    const auto = (await make('owner', { name: 'Live triage', instruction: 'Turn off auto trading when the market is bad.', every_minutes: 30, allow_changes: true })).data.automations[0];
    expect(auto.allow_changes).toBe(true);
    due(auto.id);
    ai = [{ thought: 'Turn off auto trading.', tool: 'update_settings', args: { follow_new: false }, reply: '' }, done('Automatic trading is off.')];
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 1 });
    expect(aiPrompts[0]).toContain('REAL MONEY');
    expect(aiPrompts[0]).toContain('Changes allowed: yes (real money');
    expect(aiPrompts[0]).toContain('open_trade');
    expect(JSON.parse(await getMetaText(env, 'settings')).follow_new).toBe(false);
    expect((await autos('owner')).data.runs[0]).toMatchObject({
      title: 'Live triage',
      status: 'ok',
      steps: [{ tool: 'update_settings', ok: true, label: 'Change trading settings' }],
    });
    expect((await autos('owner')).data.automations[0]).toMatchObject({ last_status: 'ok', last_summary: 'Automatic trading is off.' });
  });

  it('lets the chat agent set up and change automations on practice money', async () => {
    await join('ann');
    await giveAiKey('ann');
    ai = [
      { thought: 'Create the automation.', tool: 'create_automation', args: { name: 'Evening wrap', instruction: 'Tell me how the day went.', daily_at: '21:00', weekdays_only: true, allow_changes: false }, reply: '' },
      { thought: 'Saved.', tool: null, args: {}, reply: 'I set up Evening wrap on weekdays at 21:00 UTC.' },
    ];
    const res = await call('ann', '/api/agent', { message: 'Give me an evening wrap on weekdays' });
    expect(res.status).toBe(200);
    expect(res.data.changed).toBe(1);
    expect(res.data.messages[1].steps).toMatchObject([{ tool: 'create_automation', ok: true, label: 'Create automation "Evening wrap"', detail: 'Automation "Evening wrap" created: Weekdays at 21:00 UTC, read only.' }]);
    const list = (await autos('ann')).data.automations;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Evening wrap', daily_at: '21:00', weekdays_only: true, allow_changes: false, enabled: true });

    // Turn it off, then list automations so the AI sees the real state from the tool.
    aiPrompts = [];
    ai = [
      { thought: 'Turn it off.', tool: 'update_automation', args: { id: list[0].id, enabled: false }, reply: '' },
      { thought: 'Check the list.', tool: 'list_automations', args: {}, reply: '' },
      done('Evening wrap is off.'),
    ];
    const off = await call('ann', '/api/agent', { message: 'Turn off my evening wrap' });
    expect(off.data.changed).toBe(1);
    expect((await autos('ann')).data.automations[0].enabled).toBe(false);
    expect(off.data.messages[1].steps[0].detail).toBe('Automation "Evening wrap" is now off, Weekdays at 21:00 UTC, read only.');
    expect(aiPrompts[2]).toContain('"name":"Evening wrap"');
    expect(aiPrompts[2]).toContain('"enabled":false');
  });

  it('claims a due automation before running it, one per background call, so it cannot run twice', async () => {
    await join('ann');
    await giveAiKey('ann');
    const a = (await make('ann', { every_minutes: 60 })).data.automations[0];
    const b = (await make('ann', { name: 'Second task', every_minutes: 60 })).data.automations.find((x: any) => x.name === 'Second task');
    raw.prepare(`UPDATE agent_automations SET next_run_at = ?`).run(iso(-5));
    ai = [done('All checked.')];

    // One automation per call keeps a cron ping short; the other stays due for the next call.
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 1 });
    expect(aiCalls).toBe(1);
    expect((await autos('ann')).data.runs.map((r: any) => r.title)).toEqual(['Morning briefing']);
    expect((await autos('ann')).data.automations.find((x: any) => x.id === a.id).last_status).toBe('ok');
    expect((await autos('ann')).data.automations.find((x: any) => x.id === b.id).last_status).toBeNull();
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 1 });
    expect(aiCalls).toBe(2);
    expect((await autos('ann')).data.runs.map((r: any) => r.title).sort()).toEqual(['Morning briefing', 'Second task']);
    expect(await runDueAutomations(env)).toEqual({ ran: 0, ok: 0 });

    // A second scheduler holding the same stale row cannot claim it again.
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(iso(-5), a.id);
    const stale = (await autos('ann')).data.automations.find((x: any) => x.id === a.id);
    expect(await claimDueAutomation(env, stale, Date.now())).toBe(true);
    expect(await claimDueAutomation(env, stale, Date.now())).toBe(false);
    expect((await autos('ann')).data.automations.find((x: any) => x.id === a.id).next_run_at).not.toBe(iso(-5));
    expect(await runDueAutomations(env)).toEqual({ ran: 0, ok: 0 });
    expect(aiCalls).toBe(2);

    // Run now on an automation that is already due claims it too, so the next cron call does not repeat it.
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(iso(-5), b.id);
    const manual = await call('ann', '/api/automations', { action: 'run', id: b.id });
    expect(manual.status).toBe(200);
    expect(manual.data.ok).toBe(true);
    expect(await runDueAutomations(env)).toEqual({ ran: 0, ok: 0 });
    expect(aiCalls).toBe(3);
    expect(Date.parse((await autos('ann')).data.automations.find((x: any) => x.id === b.id).next_run_at)).toBeGreaterThan(Date.now());
  });

  it('skips when the agent is off for members, stops at the daily limit, and Run now keeps the schedule', async () => {
    await join('ann');
    await giveAiKey('ann');
    const auto = (await make('ann', { every_minutes: 60 })).data.automations[0];

    // Owner switch off: members cannot add, change or run automations, and the due run is skipped without an AI call.
    await setMeta(env, 'signup', JSON.stringify({ chat: false }));
    expect((await make('ann', { name: 'Blocked', instruction: 'Should not be saved.' })).status).toBe(403);
    expect((await call('ann', '/api/automations', { action: 'update', id: auto.id, enabled: false })).status).toBe(403);
    expect((await call('ann', '/api/automations', { action: 'delete', id: auto.id })).status).toBe(403);
    due(auto.id);
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 0 });
    expect(aiCalls).toBe(0);
    expect((await autos('ann')).data.automations[0]).toMatchObject({ last_status: 'skipped', last_summary: 'Skipped: the agent is switched off for members.' });
    expect(Date.parse((await autos('ann')).data.automations[0].next_run_at)).toBeGreaterThan(Date.now());
    expect((await call('ann', '/api/automations', { action: 'run', id: auto.id })).status).toBe(403);

    // Six finished runs today use up the member's daily allowance.
    await setMeta(env, 'signup', JSON.stringify({ chat: true }));
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 6; i++) raw.prepare(`INSERT INTO agent_runs (user_id, automation_id, title, status, summary, steps, created_at) VALUES ('ann', ?, 'Morning briefing', 'ok', 'done', '[]', ?)`).run(auto.id, nowIso);
    due(auto.id);
    expect(await runDueAutomations(env)).toEqual({ ran: 1, ok: 0 });
    expect(aiCalls).toBe(0);
    const capped = (await autos('ann')).data.automations[0];
    expect(capped.last_status).toBe('skipped');
    expect(capped.last_summary).toContain('used all 6 automation runs for today');
    expect((await autos('ann')).data.runs[0]).toMatchObject({ status: 'skipped', summary: expect.stringContaining('used all 6 automation runs for today') });
    expect((await call('ann', '/api/automations', { action: 'run', id: auto.id })).status).toBe(429);

    // Run now works, records the run, and does not move the schedule.
    raw.exec(`DELETE FROM agent_runs`);
    const keep = iso(120);
    raw.prepare(`UPDATE agent_automations SET next_run_at = ? WHERE id = ?`).run(keep, auto.id);
    ai = [done('All good on your desk.')];
    const run = await call('ann', '/api/automations', { action: 'run', id: auto.id });
    expect(run.status).toBe(200);
    expect(run.data).toMatchObject({ ok: true, message: 'Morning briefing: All good on your desk.' });
    expect(run.data.automations[0]).toMatchObject({ next_run_at: keep, last_status: 'ok', last_summary: 'All good on your desk.' });
    expect(run.data.runs[0]).toMatchObject({ title: 'Morning briefing', status: 'ok', summary: 'All good on your desk.' });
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

  it('deletes chat, automations, runs, alerts and public name with the account', async () => {
    await join('ann');
    await giveAiKey('ann');
    ai = { thought: 'Answer.', tool: null, args: {}, reply: 'hi' };
    await call('ann', '/api/agent', { message: 'hi' });
    const made = await call('ann', '/api/automations', { action: 'create', name: 'Morning briefing', instruction: 'Say hello.', daily_at: '08:00' });
    const ran = await call('ann', '/api/automations', { action: 'run', id: made.data.automations[0].id });
    expect(ran.data.runs[0]).toMatchObject({ status: 'ok', summary: 'hi' });
    await call('ann', '/api/alerts', { action: 'add', pair: 'BTC', price: 110 });
    await call('ann', '/api/board', { action: 'join', nick: 'Ann' });
    expect(count('SELECT COUNT(*) AS n FROM agent_runs')).toBe(1);
    await call('ann', '/api/account/delete', { confirm: 'DELETE' });
    for (const t of ['agent_chats', 'agent_automations', 'agent_runs', 'price_alerts', 'leaderboard']) expect(count(`SELECT COUNT(*) AS n FROM ${t}`)).toBe(0);
  });
});
