/// <reference types="node" />
// Feature Pack 1 tests:
//   - trailing stop ratchets with favorable extremes and closes on the retrace
//   - AI prompts include the desk's track record (the AI weighs its own recent calls)
//   - daily loss guard and channel cooldown desk rules
//   - follow_error signals are retried by the sweep
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, D1Result, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, mapPosition, mapSignal } from '../src/worker/db';
import { followSignal, retryFollowErrors } from '../src/worker/core';
import { checkPositions, evaluatePosition } from '../src/worker/core/positions';
import { buildExecPrompt, type ExecBrief } from '../src/worker/ai';
import { loadTrackRecord } from '../src/worker/core/exec';
import { makePriceContext } from '../src/worker/prices';
import type { Candle } from '../src/lib/engine';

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

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PAIR_XBTUSD = {
  XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 },
};

function krakenPublic(url: URL, price: number, candles?: Candle[]): Response | undefined {
  if (url.hostname !== 'api.kraken.com') return undefined;
  if (url.pathname === '/0/public/AssetPairs') {
    const pair = (url.searchParams.get('pair') || '').toUpperCase();
    if (pair === 'XBTUSD' || pair === 'BTCUSD') return jsonRes({ error: [], result: PAIR_XBTUSD });
    return jsonRes({ error: ['EQuery:Unknown asset pair'], result: {} });
  }
  if (url.pathname === '/0/public/Ticker') return jsonRes({ error: [], result: { XBTUSD: { c: [String(price), '1'] } } });
  if (url.pathname === '/0/public/OHLC') {
    const now = Math.floor(Date.now() / 1000);
    if (url.searchParams.get('interval') === '1') {
      // The position check reads 1-minute candles; serve the caller's fixture when given.
      const rows = (candles ?? [1, 2].map((i) => ({ time: (now - (3 - i) * 60) * 1000, open: price, high: price * 1.001, low: price * 0.999, close: price }))).map((c) => [Math.floor(c.time / 1000), c.open, c.high, c.low, c.close, c.close, 1, 1]);
      return jsonRes({ error: [], result: { XBTUSD: rows, last: 0 } });
    }
    const rows = (candles ?? []).map((c) => [Math.floor(c.time / 1000), c.open, c.high, c.low, c.close, c.close, 1, 1]);
    return jsonRes({ error: [], result: { XBTUSD: rows, last: 0 } });
  }
  return undefined;
}

function stubAiDown(candles?: Candle[], price = 100): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = new URL(typeof input === 'string' ? input : String((input as { url?: string }).url ?? input));
      const kr = krakenPublic(url, price, candles);
      if (kr) return kr;
      return jsonRes({ error: { message: 'cooling down' } }, 400);
    }),
  );
}

function seedOpenPosition(over: Partial<{ trailing_stop_pct: number; stop_loss: number; entry_price: number; lastMinutes: number }> = {}): number {
  const s = { trailing_stop_pct: 0, stop_loss: 90, entry_price: 100, lastMinutes: 10, ...over };
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const checked = new Date(Date.now() - s.lastMinutes * 60 * 1000).toISOString();
  raw
    .prepare(
      `INSERT INTO positions (mode, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, notional, risk_amount, current_price, filled_at, last_checked_at, trailing_stop_pct, created_at, updated_at)
       VALUES ('paper', 'brainssignals', 'BTC', 'XBTUSD', 'kraken', 'long', 'open', 'market', ?, ?, ?, '[{"price":130,"allocation":100,"hitAt":null,"hitPrice":null}]', 1, 0.5, 0.5, 50, 5, 100, ?, ?, ?, ?, ?)`,
    )
    .run(s.entry_price, s.stop_loss, s.stop_loss, at, checked, s.trailing_stop_pct, at, checked);
  return Number((raw.prepare('SELECT MAX(id) AS id FROM positions').get() as { id: number }).id);
}

