/// <reference types="node" />
// Round-the-clock position checks: stops and targets always count, quiet checks stay cheap.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database, Env } from '../src/worker/env';
import { ensureSchema, loadSettings, setMeta } from '../src/worker/db';
import { buildBackupStatus, checkPositions, editPositionManual, maybeRunDailyBackup } from '../src/worker/core';
import { csvCell, tradesCsv } from '../src/lib/csv';
import { DEFAULT_BOT_SETTINGS } from '../src/config/settings';
import { plainNote, tradeOutcome } from '../src/components/SignalCard';
import { fromDraft, matchPreset, toDraft } from '../src/views/TradingSettings';
import { PRESETS } from '../src/config/presets';
import type { PositionRow, Settings } from '../src/lib/types';

let raw: DatabaseSync;
let env: Env;
let positionWrites = 0;
/** One-minute candles served as Kraken: [minutes ago, low, high, close]. */
let candles: Array<[number, number, number, number]> = [];

function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])), success: true }),
    run: async () => {
      if (/^\s*UPDATE positions/.test(sql)) positionWrites++;
      db.prepare(sql).run(...(args as never[]));
      return { results: [], success: true };
    },
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: Array<{ run: () => Promise<unknown> }>) => Promise.all(list.map((s) => s.run())) } as unknown as D1Database;
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function openPosition(checkedMinutesAgo: number, filledMinutesAgo = 600): number {
  const tps = JSON.stringify([{ price: 120, allocation: 100, hitAt: null, hitPrice: null }]);
  raw
    .prepare(
      `INSERT INTO positions (mode, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, qty, initial_qty, notional, risk_amount, current_price, filled_at, last_checked_at, created_at, updated_at)
       VALUES ('paper', 'brainssignals', 'BTC', 'XBTUSD', 'kraken', 'long', 'open', 'market', 100, 90, 90, ?, 1, 0.5, 0.5, 50, 5, 100, ?, ?, ?, ?)`,
    )
    .run(tps, minutesAgo(filledMinutesAgo), minutesAgo(checkedMinutesAgo), minutesAgo(filledMinutesAgo), minutesAgo(checkedMinutesAgo));
  return Number((raw.prepare('SELECT MAX(id) AS id FROM positions').get() as { id: number }).id);
}
const row = (id: number) => raw.prepare('SELECT * FROM positions WHERE id = ?').get(id) as Record<string, unknown>;
const check = async (background: boolean) => checkPositions(env, await loadSettings(env), { background });

