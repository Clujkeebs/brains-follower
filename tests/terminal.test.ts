/// <reference types="node" />
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal } from '../src/worker/db';
import {
  addDeskTerminal,
  buildState,
  handleTerminalWebhookRequest,
  ingestTerminalWebhook,
  loadTerminals,
  pollTerminalFeeds,
  removeDeskTerminal,
  runSync,
  setDeskTerminalEnabled,
  testDeskTerminal,
  updateSettings,
} from '../src/worker/core';
import { addCustomModel } from '../src/worker/ai';
import {
  MAX_TERMINALS,
  isTerminalChannel,
  normalizeTerminalFeedUrl,
  normalizeTerminalInput,
  normalizeTerminalList,
  slugifyTerminalName,
  terminalChannel,
  terminalIdFromChannel,
} from '../src/config/terminals';
import { extractTerminalItems, normalizeTerminalCall } from '../src/lib/terminal';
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
      raw.exec(
    `DELETE FROM post_changes; DELETE FROM post_revisions; DELETE FROM events; DELETE FROM live_log; DELETE FROM positions; DELETE FROM signals; DELETE FROM posts; DELETE FROM analytics_daily; DELETE FROM meta;`,
  );
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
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
const reviewReply = () =>
  jsonRes({ choices: [{ message: { content: JSON.stringify({ verdict: 'take', confidence: 82, summary: 'Clean setup', reasons: ['test'], image_read: '' }) } }] });

type FetchRecord = { url: string; body: string; headers: Record<string, string> };
function stub(handler: (url: URL, body: string, headers: Record<string, string>) => Response | undefined): FetchRecord[] {
  const calls: FetchRecord[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input);
      const url = new URL(rawUrl);
      const body = typeof init?.body === 'string' ? init.body : '';
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = String(v);
      calls.push({ url: url.toString(), body, headers });
      const res = handler(url, body, headers);
      if (!res) throw new Error(`Unexpected fetch in test: ${url}`);
      return res;
    }),
  );
  return calls;
}

function rawSignal(uid: string): Record<string, unknown> | undefined {
  return raw.prepare(`SELECT s.*, p.text AS post_text, p.url AS post_url, p.channel AS post_channel FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.uid = ?`).get(uid) as Record<string, unknown> | undefined;
}

async function settingsWith(over: Partial<Settings>): Promise<Settings> {
  return { ...(await loadSettings(env)), ...over };
}

