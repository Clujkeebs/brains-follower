import { describe, expect, it } from 'vitest';
import { activeChannels, CHANNELS, defaultChannels, isValidHandle, normalizeChannelList, removeChannelFromList, sanitizeHandle, upsertChannel } from '../src/config/channels';
import { DEFAULT_BOT_SETTINGS, SETTING_LIMITS } from '../src/config/settings';
import { sizePosition } from '../src/lib/engine';
import { loadSettings, saveSettings } from '../src/worker/db';
import { addDeskChannel, applyChannelToggleMap, loadChannels, removeDeskChannel } from '../src/worker/core/channels';
import { updateSettings } from '../src/worker/core/state';
import type { Env } from '../src/worker/env';

/** Tiny in-memory stand-in for the D1 meta table (settings load/save only). */
function makeMetaEnv(initial: Record<string, string> = {}, extra: Partial<Env> = {}) {
  const meta: Record<string, string> = { ...initial };
  const db = {
    batch: async () => [],
    prepare(sql: string) {
      const make = (args: unknown[]) => ({
        first: async () => {
          if (/SELECT value FROM meta WHERE key/.test(sql)) {
            const key = String(args[0]);
            return key in meta ? { value: meta[key] } : null;
          }
          return null;
        },
        run: async () => {
          if (/INSERT INTO meta/.test(sql) || /UPDATE meta/.test(sql)) {
            const key = String(args[0]);
            if (args.length >= 2) meta[key] = String(args[1]);
          }
          return { meta: { changes: 1 } };
        },
        all: async () => ({ results: [] }),
      });
      return Object.assign(make([]), { bind: (...args: unknown[]) => make(args) });
    },
  };
  return { env: { DB: db, ...extra } as unknown as Env, meta };
}

describe('Telegram channel list (src/config/channels.ts)', () => {
  it('ships no default channel: each user adds their own', () => {
    expect(CHANNELS).toEqual([]);
  });

  it('sanitizes handles from @name, t.me links and raw names', () => {
    expect(sanitizeHandle('@mychannel')).toBe('mychannel');
    expect(sanitizeHandle('https://t.me/s/mychannel')).toBe('mychannel');
    expect(sanitizeHandle('t.me/mychannel/')).toBe('mychannel');
    expect(sanitizeHandle('  mychannel  ')).toBe('mychannel');
    expect(sanitizeHandle('bad name!')).toBe('badname');
  });

  it('validates handles with the Telegram username rule', () => {
    expect(isValidHandle('mychannel')).toBe(true);
    expect(isValidHandle('My_Channel_2')).toBe(true);
    expect(isValidHandle('abc')).toBe(false);
    expect(isValidHandle('1channel')).toBe(false);
    expect(isValidHandle('my-channel')).toBe(false);
    expect(isValidHandle('a'.repeat(33))).toBe(false);
  });

  it('adds, updates and removes channels in a list, without duplicates', () => {
    let list = upsertChannel([], '@mychannel', { name: 'My Channel' });
    expect(list).toEqual([{ handle: 'mychannel', name: 'My Channel', enabled: true }]);
    list = upsertChannel(list, 't.me/MYCHANNEL', { enabled: false, name: '   ' });
    // A blank name keeps the current name.
    expect(list).toEqual([{ handle: 'mychannel', name: 'My Channel', enabled: false }]);
    list = upsertChannel(list, 'mychannel', { name: 'Renamed' });
    expect(list[0]).toMatchObject({ name: 'Renamed', enabled: false });
    list = upsertChannel(list, 'mychannel', { enabled: true });
    expect(list[0]).toMatchObject({ name: 'Renamed', enabled: true });
    list = upsertChannel(list, 'other_channel', {});
    expect(list.map((c) => c.handle)).toEqual(['mychannel', 'other_channel']);
    expect(() => upsertChannel(list, 'bad')).toThrow(/5-32/);
    expect(removeChannelFromList(list, '@mychannel').map((c) => c.handle)).toEqual(['other_channel']);
  });

  it('normalizes stored lists, dropping invalid and duplicate rows', () => {
    const list = normalizeChannelList([
      { handle: '@mychannel', name: '  ', enabled: false },
      { handle: 'mychannel', name: 'Dup', enabled: true },
      { handle: 'x', name: 'Too short' },
      null,
      'nope',
    ]);
    expect(list).toEqual([{ handle: 'mychannel', name: 'mychannel', enabled: false }]);
    expect(normalizeChannelList('bad')).toEqual([]);
  });

  it('seeds defaults from CHANNEL env without duplicates and filters active channels', () => {
    const list = defaultChannels('signals2, @signals3, signals2, x');
    expect(list.map((c) => c.handle)).toEqual(['signals2', 'signals3']);
    expect(activeChannels(list)).toHaveLength(2);
    expect(activeChannels([{ handle: 'signals2', name: 'signals2', enabled: false }])).toEqual([]);
  });

  it('stores channels at runtime and toggles them with a settings map', async () => {
    const { env } = makeMetaEnv();
    expect(await loadChannels(env)).toEqual([]);
    await addDeskChannel(env, { handle: '@mychannel', name: 'My Channel' });
    await addDeskChannel(env, { handle: 'other_channel' });
    let list = await loadChannels(env);
    expect(list.map((c) => c.handle)).toEqual(['mychannel', 'other_channel']);
    list = await applyChannelToggleMap(env, { mychannel: false });
    expect(list.find((c) => c.handle === 'mychannel')?.enabled).toBe(false);
    await expect(applyChannelToggleMap(env, { ghost_channel: true })).rejects.toThrow(/Unknown channel/);
    await expect(addDeskChannel(env, { handle: 'no' })).rejects.toThrow(/5-32/);
    await removeDeskChannel(env, 'other_channel');
    expect((await loadChannels(env)).map((c) => c.handle)).toEqual(['mychannel']);
  });
});

