import { describe, expect, it } from 'vitest';
import {
  allocateTakeProfits,
  buildEquityCurve,
  computeStats,
  duplicateKey,
  evaluateCandle,
  maxLeverageForStop,
  pnlForQty,
  sizePosition,
  targetProgress,
  type Candle,
  type PositionLike,
} from '../src/lib/engine';
import type { TakeProfit } from '../src/lib/types';

function tps(prices: number[], allocations?: number[]): TakeProfit[] {
  const alloc = allocations ?? allocateTakeProfits(prices.length, [50, 30]);
  return prices.map((price, i) => ({ price, allocation: alloc[i], hitAt: null, hitPrice: null }));
}

function longPos(overrides: Partial<PositionLike> = {}): PositionLike {
  const takeProfits = tps([110, 120]);
  return {
    direction: 'long',
    entryPrice: 100,
    stopLoss: 95,
    qty: 20,
    initialQty: 20,
    takeProfits,
    realizedPnl: 0,
    fees: 0,
    initialRisk: 100,
    ...overrides,
  };
}

function candle(low: number, high: number, open = 100, close = 100, time = 0): Candle {
  return { time, open, high, low, close };
}

describe('allocateTakeProfits', () => {
  it('gives everything to a single target', () => {
    expect(allocateTakeProfits(1, [50, 30])).toEqual([100]);
  });
  it('splits two targets equally from the first weight', () => {
    expect(allocateTakeProfits(2, [50, 30])).toEqual([50, 50]);
  });
  it('splits three targets as 50/30/20', () => {
    expect(allocateTakeProfits(3, [50, 30])).toEqual([50, 30, 20]);
  });
  it('splits the remainder across extra targets', () => {
    expect(allocateTakeProfits(4, [50, 30])).toEqual([50, 30, 10, 10]);
  });
  it('falls back to an equal split with no usable weights', () => {
    const a = allocateTakeProfits(3, []);
    expect(a[0]).toBeCloseTo(33.3333, 3);
    expect(a[2]).toBeCloseTo(33.3334, 3);
    expect(a.reduce((x, y) => x + y, 0)).toBeCloseTo(100, 6);
  });
  it('falls back to an equal split when weights already use 100%', () => {
    const a = allocateTakeProfits(3, [60, 40]);
    expect(a).toEqual([33.3333, 33.3333, 33.3334]);
  });
  it('never returns an allocation for zero targets', () => {
    expect(allocateTakeProfits(0, [50])).toEqual([]);
  });
});