describe('terminal config', () => {
  it('builds a connection with a slug id, an upper-case key env and a random secret', () => {
    const t = normalizeTerminalInput({ name: 'GMGN calls', feedUrl: 'https://gmgn.example/signals', keyEnv: 'gmgn_api_key', secret: '', enabled: true }, []);
    expect(t.id).toBe('gmgn-calls');
    expect(t.name).toBe('GMGN calls');
    expect(t.feedUrl).toBe('https://gmgn.example/signals');
    expect(t.keyEnv).toBe('GMGN_API_KEY');
    expect(t.secret).toMatch(/^[0-9a-f]{48}$/);
    expect(t.enabled).toBe(true);
    expect(terminalChannel(t.id)).toBe('terminal:gmgn-calls');
    expect(isTerminalChannel('terminal:gmgn-calls')).toBe(true);
    expect(isTerminalChannel('gmgn')).toBe(false);
    expect(isTerminalChannel(null)).toBe(false);
    expect(terminalIdFromChannel('terminal:gmgn-calls')).toBe('gmgn-calls');
    expect(terminalIdFromChannel('gmgn')).toBe('');
    expect(slugifyTerminalName('  My Bot!!  ')).toBe('my-bot');
    expect(slugifyTerminalName('***')).toBe('terminal');
  });

  it('rejects bad names, URLs, key env names and short secrets', () => {
    expect(() => normalizeTerminalInput({ name: '   ' }, [])).toThrow(/name is required/i);
    expect(normalizeTerminalFeedUrl('ftp://example.com/feed')).toBeNull();
    expect(normalizeTerminalFeedUrl('https://user:pass@example.com/feed')).toBeNull();
    expect(normalizeTerminalFeedUrl('not a url')).toBeNull();
    expect(() => normalizeTerminalInput({ name: 'A', feedUrl: 'ftp://example.com/x' }, [])).toThrow(/Feed URL/);
    for (const bad of ['GMGN_SECRET', 'KRAKEN_API_KEY', 'CRON_KEY', 'OWNER_TOKEN', 'GMGN_PASSWORD', 'MY_KEY_NAME']) {
      expect(() => normalizeTerminalInput({ name: 'A', keyEnv: bad }, [])).toThrow(/Key env name/);
    }
    expect(() => normalizeTerminalInput({ name: 'A', secret: 'short' }, [])).toThrow(/Webhook secret/);
    expect(() => normalizeTerminalInput({ name: 'A', secret: 'has spaces and is long enough' }, [])).toThrow(/Webhook secret/);
  });

  it('keeps the current secret on update, allows rotation, unique ids, and drops bad stored rows', () => {
    const first = normalizeTerminalInput({ name: 'Axiom', feedUrl: 'https://a.example/feed' }, []);
    const updated = normalizeTerminalInput({ name: 'Axiom', feedUrl: 'https://b.example/feed' }, [first], first);
    expect(updated.id).toBe(first.id);
    expect(updated.secret).toBe(first.secret);
    expect(updated.feedUrl).toBe('https://b.example/feed');
    const rotated = normalizeTerminalInput({ name: 'Axiom', secret: 'new-secret-1234567890' }, [first], first);
    expect(rotated.secret).toBe('new-secret-1234567890');
    const second = normalizeTerminalInput({ name: 'Axiom' }, [first]);
    expect(second.id).toBe('axiom-2');
    const list = normalizeTerminalList([
      first,
      { ...first, name: 'dupe' },
      { id: 'bad id!', name: 'x', secret: 'aaaaaaaaaaaaaaaa' },
      { id: 'ok', name: 'OK', secret: 'bbbbbbbbbbbbbbbb', keyEnv: 'KRAKEN_API_KEY' },
      null,
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('axiom');
  });
});

describe('terminal call normalizer', () => {
  it('turns a structured GMGN-style call into a clean market-long signal with token details', () => {
    const call = normalizeTerminalCall(
      {
        id: 'call-1',
        token: { symbol: 'WIF', address: 'EKpFFZS6x8yF1oJ6cZ1o3n4aGg5tYq9hVp2bWm7kLx9a', chain: 'solana', name: 'dogwifhat' },
        side: 'buy',
        stopLoss: '1.9',
        targets: [2.5, '3.0'],
        url: 'https://gmgn.ai/sol/token/abc',
      },
      { sourceName: 'GMGN calls', now: NOW },
    );
    expect(call).not.toBeNull();
    if (!call) return;
    expect(call.externalId).toBe('call-1');
    expect(call.structured).toBe(true);
    expect(call.postedAt).toBe(new Date(NOW).toISOString());
    expect(call.url).toBe('https://gmgn.ai/sol/token/abc');
    expect(call.parsed).toMatchObject({
      kind: 'signal',
      pair: 'WIF',
      direction: 'long',
      entryType: 'market',
      entry: null,
      stopLoss: 1.9,
      takeProfits: [2.5, 3],
      leverage: null,
      needsReview: false,
      issues: [],
      confidence: 0.93,
    });
    expect(call.text).toContain('#WIF long');
    expect(call.text).toContain('Name: dogwifhat');
    expect(call.text).toContain('Chain: solana');
    expect(call.text).toContain('Contract: EKpFFZS6x8yF1oJ6cZ1o3n4aGg5tYq9hVp2bWm7kLx9a');
    expect(call.text).toContain('Entry: market');
    expect(call.text).toContain('SL: 1.9');
    expect(call.text).toContain('TP: 2.5, 3');
    expect(call.text).toContain('Source: GMGN calls · solana');
  });

  it('handles limit entries, short targets, ranges and a single-sided zone', () => {
    const limit = normalizeTerminalCall({ pair: 'ETH/USDT', side: 'sell', entry: '100', stop: '110', tps: '90, 80' }, { sourceName: 'Bot', now: NOW });
    expect(limit?.parsed).toMatchObject({ pair: 'ETH', direction: 'short', entryType: 'limit', entry: 100, stopLoss: 110, takeProfits: [90, 80], needsReview: false, confidence: 0.95 });
    expect(limit?.text).toContain('Entry: 100');

    const range = normalizeTerminalCall({ symbol: 'SOL', direction: 'long', entryLow: 90, entryHigh: 95, stopLoss: 80, takeProfits: [120, 140] }, { sourceName: 'Bot', now: NOW });
    expect(range?.parsed).toMatchObject({ pair: 'SOL', entryType: 'range', entry: null, entryLow: 90, entryHigh: 95, stopLoss: 80, takeProfits: [120, 140], needsReview: false });
    expect(range?.text).toContain('Entry: 90 - 95');

    const single = normalizeTerminalCall({ symbol: 'SOL', direction: 'long', entryLow: 92, entryHigh: 92, stopLoss: 80, takeProfits: [120] }, { sourceName: 'Bot', now: NOW });
    expect(single?.parsed).toMatchObject({ entryType: 'limit', entry: 92, needsReview: false });

    const badSide = normalizeTerminalCall({ pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [80, 120] }, { sourceName: 'Bot', now: NOW });
    expect(badSide?.parsed.needsReview).toBe(true);
    expect(badSide?.parsed.issues.join(' ')).toContain('Take profit 80 is on the wrong side of the long stop');
    expect(badSide?.parsed.takeProfits).toEqual([120]);
  });

  it('flags missing pieces as needs review instead of guessing', () => {
    const call = normalizeTerminalCall({ symbol: 'WIF', side: 'long', chain: 'solana' }, { sourceName: 'GMGN', now: NOW });
    expect(call?.parsed.kind).toBe('signal');
    expect(call?.parsed.needsReview).toBe(true);
    expect(call?.parsed.issues).toEqual(expect.arrayContaining(['Stop loss not found', 'No take profit found']));
    expect(call?.parsed.confidence).toBeLessThan(0.75);
    expect(call?.parsed.stopLoss).toBeNull();
    expect(call?.text).toContain('#WIF long');
    expect(call?.text).toContain('Chain: solana');
  });

  it('parses text-only calls, appends token details, and hashes a stable id when no id is given', () => {
    const rawText = '#BTC long\nEntry market\nSL 90\nTP 110, 120';
    const call = normalizeTerminalCall(
      { text: rawText, timestamp: '2020-01-01T00:00:00Z', tokenAddress: '0xabc123456789', chain: 'solana', url: 'https://scan.example/tx/1' },
      { sourceName: 'Local bot', now: NOW },
    );
    expect(call?.structured).toBe(false);
    expect(call?.parsed).toMatchObject({ kind: 'signal', pair: 'BTC', direction: 'long', entryType: 'market', stopLoss: 90, takeProfits: [110, 120], needsReview: false });
    expect(call?.text.startsWith(rawText)).toBe(true);
    expect(call?.text).toContain('Source: Local bot · solana');
    expect(call?.text).toContain('Contract: 0xabc123456789');
    expect(call?.postedAt).toBe('2020-01-01T00:00:00.000Z');
    expect(call?.externalId).toMatch(/^h:[0-9a-f]{16}$/);
    const same = normalizeTerminalCall({ text: rawText, tokenAddress: '0xabc123456789', chain: 'solana' }, { sourceName: 'Local bot', now: NOW });
    const other = normalizeTerminalCall({ text: '#ETH long\nEntry market\nSL 80\nTP 100' }, { sourceName: 'Local bot', now: NOW });
    expect(same?.externalId).toBe(call?.externalId);
    expect(other?.externalId).not.toBe(call?.externalId);
  });

  it('clamps future timestamps and handles wrappers, arrays and empty items', () => {
    const future = normalizeTerminalCall({ id: 'f', text: '#BTC long\nEntry market\nSL 90\nTP 110', timestamp: NOW + 24 * 3600_000 }, { sourceName: 'Bot', now: NOW });
    expect(future?.postedAt).toBe(new Date(NOW).toISOString());

    expect(extractTerminalItems([{ id: 1 }, { id: 2 }])).toHaveLength(2);
    expect(extractTerminalItems({ signals: [{ id: 1 }] })).toEqual([{ id: 1 }]);
    expect(extractTerminalItems({ data: { calls: [{ id: 2 }] } })).toEqual([{ id: 2 }]);
    expect(extractTerminalItems({ id: 'solo' })).toEqual([{ id: 'solo' }]);
    expect(extractTerminalItems('nope')).toEqual([]);

    expect(normalizeTerminalCall({ foo: 'bar' }, { sourceName: 'Bot', now: NOW })).toBeNull();
    expect(normalizeTerminalCall(null, { sourceName: 'Bot', now: NOW })).toBeNull();
    const noise = normalizeTerminalCall({ id: 'gm', text: 'gm everyone' }, { sourceName: 'Bot', now: NOW });
    expect(noise?.parsed.kind).toBe('noise');
    expect(noise?.parsed.needsReview).toBe(false);
  });
});

describe('terminal store and webhook', () => {
  it('adds, updates, toggles and removes terminals, enforces the limit and shows status', async () => {
    const withKey = { ...env, FEED_TEST_API_KEY: 'feed-key-value' } as unknown as Env;
    await addDeskTerminal(withKey, { name: 'GMGN calls', feedUrl: 'https://gmgn.example/feed', keyEnv: 'FEED_TEST_API_KEY' });
    let list = await loadTerminals(withKey);
    expect(list).toHaveLength(1);
    expect(list[0].keyEnv).toBe('FEED_TEST_API_KEY');
    const firstSecret = list[0].secret;

    await addDeskTerminal(withKey, { name: 'gmgn calls', feedUrl: 'https://gmgn.example/feed2', keyEnv: 'FEED_TEST_API_KEY' });
    list = await loadTerminals(withKey);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('gmgn-calls');
    expect(list[0].feedUrl).toBe('https://gmgn.example/feed2');
    expect(list[0].secret).toBe(firstSecret);

    await addDeskTerminal(withKey, { name: 'GMGN calls', feedUrl: 'https://gmgn.example/feed2', keyEnv: 'FEED_TEST_API_KEY', secret: 'my-new-secret-1234567890', enabled: false });
    list = await loadTerminals(withKey);
    expect(list[0].secret).toBe('my-new-secret-1234567890');
    expect(list[0].enabled).toBe(false);

    let state = await buildState(withKey);
    expect(state.terminals).toHaveLength(1);
    expect(state.terminals[0]).toMatchObject({
      id: 'gmgn-calls',
      name: 'GMGN calls',
      enabled: false,
      channel: 'terminal:gmgn-calls',
      feedUrl: 'https://gmgn.example/feed2',
      keyEnv: 'FEED_TEST_API_KEY',
      keySet: true,
      secretSet: true,
      webhookSecret: 'my-new-secret-1234567890',
      signal_count: 0,
    });
    const noKeyState = await buildState(env);
    expect(noKeyState.terminals[0].keySet).toBe(false);

    await setDeskTerminalEnabled(withKey, 'gmgn-calls', true);
    expect((await loadTerminals(withKey))[0].enabled).toBe(true);
    await expect(setDeskTerminalEnabled(withKey, 'missing', true)).rejects.toThrow(/Unknown terminal/);
    await expect(removeDeskTerminal(withKey, 'missing')).rejects.toThrow(/Unknown terminal/);
    await removeDeskTerminal(withKey, 'gmgn-calls');
    expect(await loadTerminals(withKey)).toEqual([]);

    for (let i = 1; i <= MAX_TERMINALS; i++) await addDeskTerminal(withKey, { name: `Terminal ${i}` });
    await expect(addDeskTerminal(withKey, { name: 'One too many' })).rejects.toThrow(/At most 5/);
  });

  it('rejects a wrong secret (401), a disabled terminal (403) and bad requests', async () => {
    await addDeskTerminal(env, { name: 'GMGN', secret: 'secret-aaaaaaaaaaaaaaaa' });
    await expect(ingestTerminalWebhook(env, 'wrong-secret-aaaaaaaa', { text: '#BTC long\nEntry market\nSL 90\nTP 110' })).rejects.toMatchObject({ status: 401 });
    await expect(ingestTerminalWebhook(env, '', { text: 'x' })).rejects.toMatchObject({ status: 401 });

    await setDeskTerminalEnabled(env, 'gmgn', false);
    await expect(ingestTerminalWebhook(env, 'secret-aaaaaaaaaaaaaaaa', { text: '#BTC long\nEntry market\nSL 90\nTP 110' })).rejects.toMatchObject({ status: 403 });
    await setDeskTerminalEnabled(env, 'gmgn', true);
    const bad = await ingestTerminalWebhook(env, 'secret-aaaaaaaaaaaaaaaa', { foo: 'bar' });
    expect(bad).toMatchObject({ accepted: 0, skipped: 1, newSignals: 0 });
    expect(bad.errors[0]).toMatch(/no signal fields or text/);

    const okReq = new Request('https://desk.example/api/terminal/webhook', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-aaaaaaaaaaaaaaaa', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bearer-1', text: '#BTC long\nEntry market\nSL 90\nTP 110', postedAt: '2020-01-01T00:00:00Z' }),
    });
    const res = await handleTerminalWebhookRequest(env, okReq);
    expect(res.accepted).toBe(1);
    expect(res.terminal.id).toBe('gmgn');

    const badJson = new Request('https://desk.example/api/terminal/webhook', { method: 'POST', headers: { 'x-terminal-secret': 'secret-aaaaaaaaaaaaaaaa' }, body: '{nope' });
    await expect(handleTerminalWebhookRequest(env, badJson)).rejects.toThrow(/valid JSON/);
    const big = new Request('https://desk.example/api/terminal/webhook', { method: 'POST', headers: { 'x-terminal-secret': 'secret-aaaaaaaaaaaaaaaa' }, body: 'x'.repeat(512 * 1024 + 1) });
    await expect(handleTerminalWebhookRequest(env, big)).rejects.toMatchObject({ status: 413 });
  });

  it('stores stale calls as history, dedupes by id and hash, and keeps terminal channels out of Telegram channels', async () => {
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    stub(() => jsonRes({ error: 'offline' }, 400));
    await addDeskTerminal(env, { name: 'GMGN calls', secret: 'secret-bbbbbbbbbbbbbbbb' });
    const nowIso = new Date().toISOString();
    const stale = { id: 'old-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120], postedAt: '2020-01-01T00:00:00Z' };
    const fresh = { id: 'new-1', symbol: 'WIF', side: 'long', chain: 'solana', contract: 'EKpFFZS6x8yF1oJ6cZ1o3n4aGg5tYq9hVp2bWm7kLx9a', postedAt: nowIso };

    const first = await ingestTerminalWebhook(env, 'secret-bbbbbbbbbbbbbbbb', { signals: [stale, fresh] });
    expect(first).toMatchObject({ accepted: 2, history: 1, duplicates: 0, skipped: 0, newSignals: 1 });
    expect(first.results[0]).toMatchObject({ externalId: 'old-1', history: true, status: 'backfill' });
    expect(first.results[0].note).toMatch(/Older than 15 minutes/);
    expect(first.results[1]).toMatchObject({ externalId: 'new-1', history: false, status: 'needs_review' });
    expect(first.results[1].note).toMatch(/Stop loss not found/);

    const oldRow = rawSignal('terminal:gmgn-calls:old-1');
    expect(oldRow).toBeTruthy();
    expect(oldRow?.channel).toBe('terminal:gmgn-calls');
    expect(oldRow?.post_channel).toBe('terminal:gmgn-calls');
    expect(oldRow?.post_text).toContain('Source: GMGN calls');
    expect(oldRow?.post_text).toContain('#BTC long');
    expect(mapSignal(oldRow as Record<string, unknown>).follow_status).toBe('backfill');
    const freshRow = rawSignal('terminal:gmgn-calls:new-1');
    expect(freshRow?.post_text).toContain('Contract: EKpFFZS6x8yF1oJ6cZ1o3n4aGg5tYq9hVp2bWm7kLx9a');
    expect(freshRow?.post_text).toContain('Source: GMGN calls · solana');

    const again = await ingestTerminalWebhook(env, 'secret-bbbbbbbbbbbbbbbb', { signals: [stale, fresh] });
    expect(again).toMatchObject({ accepted: 0, history: 0, duplicates: 2, skipped: 0, newSignals: 0 });
    expect(Number((raw.prepare(`SELECT COUNT(*) AS n FROM posts`).get() as { n: number }).n)).toBe(2);

    // A text-only call without an explicit id is deduped by its content hash.
    const textCall = { text: '#ETH long\nEntry market\nSL 80\nTP 100', postedAt: '2020-01-01T00:00:00Z' };
    const t1 = await ingestTerminalWebhook(env, 'secret-bbbbbbbbbbbbbbbb', textCall);
    const t2 = await ingestTerminalWebhook(env, 'secret-bbbbbbbbbbbbbbbb', textCall);
    expect(t1.accepted).toBe(1);
    expect(t2.duplicates).toBe(1);

    // One bad item in a batch is reported without dropping the good item.
    const mixed = await ingestTerminalWebhook(env, 'secret-bbbbbbbbbbbbbbbb', [{ foo: 'bar' }, { id: 'good-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110], postedAt: '2020-02-02T00:00:00Z' }]);
    expect(mixed).toMatchObject({ accepted: 1, skipped: 1 });
    expect(mixed.errors[0]).toMatch(/no signal fields or text/);
    expect(mixed.results[1]).toMatchObject({ externalId: 'good-1', history: true });

    const state = await buildState(env);
    expect(state.terminals[0].signal_count).toBe(4);
    expect(state.terminals[0].last_webhook_ok).toBe(true);
    expect(state.terminals[0].last_event_at).toBeTruthy();
    expect(state.channels.some((c) => c.handle.includes('terminal') || c.handle.includes('gmgn'))).toBe(false);
  });

  it('follows a fresh clean terminal call through AI research, the AI trade call and a paper position', async () => {
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    const calls = stub((url, body) => {
      if (url.hostname === 'localhost' && url.port === '11434') {
        if (url.pathname === '/v1/chat/completions') {
          if (body.includes('research reviewer')) return reviewReply();
          if (body.includes('RE-CHECK PASS')) return callReply('execute', 84);
          if (body.includes('You are the trader of an automated crypto signal desk')) return callReply('execute', 80);
        }
        return undefined;
      }
      return krakenPublic(url, 105);
    });
    await addDeskTerminal(env, { name: 'GMGN calls', secret: 'secret-cccccccccccccccc' });
    const res = await ingestTerminalWebhook(env, 'secret-cccccccccccccccc', {
      id: 'btc-call-1',
      token: { symbol: 'BTC', chain: 'bitcoin' },
      side: 'long',
      stopLoss: 90,
      takeProfits: [110, 120],
      postedAt: new Date().toISOString(),
    });
    expect(res.accepted).toBe(1);
    expect(res.newSignals).toBe(1);
    expect(res.results[0]).toMatchObject({ externalId: 'btc-call-1', history: false, status: 'followed' });
    expect(res.results[0].note).toMatch(/Paper position #\d+/);
    expect(calls.some((c) => c.url.startsWith('https://api.kraken.com'))).toBe(true);
    const row = rawSignal('terminal:gmgn-calls:btc-call-1');
    expect(row).toBeTruthy();
    const sig = mapSignal(row as Record<string, unknown>);
    expect(sig.follow_status).toBe('followed');
    expect(sig.ai_review?.verdict).toBe('take');
    const pos = raw.prepare(`SELECT pair, direction, channel, mode, status, ai_model FROM positions WHERE signal_id = ?`).get(sig.id) as Record<string, unknown>;
    expect(pos).toMatchObject({ pair: 'BTC', direction: 'long', channel: 'terminal:gmgn-calls', mode: 'paper', status: 'open', ai_model: 'llama3.1' });
  });

  it('marks a fresh call not_followed when auto-follow is off, after research, with no trade', async () => {
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    await updateSettings(env, { follow_new: false });
    let research = 0;
    const calls = stub((url, body) => {
      if (url.hostname === 'localhost' && url.port === '11434' && body.includes('research reviewer')) {
        research++;
        return reviewReply();
      }
      if (url.hostname === 'api.kraken.com') return krakenPublic(url, 105);
      return jsonRes({ error: 'offline' }, 400);
    });
    await addDeskTerminal(env, { name: 'Bot', secret: 'secret-dddddddddddddddd' });
    const res = await ingestTerminalWebhook(env, 'secret-dddddddddddddddd', { id: 'x', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110], postedAt: new Date().toISOString() });
    expect(res.accepted).toBe(1);
    expect(res.results[0]).toMatchObject({ status: 'not_followed' });
    expect(res.results[0].note).toMatch(/Automatic trading is off/);
    expect(research).toBe(1);
    // Research may read a Kraken price for context, but no trade call or position happens.
    expect(Number((raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get() as { n: number }).n)).toBe(0);
    expect(calls.some((c) => c.body.includes('RE-CHECK PASS'))).toBe(false);
  });
});

describe('terminal feeds', () => {
  it('polls a feed with its key, loads the first successful poll as history, then follows fresh calls', async () => {
    const keyedEnv = { ...env, FEED_TEST_API_KEY: 'feed-secret-value' } as unknown as Env;
    await addCustomModel(keyedEnv, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    await addDeskTerminal(keyedEnv, { name: 'GMGN feed', feedUrl: 'https://feed.example/signals', keyEnv: 'FEED_TEST_API_KEY', secret: 'webhook-secret-123456' });
    let phase = 1;
    const calls = stub((url, body) => {
      if (url.hostname === 'feed.example') {
        if (phase === 1) {
          return jsonRes({ signals: [{ id: 'hist-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120] }] });
        }
        return jsonRes({
          signals: [
            { id: 'hist-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120] },
            { id: 'new-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120], postedAt: new Date().toISOString() },
          ],
        });
      }
      if (url.hostname === 'localhost' && url.port === '11434' && body.includes('research reviewer')) return reviewReply();
      if (url.hostname === 'api.kraken.com') return jsonRes({ error: 'offline' }, 400);
      return jsonRes({ error: 'offline' }, 400);
    });

    const settings = await settingsWith({ follow_new: true });
    const first = await pollTerminalFeeds(keyedEnv, settings);
    expect(first).toMatchObject({ polled: 1, newSignals: 0, errors: [] });
    const feedCall = calls.find((c) => c.url === 'https://feed.example/signals');
    expect(feedCall?.headers.authorization).toBe('Bearer feed-secret-value');
    expect(feedCall?.headers['x-terminal-secret']).toBeUndefined();
    expect(mapSignal(rawSignal('terminal:gmgn-feed:hist-1') as Record<string, unknown>).follow_status).toBe('backfill');
    expect(rawSignal('terminal:gmgn-feed:new-1')).toBeUndefined();
    expect(calls.some((c) => c.url.includes('localhost'))).toBe(false);
    let state = await buildState(keyedEnv);
    expect(state.terminals[0]).toMatchObject({ last_poll_ok: true, last_poll_new: 0 });
    expect(state.terminals[0].bootstrapped_at).toBeTruthy();
    expect(state.terminals[0].signal_count).toBe(1);

    phase = 2;
    const second = await pollTerminalFeeds(keyedEnv, settings);
    expect(second).toMatchObject({ polled: 1, newSignals: 1, errors: [] });
    const fresh = mapSignal(rawSignal('terminal:gmgn-feed:new-1') as Record<string, unknown>);
    expect(fresh.follow_status).toBe('skipped_no_price');
    expect(fresh.ai_review?.verdict).toBe('take');
    state = await buildState(keyedEnv);
    expect(state.terminals[0]).toMatchObject({ last_poll_ok: true, last_poll_new: 1, signal_count: 2 });
    // A feed poll counts the poll only; runSync counts new signals once.
    const feedPolls = raw.prepare(`SELECT count FROM analytics_daily WHERE metric = 'terminal_feed_polls'`).get() as { count: number } | undefined;
    expect(feedPolls?.count).toBe(2);
    expect(raw.prepare(`SELECT count FROM analytics_daily WHERE metric = 'signals_new'`).get()).toBeUndefined();

    // Test connection fetches the feed without storing calls.
    const before = Number((raw.prepare(`SELECT COUNT(*) AS n FROM posts WHERE channel = 'terminal:gmgn-feed'`).get() as { n: number }).n);
    const test = await testDeskTerminal(keyedEnv, 'gmgn-feed');
    expect(test.ok).toBe(true);
    expect(test.message).toMatch(/HTTP 200 with 2 items/);
    const after = Number((raw.prepare(`SELECT COUNT(*) AS n FROM posts WHERE channel = 'terminal:gmgn-feed'`).get() as { n: number }).n);
    expect(after).toBe(before);
  });

  it('reports a missing feed key env and HTTP errors without marking the terminal bootstrapped', async () => {
    const keyedEnv = { ...env, FEED_TEST_API_KEY: 'feed-key' } as unknown as Env;
    await addDeskTerminal(keyedEnv, { name: 'No Key', feedUrl: 'https://nokey.example/feed', keyEnv: 'MISSING_FEED_API_KEY' });
    await addDeskTerminal(keyedEnv, { name: 'Broken Feed', feedUrl: 'https://broken.example/feed' });
    const calls = stub((url) => {
      if (url.hostname === 'broken.example') return jsonRes({ error: 'down' }, 503);
      if (url.hostname === 'nokey.example') return jsonRes([]);
      return undefined;
    });
    const poll = await pollTerminalFeeds(keyedEnv, await loadSettings(keyedEnv));
    expect(poll.polled).toBe(2);
    expect(poll.newSignals).toBe(0);
    expect(poll.errors).toEqual(expect.arrayContaining(['No Key: Key env MISSING_FEED_API_KEY is not set in the worker environment', 'Broken Feed: Feed answered HTTP 503']));
    expect(calls.some((c) => c.url.includes('nokey.example'))).toBe(false);
    expect(raw.prepare(`SELECT 1 FROM meta WHERE key LIKE 'terminal_bootstrapped:%'`).get()).toBeUndefined();
    const state = await buildState(keyedEnv);
    const noKey = state.terminals.find((t) => t.name === 'No Key');
    const broken = state.terminals.find((t) => t.name === 'Broken Feed');
    expect(noKey).toMatchObject({ keySet: false, last_poll_ok: false, bootstrapped_at: null });
    expect(noKey?.last_poll_error).toMatch(/MISSING_FEED_API_KEY/);
    expect(broken).toMatchObject({ last_poll_ok: false, bootstrapped_at: null });
    expect(broken?.last_poll_error).toContain('HTTP 503');
    expect((await testDeskTerminal(keyedEnv, 'no-key')).ok).toBe(false);
    expect((await testDeskTerminal(keyedEnv, 'broken-feed')).ok).toBe(false);
  });

  it('test connection reports a ready webhook for a webhook-only terminal and a warning when off', async () => {
    await addDeskTerminal(env, { name: 'Webhook only', secret: 'secret-eeeeeeeeeeeeeeee' });
    const ready = await testDeskTerminal(env, 'webhook-only');
    expect(ready.ok).toBe(true);
    expect(ready.message).toMatch(/Webhook is ready/);
    await setDeskTerminalEnabled(env, 'webhook-only', false);
    const off = await testDeskTerminal(env, 'webhook-only');
    expect(off.ok).toBe(false);
    expect(off.message).toMatch(/switched off/);
  });
});

describe('runSync with terminals', () => {
  it('accepts an enabled terminal instead of a Telegram channel, and treats no sources as a clean fresh state', async () => {
    stub(() => jsonRes({ error: 'offline' }, 400));
    raw.exec(`DELETE FROM meta;`);
    // No sources yet is a valid fresh desk, not a sync error: the cron stays 200 and the
    // failure counter stays clean. The dashboard's first-steps guidance tells the owner.
    let res = await runSync(env);
    expect(res.polled).toBe(true);
    expect(res.errors.some((e) => e.includes('No Telegram channels'))).toBe(false);
    const freshPoll = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = 'last_poll_result'`).get() as { value: string }).value) as { ok: boolean; error: string };
    expect(freshPoll.ok).toBe(true);
    expect(freshPoll.error).toBe('');

    // Reset sync markers and add one feed terminal. No Telegram channel is on.
    raw.exec(`DELETE FROM meta;`);
    await addDeskTerminal(env, { name: 'GMGN feed', feedUrl: 'https://feed.example/signals' });
    let feedRequests = 0;
    stub((url) => {
      if (url.hostname === 'feed.example') {
        feedRequests++;
        return jsonRes({ signals: [{ id: 'hist-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120] }] });
      }
      return jsonRes({ error: 'offline' }, 400);
    });
    res = await runSync(env);
    expect(res.errors).toEqual([]);
    expect(res.polled).toBe(true);
    expect(res.newPosts).toBe(0);
    expect(feedRequests).toBe(1);
    const okPoll = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = 'last_poll_result'`).get() as { value: string }).value) as { ok: boolean; error: string };
    expect(okPoll.ok).toBe(true);
    expect(mapSignal(rawSignal('terminal:gmgn-feed:hist-1') as Record<string, unknown>).follow_status).toBe('backfill');

    // A fresh feed call is counted once in analytics as signals_new, not again by the feed poll.
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    raw.exec(`DELETE FROM analytics_daily; DELETE FROM meta WHERE key IN ('last_poll_result', 'sync_lock', 'last_position_check');`);
    stub((url, body) => {
      if (url.hostname === 'feed.example') {
        return jsonRes({
          signals: [
            { id: 'hist-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120] },
            { id: 'new-1', pair: 'BTC', side: 'long', stopLoss: 90, takeProfits: [110, 120], postedAt: new Date().toISOString() },
          ],
        });
      }
      if (url.hostname === 'localhost' && url.port === '11434' && body.includes('research reviewer')) return reviewReply();
      return jsonRes({ error: 'offline' }, 400);
    });
    res = await runSync(env);
    expect(res.errors).toEqual([]);
    expect(res.newPosts).toBe(1);
    const newSignals = raw.prepare(`SELECT count FROM analytics_daily WHERE metric = 'signals_new'`).get() as { count: number } | undefined;
    expect(newSignals?.count).toBe(1);

    // A webhook-only terminal is a source too: switch off the feed and clear sync markers.
    await setDeskTerminalEnabled(env, 'gmgn-feed', false);
    await addDeskTerminal(env, { name: 'Webhook Bot', secret: 'secret-ffffffffffffffff' });
    raw.exec(`DELETE FROM meta WHERE key IN ('last_poll', 'last_poll_result', 'sync_lock');`);
    res = await runSync(env);
    expect(res.errors).toEqual([]);
    expect(res.polled).toBe(true);
  });
});
