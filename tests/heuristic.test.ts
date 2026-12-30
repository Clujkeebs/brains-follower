/// <reference types="node" />
// Tests for the rule fallback trader (heuristic provider) and the API-shape fixes:
//   - heuristicCall unit rules (reward:risk, stop distance, momentum, reach, late entry, hype)
//   - followSignal with every AI provider down: fallback on opens a marked paper trade,
//     fallback off keeps "no AI answer = no trade"
//   - /api/trade leverage 0 means the most the pair allows (README shape)
//   - /api/positions/:id/edit accepts stop_loss / take_profits (snake_case, like /api/trade)
//   - /api/alerts accepts {pair, price} without an action field (README shape)
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapSignal } from '../src/worker/db';
import { approveSignal, followSignal } from '../src/worker/core';
import { heuristicCall } from '../src/worker/ai/heuristic';
import { runEntryCall } from '../src/worker/core/exec';
import { makePriceContext } from '../src/worker/prices';
import type { AiCall } from '../src/lib/types';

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

function seedPost(id: number, text: string): void {
  const at = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images) VALUES (?, ?, 'brainssignals', ?, ?, ?, 1, NULL, ?, ?, NULL, '[]')`,
    )
    .run(`brainssignals:${id}`, id, text, at, `https://t.me/brainssignals/${id}`, at, at);
}

function seedSignal(id: number, over: Partial<{ stop_loss: number; take_profits: string; direction: string }> = {}): number {
  const s = { stop_loss: 90, take_profits: '[110,120]', direction: 'long', ...over };
  const at = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'brainssignals', ?, 'signal', 'BTC', ?, 'limit', 100, ?, ?, 0.9, 0, '[]', 'new', ?)`,
    )
    .run(`brainssignals:${id}`, id, s.direction, s.stop_loss, s.take_profits, at);
  return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${id}`) as { id: number }).id);
}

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

/** Every AI provider answers HTTP 400: the desk is offline. */
function stubAiDown(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input));
      const kr = krakenPublic(url, 100);
      if (kr) return kr;
      return jsonRes({ error: { message: 'cooling down' } }, 400);
    }),
  );
}

const goodMarket = { price: 100, change1hPct: 0.5, change24hPct: 2, high24h: 101.5, low24h: 93, rangePosPct: 85, candles: 30 };

describe('heuristicCall rules', () => {
  const base = {
    postText: '#BTC long Entry 100 SL 90 TP 110',
    direction: 'long' as const,
    stopLoss: 90,
    takeProfits: [110],
    stopPct: 10,
    firstTargetPct: 10,
    rewardRisk: 1.0,
    market: goodMarket,
  };

  it('executes a clean setup with a positive reason', () => {
    const d = heuristicCall(base);
    expect(d.call).toBe('execute');
    expect(d.confidence).toBe(0.55);
    expect(d.reason).toMatch(/Rule fallback/);
  });

  it('skips guaranteed-profit language', () => {
    const d = heuristicCall({ ...base, postText: '#BTC long guaranteed 100% profit SL 90 TP 110' });
    expect(d.call).toBe('skip');
    expect(d.reason).toMatch(/guaranteed-profit/);
  });

  it('skips a reward:risk below 1 (and honors a stricter owner minimum)', () => {
    const low = heuristicCall({ ...base, rewardRisk: 0.5, firstTargetPct: 5 });
    expect(low.call).toBe('skip');
    expect(low.reason).toMatch(/reward:risk/);
    const strict = heuristicCall({ ...base, rewardRisk: 1.2, ownerMinRewardRisk: 2 });
    expect(strict.call).toBe('skip');
    expect(strict.reason).toMatch(/below 2/);
  });

  it('skips a stop that is noise or careless', () => {
    expect(heuristicCall({ ...base, stopPct: 0.1 }).reason).toMatch(/noise/);
    expect(heuristicCall({ ...base, stopPct: 30 }).reason).toMatch(/too far/);
  });

  it('skips a long while both time frames fell steeply (knife catching), and the reverse for a short', () => {
    const long = heuristicCall({ ...base, market: { ...goodMarket, change1hPct: -4, change24hPct: -10 } });
    expect(long.call).toBe('skip');
    expect(long.reason).toMatch(/against a long/);
    const short = heuristicCall({ ...base, direction: 'short', market: { ...goodMarket, change1hPct: 4, change24hPct: 10 } });
    expect(short.call).toBe('skip');
    expect(short.reason).toMatch(/against a short/);
  });

  it('skips a first target much further than the 24h range', () => {
    const d = heuristicCall({ ...base, market: { ...goodMarket, high24h: 101, low24h: 99 }, takeProfits: [140] });
    expect(d.call).toBe('skip');
    expect(d.reason).toMatch(/too far to reach/);
  });

  it('skips a late entry: the price is already close to the first target', () => {
    const d = heuristicCall({ ...base, stopLoss: 95, stopPct: 5, takeProfits: [101], firstTargetPct: 1, market: { ...goodMarket, high24h: 101, low24h: 93 } });
    expect(d.call).toBe('skip');
    expect(d.reason).toMatch(/late entry/);
  });

  it('skips when there is no valid take profit at all', () => {
    const d = heuristicCall({ ...base, takeProfits: [], rewardRisk: null });
    expect(d.call).toBe('skip');
    expect(d.reason).toMatch(/no valid take profit/);
  });
});