describe('sizePosition (cash only, no leverage)', () => {
  it('buys with all the cash and keeps the fee inside it', () => {
    const r = sizePosition({ cash: 50, entryPrice: 100, stopLoss: 95, direction: 'long', feePct: 0.26 });
    expect(r.ok).toBe(true);
    expect(r.notional).toBeCloseTo(50 / 1.0026, 8);
    expect(r.qty).toBeCloseTo(50 / 1.0026 / 100, 10);
    expect(r.margin).toBeCloseTo(r.notional, 10);
    expect(r.leverageUsed).toBe(1);
    expect(r.riskPerUnit).toBe(5);
    expect(r.riskAmount).toBeCloseTo(r.qty * 5, 10);
    expect(r.entryFee).toBeCloseTo(r.notional * 0.0026, 10);
    expect(r.notional + r.entryFee).toBeCloseTo(50, 8);
  });

  it('uses the whole cash when there is no fee', () => {
    const r = sizePosition({ cash: 500, entryPrice: 100, stopLoss: 90, direction: 'long' });
    expect(r.ok).toBe(true);
    expect(r.notional).toBe(500);
    expect(r.qty).toBe(5);
    expect(r.margin).toBe(500);
    expect(r.leverageUsed).toBe(1);
    expect(r.riskAmount).toBe(50);
  });

  it('sizes a 1x short like cash: margin = notional, no liquidation price', () => {
    // Paper and bots are perp style: a 1x short is allowed. Live shorts keep the venue 2x rule.
    const r = sizePosition({ cash: 50, entryPrice: 100, stopLoss: 105, direction: 'short', feePct: 0.26 });
    expect(r.ok).toBe(true);
    expect(r.leverageUsed).toBe(1);
    expect(r.notional).toBeCloseTo(50 / 1.0026, 8);
    expect(r.qty).toBeCloseTo(50 / 1.0026 / 100, 10);
    expect(r.liquidationPrice).toBeUndefined();
  });

  it('uses leverage: margin = budget / (1 + fee * L), notional = margin * L', () => {
    const r = sizePosition({ cash: 50, entryPrice: 100, stopLoss: 95, direction: 'long', feePct: 0.26, leverage: 10 });
    expect(r.ok).toBe(true);
    expect(r.leverageUsed).toBe(10);
    expect(r.margin).toBeCloseTo(50 / (1 + 0.0026 * 10), 8);
    expect(r.notional).toBeCloseTo(r.margin * 10, 8);
    expect(r.qty).toBeCloseTo(r.notional / 100, 10);
    expect(r.entryFee).toBeCloseTo(r.notional * 0.0026, 10);
    expect(r.margin + r.entryFee).toBeCloseTo(50, 8);
    expect(r.liquidationPrice).toBeCloseTo(90, 8);
  });

  it('opens a short with leverage and puts liquidation on the other side', () => {
    const r = sizePosition({ cash: 50, entryPrice: 100, stopLoss: 102, direction: 'short', feePct: 0.26, leverage: 20 });
    expect(r.ok).toBe(true);
    expect(r.leverageUsed).toBe(20);
    expect(r.qty).toBeCloseTo(r.notional / 100, 10);
    expect(r.liquidationPrice).toBeCloseTo(105, 8);
    expect(r.riskAmount).toBeCloseTo(r.qty * 2, 10);
  });

  it('refuses a stop so far away that liquidation would come first', () => {
    const r = sizePosition({ cash: 50, entryPrice: 100, stopLoss: 90, direction: 'long', leverage: 20 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/liquidation would come first/);
  });

  it('picks the highest leverage that keeps the stop before liquidation', () => {
    // Pair max, desk cap and 0.9 * (entry / stop distance); never below 1 and never above 20.
    expect(maxLeverageForStop(20, 20, 100, 95)).toBe(18);
    expect(maxLeverageForStop(20, 20, 100, 99)).toBe(20);
    expect(maxLeverageForStop(5, 20, 100, 99)).toBe(5);
    expect(maxLeverageForStop(20, 4, 100, 99)).toBe(4);
    expect(maxLeverageForStop(1, 20, 100, 95)).toBe(1);
    expect(maxLeverageForStop(20, 20, 100, 10)).toBe(1);
    expect(maxLeverageForStop(50, 50, 100, 99)).toBe(20);
    expect(maxLeverageForStop(20, 20, 100, 100)).toBe(1);
    // A 2% stop can use the desk max of 20x.
    expect(maxLeverageForStop(20, 20, 200, 196)).toBe(20);
  });

  it('rejects a stop at or above the long entry', () => {
    expect(sizePosition({ cash: 50, entryPrice: 100, stopLoss: 100, direction: 'long' }).ok).toBe(false);
    expect(sizePosition({ cash: 50, entryPrice: 100, stopLoss: 105, direction: 'long' }).reason).toMatch(/below the long entry/);
  });

  it('rejects bad cash and prices', () => {
    const base = { cash: 50, entryPrice: 100, stopLoss: 95, direction: 'long' as const };
    expect(sizePosition({ ...base, cash: 0 }).ok).toBe(false);
    expect(sizePosition({ ...base, cash: -5 }).ok).toBe(false);
    expect(sizePosition({ ...base, entryPrice: 0 }).ok).toBe(false);
    expect(sizePosition({ ...base, stopLoss: -1 }).ok).toBe(false);
  });
});

describe('pnlForQty', () => {
  it('computes long and short PnL', () => {
    expect(pnlForQty('long', 100, 110, 2)).toBe(20);
    expect(pnlForQty('long', 100, 90, 2)).toBe(-20);
    expect(pnlForQty('short', 100, 90, 2)).toBe(20);
    expect(pnlForQty('short', 100, 110, 2)).toBe(-20);
  });
});

describe('evaluateCandle', () => {
  it('hits TP1 for half the position, then TP2 for the rest', () => {
    const pos = longPos();
    const e1 = evaluateCandle(pos, candle(99, 111, 100, 110.5, 0), 0);
    expect(e1).toHaveLength(1);
    expect(e1[0]).toMatchObject({ type: 'tp', price: 110, qty: 10, pnl: 100, tpIndex: 0 });
    expect(pos.qty).toBe(10);
    expect(pos.takeProfits[0].hitAt).not.toBeNull();
    expect(pos.takeProfits[0].hitPrice).toBe(110);
    expect(pos.takeProfits[1].hitAt).toBeNull();

    const e2 = evaluateCandle(pos, candle(105, 121, 110, 120, 60_000), 0);
    expect(e2).toHaveLength(1);
    expect(e2[0]).toMatchObject({ type: 'tp', price: 120, qty: 10, pnl: 200, tpIndex: 1 });
    expect(pos.qty).toBe(0);
    expect(pos.realizedPnl).toBe(300);
  });

  it('does not hit TP1 twice on later candles', () => {
    const pos = longPos();
    evaluateCandle(pos, candle(99, 111, 100, 110, 0), 0);
    const e2 = evaluateCandle(pos, candle(105, 112, 110, 111, 60_000), 0);
    expect(e2).toEqual([]);
    expect(pos.qty).toBe(10);
  });

  it('assumes the stop first when one candle touches stop and target', () => {
    const pos = longPos();
    const e = evaluateCandle(pos, candle(94, 112, 100, 111, 0), 0);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ type: 'sl', price: 95, qty: 20, pnl: -100 });
    expect(pos.qty).toBe(0);
    expect(pos.realizedPnl).toBe(-100);
    expect(pos.takeProfits.every((t) => t.hitAt === null)).toBe(true);
  });

  it('fills at the candle open when price gaps through the stop', () => {
    const pos = longPos();
    const e = evaluateCandle(pos, candle(88, 91, 90, 89, 0), 0);
    expect(e[0]).toMatchObject({ type: 'sl', price: 90, qty: 20, pnl: -200 });
  });

  it('fills at the candle open when price gaps through a target', () => {
    const pos = longPos();
    const e = evaluateCandle(pos, candle(120, 125, 122, 124, 0), 0);
    // TP1 (110) and TP2 (120) both fill at the open (122), which is better than the target prices.
    expect(e).toHaveLength(2);
    expect(e[0]).toMatchObject({ type: 'tp', price: 122, qty: 10, pnl: 220 });
    expect(e[1]).toMatchObject({ type: 'tp', price: 122, qty: 10, pnl: 220 });
    expect(pos.qty).toBe(0);
  });

  it('takes the stop on the rest of the position after TP1 was already hit', () => {
    const pos = longPos();
    evaluateCandle(pos, candle(99, 111, 100, 110, 0), 0);
    const e = evaluateCandle(pos, candle(95, 108, 108, 96, 60_000), 0);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ type: 'sl', price: 95, qty: 10, pnl: -50 });
    expect(pos.realizedPnl).toBe(50);
  });

  it('works for shorts', () => {
    const pos: PositionLike = {
      direction: 'short',
      entryPrice: 100,
      stopLoss: 105,
      qty: 20,
      initialQty: 20,
      takeProfits: tps([90, 80]),
      realizedPnl: 0,
      fees: 0,
      initialRisk: 100,
    };
    const e1 = evaluateCandle(pos, candle(89, 101, 100, 90, 0), 0);
    expect(e1[0]).toMatchObject({ type: 'tp', price: 90, qty: 10, pnl: 100 });
    expect(pos.qty).toBe(10);
    const e2 = evaluateCandle(pos, candle(99, 106, 99, 105, 60_000), 0);
    expect(e2[0]).toMatchObject({ type: 'sl', price: 105, qty: 10, pnl: -50 });
    expect(pos.qty).toBe(0);
    expect(pos.realizedPnl).toBe(50);
  });

  it('applies fees to both exits and the entry fee is added by the caller', () => {
    const pos = longPos();
    const e = evaluateCandle(pos, candle(99, 111, 100, 110, 0), 0.1);
    // exit notional 1100 * 0.1% = 1.1 fee
    expect(e[0].fee).toBeCloseTo(1.1, 8);
    expect(e[0].pnl).toBeCloseTo(100 - 1.1, 8);
    expect(pos.fees).toBeCloseTo(1.1, 8);
  });

  it('honours non-default TP allocations', () => {
    const pos = longPos({ takeProfits: tps([110, 115, 120], [50, 25, 25]) });
    const e = evaluateCandle(pos, candle(99, 121, 100, 120, 0), 0);
    expect(e.map((x) => x.qty)).toEqual([10, 5, 5]);
    expect(pos.qty).toBe(0);
    expect(pos.realizedPnl).toBe(100 + 75 + 100);
  });

  it('does nothing when no level is touched', () => {
    const pos = longPos();
    expect(evaluateCandle(pos, candle(96, 109, 100, 105, 0), 0.05)).toEqual([]);
    expect(pos.qty).toBe(20);
    expect(pos.realizedPnl).toBe(0);
  });
});

