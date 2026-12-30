// Trading performance analytics, computed on the dashboard from the desk's closed trades.
// Pure functions: no database or React, so the numbers are easy to test and reuse.

import { round } from './engine';
import type { PositionRow } from './types';

export interface PerfGroup {
  key: string;
  trades: number;
  wins: number;
  winRatePct: number | null;
  totalUsd: number;
}

export interface PerfDay {
  /** UTC date, YYYY-MM-DD. */
  date: string;
  pnl: number;
  trades: number;
}

export interface PerfSummary {
  closed: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  /** Total wins divided by total losses. Null when there are no losing trades. */
  profitFactor: number | null;
  avgWinUsd: number | null;
  /** Average losing trade as a negative number. */
  avgLossUsd: number | null;
  /** Average result of every closed trade, in USD (expectancy per trade). */
  expectancyUsd: number | null;
  /** Average R of the trades that recorded the amount risked. */
  expectancyR: number | null;
  bestUsd: number | null;
  worstUsd: number | null;
  /** Largest peak-to-trough drop of the cumulative closed-trade result. */
  maxDrawdownUsd: number;
  /** Max drawdown as a share of the starting equity, when known. */
  maxDrawdownPct: number | null;
  byChannel: PerfGroup[];
  byCoin: PerfGroup[];
  byCaller: PerfGroup[];
  /** Last 14 UTC days, oldest first. */
  days: PerfDay[];
}

export type CallerKey = 'ai' | 'fallback' | 'manual';

export const CALLER_LABEL: Record<CallerKey, string> = {
  ai: 'AI call',
  fallback: 'Rule fallback',
  manual: 'Manual or bot',
};

/** Which path opened a trade: an AI call, the rule fallback, or a person/bot. */
export function callerOf(t: Pick<PositionRow, 'ai_provider' | 'ai_model'>): CallerKey {
  if (t.ai_provider === 'heuristic') return 'fallback';
  if (t.ai_provider || t.ai_model) return 'ai';
  return 'manual';
}

function group(rows: PositionRow[], keyOf: (t: PositionRow) => string): PerfGroup[] {
  const map = new Map<string, { trades: number; wins: number; total: number }>();
  for (const t of rows) {
    const key = keyOf(t);
    const g = map.get(key) ?? { trades: 0, wins: 0, total: 0 };
    g.trades += 1;
    if (t.realized_pnl > 0) g.wins += 1;
    g.total += t.realized_pnl;
    map.set(key, g);
  }
  return [...map.entries()]
    .map(([key, g]) => ({
      key,
      trades: g.trades,
      wins: g.wins,
      winRatePct: g.trades > 0 ? round((g.wins / g.trades) * 100, 1) : null,
      totalUsd: round(g.total, 2),
    }))
    .sort((a, b) => Math.abs(b.totalUsd) - Math.abs(a.totalUsd) || b.trades - a.trades);
}

function utcDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Summarize closed trades. `now` fixes the 14-day window (UTC) and `startingEquity` turns the
 * max drawdown into a percent of the account.
 */
export function summarizeTrades(trades: PositionRow[], opts: { now?: number; startingEquity?: number } = {}): PerfSummary {
  const now = opts.now ?? Date.now();
  const closed = trades
    .filter((t) => t.status === 'closed')
    .sort((a, b) => String(a.closed_at ?? a.updated_at).localeCompare(String(b.closed_at ?? b.updated_at)));
  const wins = closed.filter((t) => t.realized_pnl > 0);
  const losses = closed.filter((t) => t.realized_pnl < 0);
  const grossWin = wins.reduce((a, t) => a + t.realized_pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.realized_pnl, 0));
  const total = closed.reduce((a, t) => a + t.realized_pnl, 0);

  let peak = 0;
  let cum = 0;
  let maxDd = 0;
  const rs: number[] = [];
  for (const t of closed) {
    cum += t.realized_pnl;
    if (cum > peak) peak = cum;
    if (peak - cum > maxDd) maxDd = peak - cum;
    if (t.risk_amount > 0) rs.push(t.realized_pnl / t.risk_amount);
  }

  const dayKeys: string[] = [];
  for (let i = 13; i >= 0; i--) dayKeys.push(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
  const byDay = new Map<string, { pnl: number; trades: number }>(dayKeys.map((d) => [d, { pnl: 0, trades: 0 }]));
  for (const t of closed) {
    const d = utcDay(t.closed_at ?? t.updated_at);
    const g = d ? byDay.get(d) : undefined;
    if (g) {
      g.pnl += t.realized_pnl;
      g.trades += 1;
    }
  }
  const starting = Number(opts.startingEquity ?? 0);
  const manual = closed.filter((t) => callerOf(t) === 'manual');

  return {
    closed: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length > 0 ? round((wins.length / closed.length) * 100, 1) : null,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
    avgWinUsd: wins.length > 0 ? round(grossWin / wins.length, 2) : null,
    avgLossUsd: losses.length > 0 ? round(-grossLoss / losses.length, 2) : null,
    expectancyUsd: closed.length > 0 ? round(total / closed.length, 2) : null,
    expectancyR: rs.length > 0 ? round(rs.reduce((a, b) => a + b, 0) / rs.length, 2) : null,
    bestUsd: closed.length > 0 ? round(Math.max(...closed.map((t) => t.realized_pnl)), 2) : null,
    worstUsd: closed.length > 0 ? round(Math.min(...closed.map((t) => t.realized_pnl)), 2) : null,
    maxDrawdownUsd: round(maxDd, 2),
    maxDrawdownPct: starting > 0 ? round((maxDd / starting) * 100, 1) : null,
    byChannel: group(closed, (t) => t.channel || 'unknown'),
    byCoin: group(closed, (t) => t.pair),
    // Keep the caller split in a stable order and show only callers that actually traded.
    byCaller: (['ai', 'fallback', 'manual'] as CallerKey[])
      .map((k) => group(k === 'manual' ? manual : closed.filter((t) => callerOf(t) === k), () => k)[0])
      .filter((g): g is PerfGroup => !!g),
    days: dayKeys.map((date) => ({ date, pnl: round(byDay.get(date)?.pnl ?? 0, 2), trades: byDay.get(date)?.trades ?? 0 })),
  };
}