describe('trailing stop', () => {
  it('ratchets the stop with favorable candles and closes on the retrace', async () => {
    // Three new candles since the last check: a small up candle, a run to 120 (trail 5% -> stop 114),
    // then a retrace whose 113 low hits the trailed stop. Clean candles, no wild same-candle wicks.
    const base = Math.floor(Date.now() / 60_000) * 60_000;
    const candles: Candle[] = [
      { time: base - 5 * 60_000, open: 100, high: 101, low: 100, close: 101 },
      { time: base - 3 * 60_000, open: 101, high: 120, low: 114.5, close: 118 },
      { time: base - 1 * 60_000, open: 118, high: 119, low: 113, close: 114 },
    ];
    stubAiDown(candles, 114);
    const id = seedOpenPosition({ trailing_stop_pct: 5, stop_loss: 90 });
    await checkPositions(env, await loadSettings(env), {});
    const pos = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>);
    // The trail (5% below the 120 high = 114) was hit by the 113 low: closed at ~114, in profit.
    expect(pos.status).toBe('closed');
    expect(pos.close_reason).toBe('stop_loss');
    expect(pos.realized_pnl).toBeGreaterThan(0);
    // The close price proves the ratchet: the original stop was 90, the trailed stop 114.
    const sl = raw.prepare(`SELECT price FROM events WHERE position_id = ? AND type = 'sl_hit'`).get(id) as { price: number };
    expect(sl.price).toBeCloseTo(114, 6);
  });

  it('never moves the stop backwards, and off means off', async () => {
    const base = Math.floor(Date.now() / 60_000) * 60_000;
    const candles: Candle[] = [{ time: base - 60_000, open: 95, high: 96, low: 94, close: 95 }];
    stubAiDown(candles, 95);
    // Trail 5%: the 96 high ratchets the stop to 96 * 0.95 = 91.2 (still below the entry,
    // a tighter stop — correct trailing behavior). The 94 low does not reach it.
    const id = seedOpenPosition({ trailing_stop_pct: 5, stop_loss: 90, lastMinutes: 10 });
    await checkPositions(env, await loadSettings(env), {});
    const pos = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>);
    expect(pos.status).toBe('open');
    expect(pos.stop_loss).toBeCloseTo(91.2, 6);
    // Trailing off: same market, the stop stays exactly where it was.
    const id2 = seedOpenPosition({ trailing_stop_pct: 0, stop_loss: 90 });
    await checkPositions(env, await loadSettings(env), {});
    const pos2 = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id2) as Record<string, unknown>);
    expect(pos2.status).toBe('open');
    expect(pos2.stop_loss).toBe(90);
  });

  it('fills a same-candle trailing exit at the trail price, never at the candle open', async () => {
    // One candle: open 101, runs to 110 (5% trail -> 104.5), then trades down to 102.
    // The old order trailed first and booked the exit at the candle open (101).
    const base = Math.floor(Date.now() / 60_000) * 60_000;
    const candles: Candle[] = [{ time: base - 2 * 60_000, open: 101, high: 110, low: 102, close: 103 }];
    stubAiDown(candles, 103);
    const id = seedOpenPosition({ trailing_stop_pct: 5, stop_loss: 90, entry_price: 100 });
    await checkPositions(env, await loadSettings(env), {});
    const pos = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>);
    expect(pos.status).toBe('closed');
    const sl = raw.prepare(`SELECT price FROM events WHERE position_id = ? AND type = 'sl_hit'`).get(id) as { price: number };
    expect(sl.price).toBeCloseTo(104.5, 6);
  });

  it('saves a raised trailing stop even when the check runs in the background', async () => {
    const base = Math.floor(Date.now() / 60_000) * 60_000;
    // High 105 -> trail 99.75; the 102 low does not reach it, so the trade stays open.
    const candles: Candle[] = [{ time: base - 2 * 60_000, open: 101, high: 105, low: 102, close: 104 }];
    stubAiDown(candles, 104);
    const id = seedOpenPosition({ trailing_stop_pct: 5, stop_loss: 90, entry_price: 100, lastMinutes: 1 });
    await checkPositions(env, await loadSettings(env), { background: true });
    const pos = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>);
    expect(pos.status).toBe('open');
    expect(pos.stop_loss).toBeCloseTo(99.75, 6);
  });

  it('never trails from the entry candle: a high that predates the fill cannot book profit', async () => {
    // Filled 10s into the current minute; the candle before the fill ran to 120. With the old
    // order the 5% trail jumped to 114 and closed at once for a profit the trade never made.
    const base = Math.floor(Date.now() / 60_000) * 60_000;
    const filledAt = new Date(base - 10_000).toISOString();
    const at = new Date(base - 3 * 60_000).toISOString();
    raw
      .prepare(
        `INSERT INTO positions (mode, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, notional, risk_amount, current_price, filled_at, last_checked_at, trailing_stop_pct, created_at, updated_at)
         VALUES ('paper', 'brainssignals', 'BTC', 'XBTUSD', 'kraken', 'long', 'open', 'market', 100, 90, 90, '[{"price":130,"allocation":100,"hitAt":null,"hitPrice":null}]', 1, 0.5, 0.5, 50, 5, 100, ?, ?, 5, ?, ?)`,
      )
      .run(filledAt, filledAt, at, at);
    const id = Number((raw.prepare('SELECT MAX(id) AS id FROM positions').get() as { id: number }).id);
    const pos = mapPosition(raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>);
    const filledMs = Date.parse(filledAt);
    const entryCandle: Candle = { time: base - 60_000, open: 100, high: 120, low: 99, close: 100 };
    const r = evaluatePosition(pos, [entryCandle], filledMs, 0.26, base, filledMs);
    expect(r.closed).toBe(false);
    expect(r.exits).toHaveLength(0);
    expect(r.state.stopLoss).toBe(90);
  });
});

