import { describe, expect, it } from 'vitest';
import { runBackgroundSync, runSync, SYNC_BUSY_ERROR } from '../src/worker/core';
import type { Env } from '../src/worker/env';

/** Tiny in-memory stand-in for the D1 meta table, enough for the sync-lock path. */
function makeEnv(initial: Record<string, string> = {}) {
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
  return { env: { DB: db } as unknown as Env, meta };
}

describe('background sync lock handling', () => {
  it('runSync reports the busy error while another sync holds the lock', async () => {
    const { env } = makeEnv({ sync_lock: String(Date.now()) });
    const res = await runSync(env);
    expect(res.errors).toEqual([SYNC_BUSY_ERROR]);
    expect(res.polled).toBe(false);
    expect(res.newPosts).toBe(0);
  });

  it('runBackgroundSync treats a busy lock as a healthy ping, not a failure', async () => {
    const { env, meta } = makeEnv({ sync_lock: String(Date.now()) });
    const res = await runBackgroundSync(env);
    expect(res.errors).toEqual([]);
    expect(res.polled).toBe(false);
    const cron = JSON.parse(meta.last_cron) as { ok: boolean; errors: string[]; at: number };
    expect(cron.ok).toBe(true);
    expect(cron.errors).toEqual([]);
    expect(typeof cron.at).toBe('number');
  });
});