describe('Bot settings defaults and validation', () => {
  it('uses sensible max-leverage defaults', () => {
    expect(DEFAULT_BOT_SETTINGS.mode).toBe('paper');
    expect(DEFAULT_BOT_SETTINGS.poll_interval_sec).toBe(120);
    expect(DEFAULT_BOT_SETTINGS.position_size_pct).toBe(100);
    expect(DEFAULT_BOT_SETTINGS.risk_cap_pct).toBe(100);
    expect(DEFAULT_BOT_SETTINGS.max_leverage).toBe(20);
    expect(SETTING_LIMITS.max_leverage).toEqual({ min: 1, max: 20 });
    expect(DEFAULT_BOT_SETTINGS.max_leverage).toBe(SETTING_LIMITS.max_leverage.max);
    expect(DEFAULT_BOT_SETTINGS.starting_equity).toBe(50);
    expect(DEFAULT_BOT_SETTINGS.fee_pct).toBe(0.26);
    // Desk rules are off by default.
    expect(DEFAULT_BOT_SETTINGS.min_ai_confidence_pct).toBe(0);
    expect(DEFAULT_BOT_SETTINGS.min_reward_risk).toBe(0);
    expect(DEFAULT_BOT_SETTINGS.max_open_positions).toBe(0);
    expect(DEFAULT_BOT_SETTINGS.max_trades_per_day).toBe(0);
    expect(DEFAULT_BOT_SETTINGS.custom_rules).toBe('');
  });

  it('loads defaults, drops legacy keys and honours POLL_INTERVAL_SEC when nothing is saved', async () => {
    const { env } = makeMetaEnv({}, { POLL_INTERVAL_SEC: '120' });
    const s = await loadSettings(env);
    expect(s.mode).toBe('paper');
    expect(s.poll_interval_sec).toBe(120);
    expect(s.position_size_pct).toBe(100);
    expect(s.risk_cap_pct).toBe(100);
    expect(s.max_leverage).toBe(20);
    expect(s.channels).toEqual({});

    const legacy = makeMetaEnv({
      settings: JSON.stringify({ mode: 'paper', risk_pct: 5, max_leverage: 20, ai_gate: true, starting_equity: 75 }),
    });
    const s2 = await loadSettings(legacy.env);
    expect(s2.starting_equity).toBe(75);
    // A stored cap inside 1..20 is kept; values outside are clamped.
    expect(s2.max_leverage).toBe(20);
    expect((await loadSettings(makeMetaEnv({ settings: JSON.stringify({ max_leverage: 99 }) }).env)).max_leverage).toBe(20);
    expect((await loadSettings(makeMetaEnv({ settings: JSON.stringify({ max_leverage: 0 }) }).env)).max_leverage).toBe(1);
    // A missing, null or blank cap falls back to the default, not to 1x.
    expect((await loadSettings(makeMetaEnv({ settings: JSON.stringify({ max_leverage: null }) }).env)).max_leverage).toBe(20);
    expect((await loadSettings(makeMetaEnv({ settings: JSON.stringify({ max_leverage: '' }) }).env)).max_leverage).toBe(20);
    expect('risk_pct' in s2).toBe(false);
    expect('ai_gate' in s2).toBe(false);
  });

  it('saves poll interval, position size, risk cap, desk rules and per-channel on/off', async () => {
    const { env, meta } = makeMetaEnv();
    await saveSettings(env, { ...(await loadSettings(env)) });
    await addDeskChannel(env, { handle: '@mychannel' });
    const saved = await updateSettings(env, {
      poll_interval_sec: 90,
      position_size_pct: 50,
      risk_cap_pct: 10,
      max_leverage: 1,
      min_ai_confidence_pct: 65,
      min_reward_risk: 1.5,
      max_open_positions: 2,
      max_trades_per_day: 4,
      custom_rules: '  Only trade BTC and ETH.  ',
      channels: { mychannel: false },
    });
    expect(saved.poll_interval_sec).toBe(90);
    expect(saved.position_size_pct).toBe(50);
    expect(saved.risk_cap_pct).toBe(10);
    expect(saved.min_ai_confidence_pct).toBe(65);
    expect(saved.min_reward_risk).toBe(1.5);
    expect(saved.max_open_positions).toBe(2);
    expect(saved.max_trades_per_day).toBe(4);
    expect(saved.custom_rules).toBe('Only trade BTC and ETH.');
    expect(saved.channels).toEqual({ mychannel: false });
    const reloaded = await loadSettings(env);
    expect(reloaded.poll_interval_sec).toBe(90);
    expect(reloaded.channels.mychannel).toBe(false);
    expect(reloaded.custom_rules).toBe('Only trade BTC and ETH.');
    expect(JSON.parse(meta.settings).max_leverage).toBe(1);
    const channels = await loadChannels(env);
    expect(channels.find((c) => c.handle === 'mychannel')?.enabled).toBe(false);
  });

  it('never changes mode or live fields through the settings endpoint', async () => {
    const { env, meta } = makeMetaEnv();
    const saved = await updateSettings(env, { mode: 'live', live_confirmed_trade_only: true, live_enabled_at: '2026-01-01' });
    expect(saved.mode).toBe('paper');
    expect(saved.live_confirmed_trade_only).toBe(false);
    expect(saved.live_enabled_at).toBeNull();
    expect(JSON.parse(meta.settings).mode).toBe('paper');
  });

  it('rejects out-of-range values, leverage outside 1x..20x and unknown channels', async () => {
    const { env } = makeMetaEnv();
    await expect(updateSettings(env, { poll_interval_sec: 5 })).rejects.toThrow(/Poll interval/);
    await expect(updateSettings(env, { poll_interval_sec: 99999 })).rejects.toThrow(/Poll interval/);
    await expect(updateSettings(env, { position_size_pct: 0 })).rejects.toThrow(/Position size/);
    await expect(updateSettings(env, { risk_cap_pct: 101 })).rejects.toThrow(/Risk cap/);
    await expect(updateSettings(env, { max_leverage: 21 })).rejects.toThrow(/between 1x and 20x/);
    await expect(updateSettings(env, { max_leverage: 0 })).rejects.toThrow(/between 1x and 20x/);
    await expect(updateSettings(env, { max_leverage: 2.5 })).rejects.toThrow(/whole number/);
    expect((await updateSettings(env, { max_leverage: 12 })).max_leverage).toBe(12);
    expect((await updateSettings(env, { max_leverage: 1 })).max_leverage).toBe(1);
    await expect(updateSettings(env, { channels: { unknown_channel: true } })).rejects.toThrow(/Unknown channel/);
    await expect(updateSettings(env, { channels: 'all' })).rejects.toThrow(/channels/);
    await expect(updateSettings(env, { min_ai_confidence_pct: 101 })).rejects.toThrow(/confidence/);
    await expect(updateSettings(env, { min_ai_confidence_pct: -1 })).rejects.toThrow(/confidence/);
    await expect(updateSettings(env, { min_reward_risk: 101 })).rejects.toThrow(/reward:risk/);
    await expect(updateSettings(env, { max_open_positions: 51 })).rejects.toThrow(/Max open/);
    await expect(updateSettings(env, { max_open_positions: 1.5 })).resolves.toMatchObject({ max_open_positions: 2 });
    await expect(updateSettings(env, { max_trades_per_day: 101 })).rejects.toThrow(/Max new trades/);
    await expect(updateSettings(env, { custom_rules: 123 })).rejects.toThrow(/text/);
    await expect(updateSettings(env, { custom_rules: 'x'.repeat(1001) })).rejects.toThrow(/1000/);
  });
});