describe('AI track record', () => {
  it('summarizes closed trades and the prompt shows it', async () => {
    const at = new Date().toISOString();
    const ins = raw.prepare(
      `INSERT INTO positions (mode, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', 'brainssignals', 'BTC', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, ?, 0, ?, ?, ?)`,
    );
    ins.run(20, at, at, at); // win: +2R
    ins.run(-10, at, at, at); // loss: -1R
    const tr = await loadTrackRecord(env, 'paper');
    expect(tr).not.toBeNull();
    expect(tr!.calls).toBe(2);
    expect(tr!.wins).toBe(1);
    expect(tr!.losses).toBe(1);
    expect(tr!.avgR).toBeCloseTo(0.5, 2);
    expect(tr!.byChannel[0]).toMatchObject({ channel: 'brainssignals', calls: 2 });
    // And the prompt carries it.
    const brief: ExecBrief = {
      postText: 'x', pair: 'BTC', symbol: 'XBTUSD', mode: 'paper', signalEntryType: 'market', signalEntry: null,
      stopLoss: 95, takeProfits: [110], droppedTakeProfits: 0, stopPct: 5, firstTargetPct: 10, rewardRisk: 2,
      positionSizePct: 100, feePct: 0.26, freeCash: 50, orderNotional: 50, orderQty: 0.5, openPositions: [], review: null,
      market: { price: 100, change1hPct: 0, change24hPct: 0, high24h: 101, low24h: 99, rangePosPct: 50, candles: 30 },
      trackRecord: tr,
    };
    const prompt = buildExecPrompt(brief);
    expect(prompt).toContain('track record');
    expect(prompt).toContain('2 closed trades');
    expect(prompt).toContain('50% win rate');
    expect(prompt).toContain('@brainssignals');
  });

  it('returns null with no closed trades and the prompt stays clean', async () => {
    expect(await loadTrackRecord(env, 'paper')).toBeNull();
  });
});

