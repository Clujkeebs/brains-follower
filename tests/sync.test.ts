import { describe, expect, it } from 'vitest';
import { runBackgroundSync, runSync, SYNC_BUSY_ERROR } from '../src/worker/core';
import type { Env } from '../src/worker/env';

/** Tiny in-memory stand-in for the D1 meta table, enough for the sync-lock path. */
function makeEnv(initial: Record<string, string> = {}, opts: { casChanges?: number } = {}) {
  const meta: Record<string, string> = { ...initial };
  let writes = 0;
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
            writes++;
            const key = String(args[0]);
            if (args.length >= 2) meta[key] = String(args[1]);
          }
          // The sync-lock compare-and-set can be made to lose the race in a test.
          const changes = /sync_lock' AND/.test(sql) ? (opts.casChanges ?? 1) : 1;
          return { meta: { changes } };
        },
        all: async () => ({ results: [] }),
      });
      return Object.assign(make([]), { bind: (...args: unknown[]) => make(args) });
    },
  };
  return { env: { DB: db } as unknown as Env, meta, get writes() { return writes; } };
}

describe('background sync lock handling', () => {
  it('runSync reports the busy error while another sync holds the lock', async () => {
    const { env } = makeEnv({ sync_lock: String(Date.now()) });
    const res = await runSync(env);
    expect(res.errors).toEqual([SYNC_BUSY_ERROR]);
    expect(res.polled).toBe(false);
    expect(res.newPosts).toBe(0);
  });

  it('does not write the lock or status rows when no poll is due', async () => {
    const now = Date.now();
    const { env, meta, writes } = makeEnv({
      last_poll_result: JSON.stringify({ at: now, ok: true, error: '', newPosts: 0 }),
      last_position_check: JSON.stringify({ at: new Date(now).toISOString(), error: '' }),
    });
    const res = await runSync(env);
    expect(res.polled).toBe(false);
    expect(res.errors).toEqual([]);
    expect(writes).toBe(0);
    expect(meta.sync_lock).toBeUndefined();
  });

  it('a lost compare-and-set race reports the busy error instead of running twice', async () => {
    const { env } = makeEnv({}, { casChanges: 0 });
    const res = await runSync(env);
    expect(res.errors).toEqual([SYNC_BUSY_ERROR]);
    expect(res.polled).toBe(false);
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