describe('stats and equity curve', () => {
  const trades = [
    { status: 'closed', mode: 'paper', realized_pnl: 200, risk_amount: 100, closed_at: '2026-01-01T00:00:00Z', fees: 1 },
    { status: 'closed', mode: 'paper', realized_pnl: -100, risk_amount: 100, closed_at: '2026-01-02T00:00:00Z', fees: 1 },
    { status: 'closed', mode: 'paper', realized_pnl: 50, risk_amount: 100, closed_at: '2026-01-03T00:00:00Z', fees: 0.5 },
    { status: 'open', mode: 'paper', realized_pnl: 40, risk_amount: 100, closed_at: null, fees: 0.2 },
    { status: 'cancelled', mode: 'paper', realized_pnl: 0, risk_amount: 100, closed_at: null, fees: 0 },
  ];

  it('computes win rate, average R, total PnL and profit factor', () => {
    const s = computeStats(trades, 1000);
    expect(s.equity).toBe(1150);
    expect(s.totalPnl).toBe(150);
    expect(s.totalPnlPct).toBe(15);
    expect(s.closedTrades).toBe(3);
    expect(s.wins).toBe(2);
    expect(s.losses).toBe(1);
    expect(s.winRate).toBeCloseTo(66.7, 1);
    expect(s.avgR).toBe(0.5);
    expect(s.totalR).toBe(1.5);
    expect(s.profitFactor).toBeCloseTo(2.5, 6);
    expect(s.feesPaid).toBeCloseTo(2.5, 6);
  });

  it('handles an account with no closed trades', () => {
    const s = computeStats([], 1000);
    expect(s.equity).toBe(1000);
    expect(s.winRate).toBeNull();
    expect(s.avgR).toBeNull();
    expect(s.closedTrades).toBe(0);
  });

  it('builds the equity curve in close order', () => {
    const curve = buildEquityCurve(trades, 1000);
    expect(curve.map((p) => p.equity)).toEqual([1000, 1200, 1100, 1150]);
    expect(curve[0].label).toBe('Start');
  });

  it('builds a flat curve with no trades', () => {
    expect(buildEquityCurve([], 500)).toEqual([{ ts: new Date(0).toISOString(), equity: 500, label: 'Start' }]);
  });
});

describe('targetProgress and duplicateKey', () => {
  it('measures progress toward the first open target', () => {
    const base = {
      direction: 'long' as const,
      entry_price: 100,
      stop_loss: 95,
      take_profits: tps([110, 120]),
      status: 'open' as const,
    };
    expect(targetProgress({ ...base, current_price: 105 })).toBeCloseTo(0.5, 6);
    expect(targetProgress({ ...base, current_price: 98 })).toBeCloseTo(-0.2, 6);
    expect(targetProgress({ ...base, current_price: 112 })).toBeCloseTo(1.2, 6);
    expect(targetProgress({ ...base, direction: 'short', current_price: 105 })).toBeCloseTo(-0.5, 6);
    expect(targetProgress({ ...base, current_price: null })).toBeNull();
  });

  it('builds a stable duplicate key', () => {
    expect(duplicateKey('btc', 'long', 43687)).toBe('BTC:long:43687');
  });
});