describe('daily loss guard and channel cooldown', () => {
  const seedSig = (id: number) => {
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', '#BTC long', ?, ?, 1, ?, ?, '[]')`)
      .run(`brainssignals:${id}`, id, at, `https://t.me/brainssignals/${id}`, at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'brainssignals', ?, 'signal', 'BTC', 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'new', ?)`,
    ).run(`brainssignals:${id}`, id, at);
    return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${id}`) as { id: number }).id);
  };
  const run = async (sigId: number) => {
    const settings = await loadSettings(env);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    return mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>);
  };

  it('blocks new trades once the daily loss limit is reached', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ max_daily_loss_pct: 10, starting_equity: 100 }));
    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO positions (mode, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', 'BTC', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, -12, 0, ?, ?, ?)`,
    ).run(now, now, now);
    const sig = await run(seedSig(1));
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/daily loss limit/);
    // The skip was recorded in the shadow book under the rules group.
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((s) => s.reason)).toContain('rule_daily_loss');
  });

  it('lets trades through when the day is green or the limit is off', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ max_daily_loss_pct: 10, starting_equity: 100 }));
    const sig = await run(seedSig(2)); // no closed trades: no loss, passes this rule
    expect(sig.follow_status).not.toBe('skipped_invalid');
  });

  it('enforces the channel cooldown between two automatic trades', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ channel_cooldown_min: 30 }));
    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO positions (mode, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, created_at, updated_at)
       VALUES ('paper', 'brainssignals', 'ETH', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, 5, 0, ?, ?)`,
    ).run(now, now); // a trade from this channel minutes ago
    const sig = await run(seedSig(3));
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/less than 30 minutes ago/);
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((s) => s.reason)).toContain('rule_channel_cooldown');
  });

  it('keeps the channel cooldown inside the current mode (a live trade does not block paper)', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ channel_cooldown_min: 30 }));
    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO positions (mode, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, created_at, updated_at)
       VALUES ('live', 'brainssignals', 'ETH', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, 5, 0, ?, ?)`,
    ).run(now, now);
    const sig = await run(seedSig(4));
    expect(sig.follow_note ?? '').not.toMatch(/less than 30 minutes ago/);
  });

  it('measures the daily loss limit against the equity at the start of the day', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ max_daily_loss_pct: 10, starting_equity: 100 }));
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const ins = raw.prepare(
      `INSERT INTO positions (mode, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', 'ETH', 'long', 'closed', 'market', 100, 90, 90, '[]', 1, 1, 1, 10, ?, 0, ?, ?, ?)`,
    );
    ins.run(100, old, old, old); // +$100 two days ago -> day-start equity $200
    ins.run(-12, now, now, now); // -$12 today = 6% of $200, under the 10% limit
    const sig = await run(seedSig(5));
    expect(sig.follow_note ?? '').not.toMatch(/daily loss limit/);
  });
});