describe('rule fallback in followSignal (every AI provider down)', () => {
  const run = async (messageId: number) => {
    seedPost(messageId, '#BTC long\nEntry 100\nSL 96\nTP 104, 108');
    const id = seedSignal(messageId, { stop_loss: 96, take_profits: '[104,108]' });
    const settings = await loadSettings(env);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(id) as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    return id;
  };

  it('opens a marked paper trade when the fallback is on', async () => {
    stubAiDown();
    await setSettings({ heuristic_fallback: true });
    const id = await run(1);
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(id) as Record<string, unknown>);
    expect(sig.follow_status).toBe('followed');
    const pos = raw.prepare(`SELECT * FROM positions WHERE signal_id = ?`).get(id) as { note: string | null; mode: string };
    expect(pos).toBeTruthy();
    expect(pos.mode).toBe('paper');
    expect(pos.note).toMatch(/rule fallback, AI offline/);
    const call = sig.ai_call as unknown as AiCall;
    expect(call.lock?.provider).toBe('heuristic');
    expect(call.recheck?.provider).toBe('heuristic');
    expect(call.final).toBe('execute');
  });

  it('still takes no trade when the fallback is off (no AI answer = no trade)', async () => {
    stubAiDown();
    await setSettings({ heuristic_fallback: false });
    const id = await run(2);
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(id) as Record<string, unknown>);
    expect(sig.follow_status).toBe('ai_unavailable');
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get() as { n: number }).toMatchObject({ n: 0 });
  });

  it('the fallback re-check can still skip at the fresh price (a moved market flips the call)', async () => {
    // Lock price 100, then the fresh re-check price is 103.5: only 0.5% left to the first
    // target 104 while the stop is 7.5% away: reward:risk 0.07, the re-check flips to SKIP.
    let tickers = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(typeof input === 'string' ? input : String((input as { url?: string }).url ?? input));
        if (url.pathname === '/0/public/Ticker') tickers++;
        const kr = krakenPublic(url, tickers <= 1 ? 100 : 103.5);
        if (kr) return kr;
        return jsonRes({ error: { message: 'cooling down' } }, 400);
      }),
    );
    await setSettings({ heuristic_fallback: true });
    const id = await run(3);
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(id) as Record<string, unknown>);
    expect(sig.follow_status).toBe('ai_skipped');
    expect(sig.follow_note).toMatch(/reversed/);
    expect(sig.follow_note).toMatch(/reward:risk 0.07/);
    expect(raw.prepare(`SELECT COUNT(*) AS n FROM positions`).get() as { n: number }).toMatchObject({ n: 0 });
  });

  it('min AI confidence desk rule also gates fallback trades', async () => {
    stubAiDown();
    await setSettings({ heuristic_fallback: true, min_ai_confidence_pct: 70 });
    const id = await run(4);
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(id) as Record<string, unknown>);
    expect(sig.follow_status).toBe('ai_skipped');
    expect(sig.follow_note).toMatch(/confidence 55%/);
  });
});

describe('runEntryCall fallback details', () => {
  it('marks the call with provider heuristic and keeps the fresh re-check price', async () => {
    stubAiDown();
    await setSettings({ heuristic_fallback: true });
    const ref = await makePriceContext(env).resolve('BTC');
    expect(ref).toBeTruthy();
    const sig = { id: 1, uid: 'brainssignals:9', channel: 'brainssignals', message_id: 9, kind: 'signal', pair: 'BTC', direction: 'long', entry_type: 'limit', entry: 100, entry_low: null, entry_high: null, stop_loss: 96, take_profits: [104, 108], leverage: null, confidence: 0.9, needs_review: false, issues: [], suggested_capital_pct: null, follow_status: 'new', follow_note: null, management: null, parsed_at: new Date().toISOString(), ai_review: null, ai_call: null, post: null } as never;
    const call = await runEntryCall(env, {
      sig,
      postText: '#BTC long\nEntry 100\nSL 96\nTP 104, 108',
      mode: 'paper',
      settings: await loadSettings(env),
      ref: ref!,
      price: 100,
      stopLoss: 96,
      takeProfits: [104, 108],
      droppedTakeProfits: 0,
      freeCash: 50,
      notional: 50,
      qty: 0.5,
      openPositions: [],
    });
    expect(call.final).toBe('execute');
    expect(call.lock?.provider).toBe('heuristic');
    expect(call.recheck?.provider).toBe('heuristic');
    expect(call.recheck_price).toBeGreaterThan(0);
    expect(call.error).toBeNull();
  });
});

async function setSettings(patch: Record<string, unknown>): Promise<void> {
  const current = JSON.parse((raw.prepare(`SELECT value FROM meta WHERE key = 'settings'`).get() as { value: string } | undefined)?.value ?? '{}');
  raw.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ ...current, ...patch }));
}
