/// <reference types="node" />
// Dashboard performance analytics: profit factor, expectancy, drawdown, daily strip, splits.
import { describe, expect, it } from 'vitest';
import { callerOf, summarizeTrades } from '../src/lib/analytics';
import type { PositionRow } from '../src/lib/types';

const trade = (over: Partial<PositionRow>): PositionRow =>
  ({
    status: 'closed',
    mode: 'paper',
    pair: 'BTC',
    channel: 'alpha',
    ai_provider: null,
    ai_model: null,
    realized_pnl: 0,
    risk_amount: 10,
    closed_at: '2026-12-29T10:00:00.000Z',
    updated_at: '2026-12-29T10:00:00.000Z',
    ...over,
  }) as unknown as PositionRow;

describe('summarizeTrades', () => {
  const now = Date.parse('2026-12-30T12:00:00.000Z');
  const rows = [
    trade({ realized_pnl: 20, ai_provider: 'kilo', ai_model: 'model-x', channel: 'alpha' }),
    trade({ realized_pnl: -10, ai_provider: 'heuristic', ai_model: 'rule-fallback', channel: 'beta' }),
    trade({ realized_pnl: 5, channel: 'alpha' }),
    // Still open: never counted.
    trade({ status: 'open', realized_pnl: 99, closed_at: null }),
  ];
  const perf = summarizeTrades(rows, { now, startingEquity: 100 });

  it('computes the headline numbers', () => {
    expect(perf.closed).toBe(3);
    expect(perf.wins).toBe(2);
    expect(perf.losses).toBe(1);
    expect(perf.winRatePct).toBeCloseTo(66.7, 1);
    expect(perf.profitFactor).toBeCloseTo(2.5, 2); // 25 won / 10 lost
    expect(perf.avgWinUsd).toBeCloseTo(12.5, 2);
    expect(perf.avgLossUsd).toBeCloseTo(-10, 2);
    expect(perf.expectancyUsd).toBeCloseTo(5, 2);
    expect(perf.expectancyR).toBeCloseTo(0.5, 2); // (2 - 1 + 0.5) / 3
    expect(perf.bestUsd).toBeCloseTo(20, 2);
    expect(perf.worstUsd).toBeCloseTo(-10, 2);
    expect(perf.maxDrawdownUsd).toBeCloseTo(10, 2); // 20 -> 10 -> 15
    expect(perf.maxDrawdownPct).toBeCloseTo(10, 1);
  });

  it('splits results by source, coin and caller', () => {
    expect(perf.byChannel[0]).toMatchObject({ key: 'alpha', trades: 2, wins: 2, totalUsd: 25 });
    expect(perf.byChannel[1]).toMatchObject({ key: 'beta', trades: 1, wins: 0, totalUsd: -10 });
    expect(perf.byCoin[0]).toMatchObject({ key: 'BTC', trades: 3, totalUsd: 15 });
    expect(perf.byCaller.map((g) => g.key)).toEqual(['ai', 'fallback', 'manual']);
    expect(perf.byCaller.find((g) => g.key === 'fallback')?.totalUsd).toBe(-10);
  });

  it('buckets closed trades into the last 14 UTC days, oldest first', () => {
    expect(perf.days).toHaveLength(14);
    expect(perf.days[0].date).toBe('2026-12-17');
    expect(perf.days[13].date).toBe('2026-12-30');
    expect(perf.days[12]).toMatchObject({ date: '2026-12-29', pnl: 15, trades: 3 });
    expect(perf.days[13]).toMatchObject({ date: '2026-12-30', pnl: 0, trades: 0 });
  });

  it('reports no profit factor when nothing was lost, and handles no trades', () => {
    const noLoss = summarizeTrades([trade({ realized_pnl: 4 })], { now });
    expect(noLoss.profitFactor).toBeNull();
    const none = summarizeTrades([], { now });
    expect(none.closed).toBe(0);
    expect(none.winRatePct).toBeNull();
    expect(none.expectancyUsd).toBeNull();
  });

  it('labels the caller of a trade', () => {
    expect(callerOf({ ai_provider: 'heuristic', ai_model: 'rule-fallback' } as PositionRow)).toBe('fallback');
    expect(callerOf({ ai_provider: 'kilo', ai_model: 'm' } as PositionRow)).toBe('ai');
    expect(callerOf({ ai_provider: null, ai_model: 'm' } as PositionRow)).toBe('ai');
    expect(callerOf({ ai_provider: null, ai_model: null } as PositionRow)).toBe('manual');
  });
});
