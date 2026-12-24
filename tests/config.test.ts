import { describe, expect, it } from 'vitest';
import { activeChannels, CHANNELS, effectiveChannels, sanitizeHandle } from '../src/config/channels';
import { DEFAULT_BOT_SETTINGS, SETTING_LIMITS } from '../src/config/settings';
import { sizePosition } from '../src/lib/engine';
import { loadSettings, saveSettings } from '../src/worker/db';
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
  it('has the default channel enabled', () => {
    expect(CHANNELS.length).toBeGreaterThan(0);
    expect(CHANNELS[0]).toEqual({ handle: 'brainssignals', name: 'Brains', enabled: true });
  });

  it('sanitizes handles from @name, t.me links and raw names', () => {
    expect(sanitizeHandle('@brainssignals')).toBe('brainssignals');
    expect(sanitizeHandle('https://t.me/s/brainssignals')).toBe('brainssignals');
    expect(sanitizeHandle('t.me/brainssignals/')).toBe('brainssignals');
    expect(sanitizeHandle('  brainssignals  ')).toBe('brainssignals');
    expect(sanitizeHandle('bad name!')).toBe('badname');
  });

  it('applies saved per-channel on/off overrides and keeps the file default otherwise', () => {
    const on = effectiveChannels(undefined, {});
    expect(on.find((c) => c.handle === 'brainssignals')?.enabled).toBe(true);

    const off = effectiveChannels(undefined, { brainssignals: false });
    expect(off.find((c) => c.handle === 'brainssignals')?.enabled).toBe(false);
    expect(activeChannels(undefined, { brainssignals: false })).toEqual([]);

    // An override for a channel that is not in the list is ignored.
    expect(effectiveChannels(undefined, { ghost: false }).some((c) => c.handle === 'ghost')).toBe(false);
  });

  it('adds channels from the CHANNEL env var without duplicates', () => {
    const list = effectiveChannels('signals2, @signals3, brainssignals', undefined);
    expect(list.map((c) => c.handle)).toEqual(['brainssignals', 'signals2', 'signals3']);
    expect(list.every((c) => c.enabled)).toBe(true);
    expect(activeChannels('signals2', { signals2: false }).some((c) => c.handle === 'signals2')).toBe(false);
  });
});

describe('Bot settings defaults and validation', () => {
  it('uses sensible cash-account defaults', () => {
    expect(DEFAULT_BOT_SETTINGS.mode).toBe('paper');
    expect(DEFAULT_BOT_SETTINGS.poll_interval_sec).toBe(45);
    expect(DEFAULT_BOT_SETTINGS.position_size_pct).toBe(100);
    expect(DEFAULT_BOT_SETTINGS.risk_cap_pct).toBe(100);
    expect(DEFAULT_BOT_SETTINGS.max_leverage).toBe(SETTING_LIMITS.max_leverage);
    expect(SETTING_LIMITS.max_leverage).toBe(1);
    expect(DEFAULT_BOT_SETTINGS.starting_equity).toBe(50);
    expect(DEFAULT_BOT_SETTINGS.fee_pct).toBe(0.26);
  });

  it('loads defaults, drops legacy keys and honours POLL_INTERVAL_SEC when nothing is saved', async () => {
    const { env } = makeMetaEnv({}, { POLL_INTERVAL_SEC: '120' });
    const s = await loadSettings(env);
    expect(s.mode).toBe('paper');
    expect(s.poll_interval_sec).toBe(120);
    expect(s.position_size_pct).toBe(100);
    expect(s.risk_cap_pct).toBe(100);
    expect(s.max_leverage).toBe(1);
    expect(s.channels).toEqual({});

    const legacy = makeMetaEnv({
      settings: JSON.stringify({ mode: 'paper', risk_pct: 5, max_leverage: 20, ai_gate: true, starting_equity: 75 }),
    });
    const s2 = await loadSettings(legacy.env);
    expect(s2.starting_equity).toBe(75);
    expect(s2.max_leverage).toBe(1);
    expect('risk_pct' in s2).toBe(false);
    expect('ai_gate' in s2).toBe(false);
  });

  it('saves poll interval, position size, risk cap and per-channel on/off', async () => {
    const { env, meta } = makeMetaEnv();
    await saveSettings(env, { ...(await loadSettings(env)) });
    const saved = await updateSettings(env, {
      poll_interval_sec: 90,
      position_size_pct: 50,
      risk_cap_pct: 10,
      max_leverage: 1,
      channels: { brainssignals: false },
    });
    expect(saved.poll_interval_sec).toBe(90);
    expect(saved.position_size_pct).toBe(50);
    expect(saved.risk_cap_pct).toBe(10);
    expect(saved.channels).toEqual({ brainssignals: false });
    const reloaded = await loadSettings(env);
    expect(reloaded.poll_interval_sec).toBe(90);
    expect(reloaded.channels.brainssignals).toBe(false);
    expect(JSON.parse(meta.settings).max_leverage).toBe(1);
  });

  it('never changes mode or live fields through the settings endpoint', async () => {
    const { env, meta } = makeMetaEnv();
    const saved = await updateSettings(env, { mode: 'live', live_confirmed_trade_only: true, live_enabled_at: '2026-01-01' });
    expect(saved.mode).toBe('paper');
    expect(saved.live_confirmed_trade_only).toBe(false);
    expect(saved.live_enabled_at).toBeNull();
    expect(JSON.parse(meta.settings).mode).toBe('paper');
  });

  it('rejects out-of-range values, leverage above 1x and unknown channels', async () => {
    const { env } = makeMetaEnv();
    await expect(updateSettings(env, { poll_interval_sec: 5 })).rejects.toThrow(/Poll interval/);
    await expect(updateSettings(env, { poll_interval_sec: 99999 })).rejects.toThrow(/Poll interval/);
    await expect(updateSettings(env, { position_size_pct: 0 })).rejects.toThrow(/Position size/);
    await expect(updateSettings(env, { risk_cap_pct: 101 })).rejects.toThrow(/Risk cap/);
    await expect(updateSettings(env, { max_leverage: 2 })).rejects.toThrow(/1x/);
    await expect(updateSettings(env, { channels: { unknown_channel: true } })).rejects.toThrow(/Unknown channel/);
    await expect(updateSettings(env, { channels: 'all' })).rejects.toThrow(/channels/);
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