describe('cash sizing with position size and risk cap', () => {
  const base = { cash: 50, entryPrice: 100, stopLoss: 90, direction: 'long' as const, feePct: 0.26 };

  it('defaults to all free cash, fee inside the cash, leverage 1', () => {
    const s = sizePosition(base);
    expect(s.ok).toBe(true);
    expect(s.notional).toBeCloseTo(50 / 1.0026, 9);
    expect(s.entryFee + s.notional).toBeCloseTo(50, 9);
    expect(s.leverageUsed).toBe(1);
    expect(s.margin).toBe(s.notional);
    expect(s.riskAmount).toBeCloseTo(s.qty * 10, 9);
  });

  it('uses only the chosen percent of free cash when position size is below 100', () => {
    const s = sizePosition({ ...base, positionSizePct: 50 });
    expect(s.ok).toBe(true);
    expect(s.notional).toBeCloseTo(25 / 1.0026, 9);
    expect(s.entryFee + s.notional).toBeCloseTo(25, 9);
    // The rest of the cash stays free for the next trade.
  });

  it('caps the loss at the stop to riskCapPct of free cash', () => {
    const s = sizePosition({ ...base, riskCapPct: 2 });
    expect(s.ok).toBe(true);
    // 2% of $50 = $1 max loss; risk per unit is $10, so qty <= 0.1.
    expect(s.riskAmount).toBeLessThanOrEqual(1 + 1e-9);
    expect(s.qty).toBeCloseTo(0.1, 9);
    expect(s.notional).toBeCloseTo(10, 9);
    expect(s.entryFee + s.notional).toBeLessThan(50);
  });

  it('never increases size when the cap is above the actual stop risk', () => {
    const all = sizePosition(base);
    const loose = sizePosition({ ...base, riskCapPct: 50 });
    expect(loose.notional).toBeCloseTo(all.notional, 9);
  });
});
