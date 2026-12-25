// Privacy-friendly usage analytics stored in the site's D1 database.
//
// Only daily counters are kept: one row per (UTC day, metric). No IP addresses, cookies,
// user agents, message text or personal data are stored. A failed counter write must never
// break syncing, webhooks or the dashboard, so every write is best-effort.

import type { AnalyticsDay, AnalyticsMetric, AnalyticsSummary } from '../../lib/types';
import type { Env } from '../env';

export const ANALYTICS_DAYS = 14;
export const ANALYTICS_METRICS: AnalyticsMetric[] = [
  'page_views',
  'sync_runs',
  'sync_failures',
  'signals_new',
  'terminal_webhooks',
  'terminal_feed_polls',
  'api_errors',
  'backups_created',
];
const MAX_COUNT = 1_000_000_000;

export function todayUtc(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function dayList(days: number, nowMs: number): string[] {
  const out: string[] = [];
  const today = Date.parse(`${todayUtc(nowMs)}T00:00:00.000Z`);
  for (let i = days - 1; i >= 0; i--) out.push(new Date(today - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

function emptyDay(day: string): AnalyticsDay {
  return {
    day,
    page_views: 0,
    sync_runs: 0,
    sync_failures: 0,
    signals_new: 0,
    terminal_webhooks: 0,
    terminal_feed_polls: 0,
    api_errors: 0,
    backups_created: 0,
  };
}

/** Add one or more daily counters (UTC day). Runs as one D1 batch; failures are ignored. */
export async function bumpAnalytics(env: Env, delta: Partial<Record<AnalyticsMetric, number>>, nowMs = Date.now()): Promise<void> {
  try {
    const day = todayUtc(nowMs);
    const stmts = [];
    for (const metric of ANALYTICS_METRICS) {
      const raw = Number(delta[metric] ?? 0);
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const n = Math.min(MAX_COUNT, Math.max(1, Math.round(raw)));
      stmts.push(
        env.DB.prepare(
          `INSERT INTO analytics_daily (day, metric, count) VALUES (?, ?, ?)
           ON CONFLICT(day, metric) DO UPDATE SET count = MIN(?, count + excluded.count)`,
        ).bind(day, metric, n, MAX_COUNT),
      );
    }
    if (stmts.length > 0) await env.DB.batch(stmts);
  } catch {
    // Analytics is informative only: a counter failure never breaks a trade or a sync.
  }
}

/** Last N UTC days (oldest first, including today) plus totals. */
export async function loadAnalytics(env: Env, days = ANALYTICS_DAYS, nowMs = Date.now()): Promise<AnalyticsSummary> {
  const n = Math.min(60, Math.max(1, Math.round(days)));
  const list = dayList(n, nowMs);
  const today = list[list.length - 1];
  const byDay = new Map<string, AnalyticsDay>(list.map((d) => [d, emptyDay(d)]));
  try {
    const from = list[0];
    const rows = (
      await env.DB.prepare(`SELECT day, metric, count FROM analytics_daily WHERE day >= ? AND day <= ?`).bind(from, today).all<{ day: string; metric: string; count: number }>()
    ).results;
    for (const row of rows ?? []) {
      const target = byDay.get(String(row.day));
      if (!target) continue;
      const metric = String(row.metric) as AnalyticsMetric;
      if (!ANALYTICS_METRICS.includes(metric)) continue;
      target[metric] = Math.max(0, Number(row.count) || 0);
    }
  } catch {
    // A fresh database before ensureSchema, or a read error: show zeros.
  }
  const dataDays = [...byDay.values()];
  const totals = {
    page_views: 0,
    sync_runs: 0,
    sync_failures: 0,
    signals_new: 0,
    terminal_webhooks: 0,
    terminal_feed_polls: 0,
    api_errors: 0,
    backups_created: 0,
  };
  for (const d of dataDays) {
    for (const metric of ANALYTICS_METRICS) totals[metric] += d[metric];
  }
  return {
    today,
    timezone: 'UTC',
    days: dataDays,
    totals,
    note: 'Daily counts stored in your own Freebuff D1 database. No IP addresses, cookies, user agents or personal data are stored.',
  };
}