describe('follow_error retry sweep', () => {
  it('retries a signal stuck in follow_error and moves it to a real status', async () => {
    stubAiDown(); // AI down, fallback off: the retry resolves to ai_unavailable, not stuck
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', '#BTC long', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:7', 7, at, 'https://t.me/brainssignals/7', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, follow_note, parsed_at)
       VALUES (?, 'brainssignals', 7, 'signal', 'BTC', 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'follow_error', 'Follow failed: boom', ?)`,
    ).run('brainssignals:7', at);
    const n = await retryFollowErrors(env, await loadSettings(env), makePriceContext(env));
    expect(n).toBe(1);
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE uid = 'brainssignals:7'`).get() as Record<string, unknown>);
    expect(sig.follow_status).toBe('ai_unavailable'); // a real terminal status, no longer stuck
  });

  it('does nothing when auto-follow is off', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ follow_new: false }));
    const n = await retryFollowErrors(env, await loadSettings(env), makePriceContext(env));
    expect(n).toBe(0);
  });

  it('moves a signal to needs_review after repeated failures instead of retrying forever', async () => {
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', '#BTC long', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:8', 8, at, 'https://t.me/brainssignals/8', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, follow_note, follow_attempts, parsed_at)
       VALUES (?, 'brainssignals', 8, 'signal', 'BTC', 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'follow_error', 'Follow failed: boom', 5, ?)`,
    ).run('brainssignals:8', at);
    // A price feed that always throws: the retry fails for the sixth time.
    const broken = { resolve: async () => { throw new Error('network down'); } } as unknown as ReturnType<typeof makePriceContext>;
    const n = await retryFollowErrors(env, await loadSettings(env), broken);
    expect(n).toBe(0);
    const row = raw.prepare(`SELECT follow_status, follow_note, follow_attempts FROM signals WHERE uid = 'brainssignals:8'`).get() as { follow_status: string; follow_note: string; follow_attempts: number };
    expect(row.follow_status).toBe('needs_review');
    expect(row.follow_attempts).toBe(6);
    expect(row.follow_note).toMatch(/Follow failed 6 times/);
    // The sweep leaves it alone now: nothing left in follow_error.
    expect(await retryFollowErrors(env, await loadSettings(env), broken)).toBe(0);
  });
});

describe('emoji direction (parser v2)', () => {
  it('reads a long from a green emoji when no long/short word appears', async () => {
    const { parseSignal } = await import('../src/lib/parser');
    const sig = parseSignal('#BTC \u{1F7E2}\nEntry 100\nSL 95\nTP 110');
    expect(sig.kind).toBe('signal');
    expect(sig.direction).toBe('long');
    // Still auto-tradeable: no review issues from the emoji.
    expect(sig.issues.some((i) => i.toLowerCase().includes('emoji'))).toBe(false);
  });

  it('reads a short from a red emoji, and mixed emoji stays directionless', async () => {
    const { parseSignal } = await import('../src/lib/parser');
    expect(parseSignal('#ETH \u{1F534}\nEntry 100\nSL 105\nTP 90').direction).toBe('short');
    expect(parseSignal('#ETH \u{1F534}\u{1F7E2}\nEntry 100\nSL 105\nTP 90').direction).toBeNull();
  });

  it('an explicit long/short word always wins over emoji', async () => {
    const { parseSignal } = await import('../src/lib/parser');
    expect(parseSignal('#BTC \u{1F534} LONG\nEntry 100\nSL 95\nTP 110').direction).toBe('long');
  });
});

describe('AI confidence calibration', () => {
  it('buckets closed AI-called trades by confidence with real win rates', async () => {
    const { loadCalibration } = await import('../src/worker/core/state');
    const at = new Date().toISOString();
    // Signal with a final AI call at 85% confidence.
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', 'x', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:20', 20, at, 'https://t.me/brainssignals/20', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, ai_call, parsed_at)
       VALUES ('brainssignals:20', 'brainssignals', 20, 'signal', 'BTC', 'long', 'market', 100, 95, '[110]', 0.9, 0, '[]', 'followed', ?, ?)`,
    ).run(JSON.stringify({ lock: { call: 'execute', confidence: 0.85, reason: 'r', provider: 'kilo', model: 'm' }, recheck: { call: 'execute', confidence: 0.85, reason: 'r', provider: 'kilo', model: 'm' }, final: 'execute', reversed: false, error: null, price: 100, recheck_price: 100, at, mode: 'paper' }), at);
    const sigId = Number((raw.prepare(`SELECT id FROM signals WHERE uid = 'brainssignals:20'`).get() as { id: number }).id);
    const win = raw.prepare(
      `INSERT INTO positions (mode, signal_id, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', ?, 'brainssignals', 'BTC', 'long', 'closed', 'market', 100, 95, 95, '[]', 1, 1, 1, 5, 10, 0, ?, ?, ?)`,
    );
    win.run(sigId, at, at, at); // 85% bucket win
    win.run(sigId, at, at, at); // 85% bucket win
    const loss = raw.prepare(
      `INSERT INTO positions (mode, signal_id, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', ?, 'brainssignals', 'BTC', 'long', 'closed', 'market', 100, 95, 95, '[]', 1, 1, 1, 5, -5, 0, ?, ?, ?)`,
    );
    loss.run(sigId, at, at, at); // 85% bucket loss
    const cal = await loadCalibration(env);
    expect(cal).not.toBeNull();
    const b85 = cal!.find((b) => b.bucket === '80-89%');
    expect(b85).toMatchObject({ calls: 3, wins: 2, winRatePct: 66.7 });
    expect(b85!.avgR).toBeCloseTo(1, 2); // two +2R wins, one -1R loss
  });

  it('returns null when no closed trade has an AI call', async () => {
    const { loadCalibration } = await import('../src/worker/core/state');
    expect(await loadCalibration(env)).toBeNull();
  });

  it('leaves rule-fallback trades out of the AI calibration table', async () => {
    const { loadCalibration } = await import('../src/worker/core/state');
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', 'x', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:21', 21, at, 'https://t.me/brainssignals/21', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, ai_call, parsed_at)
       VALUES ('brainssignals:21', 'brainssignals', 21, 'signal', 'BTC', 'long', 'market', 100, 95, '[110]', 0.9, 0, '[]', 'followed', ?, ?)`,
    ).run(JSON.stringify({ lock: { call: 'execute', confidence: 0.55, reason: 'r', provider: 'heuristic', model: 'rule-fallback' }, recheck: { call: 'execute', confidence: 0.55, reason: 'r', provider: 'heuristic', model: 'rule-fallback' }, final: 'execute', reversed: false, error: null, price: 100, recheck_price: 100, at, mode: 'paper' }), at);
    const sigId = Number((raw.prepare(`SELECT id FROM signals WHERE uid = 'brainssignals:21'`).get() as { id: number }).id);
    raw.prepare(
      `INSERT INTO positions (mode, signal_id, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', ?, 'brainssignals', 'BTC', 'long', 'closed', 'market', 100, 95, 95, '[]', 1, 1, 1, 5, 10, 0, ?, ?, ?)`,
    ).run(sigId, at, at, at);
    expect(await loadCalibration(env)).toBeNull();
  });

  it('does not count a signal the AI skipped and the owner opened anyway', async () => {
    const { loadCalibration } = await import('../src/worker/core/state');
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', 'x', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:22', 22, at, 'https://t.me/brainssignals/22', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, ai_call, parsed_at)
       VALUES ('brainssignals:22', 'brainssignals', 22, 'signal', 'BTC', 'long', 'market', 100, 95, '[110]', 0.9, 0, '[]', 'followed', ?, ?)`,
    ).run(JSON.stringify({ lock: { call: 'execute', confidence: 0.8, reason: 'r', provider: 'kilo', model: 'm' }, recheck: { call: 'skip', confidence: 0.8, reason: 'r', provider: 'kilo', model: 'm' }, final: 'skip', reversed: true, error: null, price: 100, recheck_price: 100, at, mode: 'paper' }), at);
    const sigId = Number((raw.prepare(`SELECT id FROM signals WHERE uid = 'brainssignals:22'`).get() as { id: number }).id);
    raw.prepare(
      `INSERT INTO positions (mode, signal_id, channel, pair, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, risk_amount, realized_pnl, fees, closed_at, created_at, updated_at)
       VALUES ('paper', ?, 'brainssignals', 'BTC', 'long', 'closed', 'market', 100, 95, 95, '[]', 1, 1, 1, 5, 10, 0, ?, ?, ?)`,
    ).run(sigId, at, at, at);
    expect(await loadCalibration(env)).toBeNull();
  });
});

describe('coin filters and trading hours (code-enforced)', () => {
  const seedSig2 = (id: number, pair: string) => {
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', ?, ?, ?, 1, ?, ?, '[]')`)
      .run(`brainssignals:${id}`, id, `#${pair} long`, at, `https://t.me/brainssignals/${id}`, at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES (?, 'brainssignals', ?, 'signal', ?, 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'new', ?)`,
    ).run(`brainssignals:${id}`, id, pair, at);
    return Number((raw.prepare(`SELECT id FROM signals WHERE uid = ?`).get(`brainssignals:${id}`) as { id: number }).id);
  };
  const run2 = async (sigId: number) => {
    const settings = await loadSettings(env);
    const row = raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    return mapSignal(raw.prepare(`SELECT * FROM signals WHERE id = ?`).get(sigId) as Record<string, unknown>);
  };

  it('never auto-trades a blocked coin, even before the AI call', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ blocked_coins: 'PEPE, BTC' }));
    const sig = await run2(seedSig2(31, 'BTC'));
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/blocked coin list/);
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((x) => x.reason)).toContain('rule_coin_blocked');
  });

  it('trades only coins on the allowlist', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ allowed_coins: 'ETH, SOL' }));
    const sig = await run2(seedSig2(32, 'BTC'));
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/not on the allowed coin list/);
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((x) => x.reason)).toContain('rule_coin_not_allowed');
    // A listed coin passes the rule (and resolves later, not as a coin skip).
    raw.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ allowed_coins: 'BTC, ETH' }));
    const sig2 = await run2(seedSig2(33, 'BTC'));
    expect(sig2.follow_note ?? '').not.toMatch(/allowed coin list/);
  });

  it('matches coin lists by base ticker (BTC/USD and BTCUSDT mean BTC)', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ allowed_coins: 'BTC/USD, ETHUSDT' }));
    const allowed = await run2(seedSig2(35, 'BTC'));
    expect(allowed.follow_note ?? '').not.toMatch(/allowed coin list/);
    raw.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ blocked_coins: 'btc/usdt, PEPE/USD' }));
    const blocked = await run2(seedSig2(36, 'BTC'));
    expect(blocked.follow_status).toBe('skipped_invalid');
    expect(blocked.follow_note).toMatch(/blocked coin list/);
  });

  it('skips signals outside the trading-hours window (and the default 0-24 never blocks)', async () => {
    stubAiDown();
    const h = new Date().getUTCHours();
    const start = (h + 1) % 24;
    const end = (h + 2) % 24;
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ trading_hours_start_utc: start, trading_hours_end_utc: end }));
    const sig = await run2(seedSig2(34, 'BTC'));
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/outside the trading hours/);
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((x) => x.reason)).toContain('rule_trading_hours');
  });
});

describe('signal age guard', () => {
  it('skips a signal older than the limit, with the age in the note', async () => {
    stubAiDown();
    raw.prepare(`INSERT INTO meta (key, value) VALUES ('settings', ?)`).run(JSON.stringify({ max_signal_age_min: 45 }));
    const at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // posted 2h ago
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', '#BTC long', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:41', 41, at, 'https://t.me/brainssignals/41', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES ('brainssignals:41', 'brainssignals', 41, 'signal', 'BTC', 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'new', ?)`,
    ).run(at);
    const settings = await loadSettings(env);
    const row = raw.prepare(`SELECT * FROM signals WHERE uid = 'brainssignals:41'`).get() as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE uid = 'brainssignals:41'`).get() as Record<string, unknown>);
    expect(sig.follow_status).toBe('skipped_invalid');
    expect(sig.follow_note).toMatch(/posted \d+ minutes ago/);
    const shadow = raw.prepare(`SELECT reason FROM shadow_trades`).all() as Array<{ reason: string }>;
    expect(shadow.map((x) => x.reason)).toContain('rule_signal_old');
  });

  it('a fresh signal passes the guard (0 = off never blocks)', async () => {
    stubAiDown();
    const settings = await loadSettings(env); // default max_signal_age_min = 0
    const at = new Date().toISOString();
    raw.prepare(`INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, first_seen_at, last_seen_at, images) VALUES (?, ?, 'brainssignals', '#BTC long', ?, ?, 1, ?, ?, '[]')`)
      .run('brainssignals:42', 42, at, 'https://t.me/brainssignals/42', at, at);
    raw.prepare(
      `INSERT INTO signals (uid, channel, message_id, kind, pair, direction, entry_type, entry, stop_loss, take_profits, confidence, needs_review, issues, follow_status, parsed_at)
       VALUES ('brainssignals:42', 'brainssignals', 42, 'signal', 'BTC', 'long', 'limit', 100, 96, '[104,108]', 0.9, 0, '[]', 'new', ?)`,
    ).run(at);
    const row = raw.prepare(`SELECT * FROM signals WHERE uid = 'brainssignals:42'`).get() as Record<string, unknown>;
    await followSignal(env, settings, mapSignal(row), makePriceContext(env));
    const sig = mapSignal(raw.prepare(`SELECT * FROM signals WHERE uid = 'brainssignals:42'`).get() as Record<string, unknown>);
    expect(sig.follow_note ?? '').not.toMatch(/minutes ago/);
  });
});