beforeAll(async () => {
  raw = new DatabaseSync(':memory:');
  env = { DB: d1(raw) } as Env;
  await ensureSchema(env.DB);
});
beforeEach(() => {
  raw.exec('DELETE FROM events; DELETE FROM positions; DELETE FROM meta;');
  positionWrites = 0;
  candles = [[1, 99, 102, 101], [0, 99, 102, 101]];
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = new URL(String(input));
    const json = (result: unknown) => new Response(JSON.stringify({ error: [], result }), { headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/0/public/AssetPairs')
      return json({ XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 } });
    if (url.pathname === '/0/public/OHLC') return json({ XBTUSD: candles.map(([ago, lo, hi, c]) => [Math.floor(Date.now() / 60_000 - ago) * 60, c, hi, lo, c, c, 1, 1]), last: 0 });
    throw new Error(`Unexpected fetch in test: ${url}`);
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  raw.close();
});

describe('background position checks', () => {
  it('does not save an unchanged trade on every ping, but saves it every 5 minutes', async () => {
    openPosition(2);
    expect(await check(true)).toBe(1);
    expect(positionWrites).toBe(0);
    raw.prepare('UPDATE positions SET last_checked_at = ?').run(minutesAgo(6));
    await check(true);
    expect(positionWrites).toBe(1);
  });

  it('always saves the fresh price when the dashboard asks', async () => {
    const id = openPosition(2);
    await check(false);
    expect(positionWrites).toBe(1);
    expect(row(id).current_price).toBe(101);
  });

  it('saves a stop hit at once, also in the background', async () => {
    const id = openPosition(1);
    candles = [[1, 88, 101, 89], [0, 88, 90, 89]];
    await check(true);
    expect(row(id)).toMatchObject({ status: 'closed', close_reason: 'stop_loss' });
  });

  it('sees a stop hit from a skipped window: quiet checks never move the saved time', async () => {
    const id = openPosition(3);
    await check(true);
    candles = [[2, 85, 100, 99], [1, 99, 101, 100], [0, 99, 101, 100]];
    await check(true);
    expect(row(id).status).toBe('closed');
  });

  it('reads back far enough to find a stop hit during a long outage', async () => {
    const id = openPosition(400, 800);
    candles = Array.from({ length: 401 }, (_, i) => [400 - i, i === 20 ? 80 : 99, 102, 101] as [number, number, number, number]);
    await check(true);
    expect(row(id).status).toBe('closed');
  });

  it('does not judge candles from before an edit against the new stop', async () => {
    const id = openPosition(4);
    candles = [[4, 94, 101, 99], [3, 94, 101, 99], [1, 99, 102, 101], [0, 99, 102, 101]];
    await editPositionManual(env, id, { stopLoss: 97 });
    await check(true);
    expect(row(id)).toMatchObject({ status: 'open', stop_loss: 97 });
  });
});

describe('backup errors', () => {
  it('shows the reason after a failed backup', async () => {
    await setMeta(env, 'channels:list', JSON.stringify([{ handle: 'brainssignals', name: 'Brains', enabled: true }]));
    const broken = { ...env, FILES: { put: async () => Promise.reject(new Error('bucket is full')) } } as unknown as Env;
    await expect(maybeRunDailyBackup(broken)).rejects.toThrow('bucket is full');
    expect((await buildBackupStatus(broken)).last_error).toBe('bucket is full');
  });
});

describe('dashboard helpers', () => {
  const settings = { ...DEFAULT_BOT_SETTINGS, channels: {} } as unknown as Settings;

  it('quotes CSV cells and disarms spreadsheet formulas', () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(-1.5)).toBe('-1.5');
    expect(csvCell(null)).toBe('');
    const lines = tradesCsv([{ id: 7, pair: 'BTC', realized_pnl: -2 } as PositionRow]).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1].split(',')).toHaveLength(lines[0].split(',').length);
  });

  it('round-trips settings and recognises each risk preset', () => {
    const d = toDraft(settings);
    expect(fromDraft(d)).toMatchObject({ position_size_pct: 100, tp_weights: [50, 30], follow_new: true });
    expect(matchPreset(d)).toBe('All in');
    for (const p of PRESETS) expect(matchPreset({ ...d, ...p.values })).toBe(p.name);
    expect(matchPreset({ ...d, position_size_pct: '42' })).toBeNull();
    // An emptied box must be rejected by the server, not saved as zero.
    expect(fromDraft({ ...d, risk_cap_pct: '' }).risk_cap_pct).toBeNaN();
  });
});

describe('what a signal card says about its trade', () => {
  const trade = (status: string, pnl = 0) => ({ status, realized_pnl: pnl }) as PositionRow;

  it('names the real result, not only that a trade was opened', () => {
    expect(tradeOutcome(undefined)).toBeNull();
    expect(tradeOutcome(trade('open'))?.label).toBe('Trade open');
    expect(tradeOutcome(trade('cancelled'))?.label).toBe('Order never filled');
    expect(tradeOutcome(trade('rejected'))?.tone).toBe('down');
    expect(tradeOutcome(trade('closed', 2))).toEqual({ label: 'Won +$2.00', tone: 'up' });
    expect(tradeOutcome(trade('closed', -1.5))?.tone).toBe('down');
  });

  it('keeps the reason from a cancelled order and drops the log codes', () => {
    const note = 'Pending position #1 was cancelled: AI fill rescue: CANCEL (95% · kilo · nvidia/nemotron-3.5-lightning:free) — Price 61.56 is above limit 55.557, making the long setup invalid.. Old pending order cancelled.';
    expect(plainNote(note)).toBe('The AI cancelled this order. Price 61.56 is above limit 55.557, making the long setup invalid.');
    expect(plainNote('No free cash')).toBe('No free cash');
  });
});
