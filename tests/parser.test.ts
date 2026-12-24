import { describe, expect, it } from 'vitest';
import { detectManagement, parseSignal, plannedEntry } from '../src/lib/parser';

describe('parseSignal — real @brainssignals formats', () => {
  it('parses the multi-line BTC post', () => {
    const s = parseSignal('#BTC\n\nlong cmp\n\nSl 43687\nTp 48379\n\nApply risk management');
    expect(s.kind).toBe('signal');
    expect(s.pair).toBe('BTC');
    expect(s.direction).toBe('long');
    expect(s.entryType).toBe('market');
    expect(s.entry).toBeNull();
    expect(s.stopLoss).toBe(43687);
    expect(s.takeProfits).toEqual([48379]);
    expect(s.leverage).toBeNull();
    expect(s.needsReview).toBe(false);
    expect(s.confidence).toBeGreaterThanOrEqual(0.9);
    expect(s.issues).toEqual([]);
  });

  it('parses the AAVE one-liner', () => {
    const s = parseSignal('#AAVE  short CMP  SL 100.74 Tp 70.98  Apply risk management');
    expect(s.kind).toBe('signal');
    expect(s.pair).toBe('AAVE');
    expect(s.direction).toBe('short');
    expect(s.entryType).toBe('market');
    expect(s.stopLoss).toBe(100.74);
    expect(s.takeProfits).toEqual([70.98]);
    expect(s.needsReview).toBe(false);
  });

  it('parses the AT post with leverage advice', () => {
    const s = parseSignal(
      '#AT\n\nLONG cmp\n\nSl 0.03829\nTp 0.13009\n\nUse 5% capital with 5x leverage \n\nEXTREMELY VOLATILE',
    );
    expect(s.kind).toBe('signal');
    expect(s.pair).toBe('AT');
    expect(s.direction).toBe('long');
    expect(s.entryType).toBe('market');
    expect(s.stopLoss).toBeCloseTo(0.03829, 8);
    expect(s.takeProfits).toEqual([0.13009]);
    expect(s.leverage).toBe(5);
    expect(s.suggestedCapitalPct).toBe(5);
    expect(s.needsReview).toBe(false);
    expect(s.issues).toEqual([]);
  });

  it('parses a lower-case post with punctuation and leverage', () => {
    const s = parseSignal('btc long cmp. sl: 43687 tp: 48379 lev 20x');
    expect(s.pair).toBe('BTC');
    expect(s.direction).toBe('long');
    expect(s.stopLoss).toBe(43687);
    expect(s.takeProfits).toEqual([48379]);
    expect(s.leverage).toBe(20);
    expect(s.needsReview).toBe(false);
  });
});

describe('parseSignal — other realistic formats', () => {
  it('parses entry zone, indexed TPs, SL and leverage over many lines', () => {
    const s = parseSignal(
      '#PEPE LONG\nEntry Zone: 0.0000120 - 0.0000130\nTP1: 0.0000140\nTP2 0.0000155\nTP3 0.0000170\nSL: 0.0000105\nLeverage: 10x',
    );
    expect(s.kind).toBe('signal');
    expect(s.pair).toBe('PEPE');
    expect(s.direction).toBe('long');
    expect(s.entryType).toBe('range');
    expect(s.entryLow).toBeCloseTo(0.000012, 10);
    expect(s.entryHigh).toBeCloseTo(0.000013, 10);
    // Long buys at the upper edge of the zone.
    expect(plannedEntry(s)).toBeCloseTo(0.000013, 10);
    expect(s.takeProfits.map((x) => Number((x * 1e7).toFixed(2)))).toEqual([140, 155, 170]);
    expect(s.stopLoss).toBeCloseTo(0.0000105, 10);
    expect(s.leverage).toBe(10);
    expect(s.needsReview).toBe(false);
    expect(s.confidence).toBe(1);
  });

  it('parses a short limit with targets sorted nearest-first', () => {
    const s = parseSignal('#ETH short\nEntry: 3200\nTP: 2900 / 3000 / 3100\nSL: 3350\nLeverage 15x');
    expect(s.pair).toBe('ETH');
    expect(s.direction).toBe('short');
    expect(s.entryType).toBe('limit');
    expect(s.entry).toBe(3200);
    expect(s.takeProfits).toEqual([3100, 3000, 2900]);
    expect(s.stopLoss).toBe(3350);
    expect(s.leverage).toBe(15);
    expect(s.needsReview).toBe(false);
  });

  it('uses the lower edge of a short entry zone', () => {
    const s = parseSignal('#SOL short\nEntry zone 150 - 155\nSL 162\nTP 140\nTP 130');
    expect(s.entryType).toBe('range');
    expect(plannedEntry(s)).toBe(150);
    expect(s.takeProfits).toEqual([140, 130]);
    expect(s.needsReview).toBe(false);
  });

  it('understands comma thousands, k suffix and space separated target lists', () => {
    const s = parseSignal('#BTC LONG Entry 60,000 SL 58,000 TP 63,000 65,000 68k');
    expect(s.entry).toBe(60000);
    expect(s.stopLoss).toBe(58000);
    expect(s.takeProfits).toEqual([63000, 65000, 68000]);
    expect(s.needsReview).toBe(false);
  });

  it('does not read a percentage or the capital hint as a target or leverage', () => {
    const s = parseSignal('#SOL long cmp SL 90 TP 120 (50%)\nTP2 140\nUse 2% capital 5x leverage');
    expect(s.takeProfits).toEqual([120, 140]);
    expect(s.leverage).toBe(5);
    expect(s.suggestedCapitalPct).toBe(2);
    expect(s.needsReview).toBe(false);
  });

  it('accepts "Take Profit" wording and TPs on the same line as SL', () => {
    const s = parseSignal('#WIF LONG CMP SL 1.20 TP 1.50 and 1.80 TP 2.10');
    expect(s.direction).toBe('long');
    expect(s.stopLoss).toBe(1.2);
    expect(s.takeProfits).toEqual([1.5, 1.8, 2.1]);
    expect(s.needsReview).toBe(false);
  });

  it('reads pair styles like BTCUSDT and $BTC', () => {
    expect(parseSignal('BTCUSDT long\nSL 100\nTP 120\nEntry 105').pair).toBe('BTC');
    expect(parseSignal('$DOGE short cmp SL 0.5 TP 0.3').pair).toBe('DOGE');
    expect(parseSignal('#BTCUSDT long cmp SL 100 TP 120').pair).toBe('BTC');
  });
});

describe('parseSignal — flags instead of guessing', () => {
  it('flags a missing stop loss', () => {
    const s = parseSignal('#DOGE long cmp TP 0.5');
    expect(s.kind).toBe('signal');
    expect(s.isTradeCandidate).toBe(true);
    expect(s.needsReview).toBe(true);
    expect(s.stopLoss).toBeNull();
    expect(s.issues.join(' | ')).toMatch(/Stop loss not found/);
    expect(s.confidence).toBeLessThan(0.75);
  });

  it('flags a missing entry with no CMP keyword', () => {
    const s = parseSignal('#WIF long\nSL 1.5\nTP 2.5');
    expect(s.needsReview).toBe(true);
    expect(s.entryType).toBeNull();
    expect(s.issues.join(' | ')).toMatch(/No entry price/);
  });

  it('flags a take profit on the wrong side of the stop (market entry)', () => {
    const s = parseSignal('#BTC long cmp SL 50000 TP 45000');
    expect(s.needsReview).toBe(true);
    expect(s.takeProfits).toEqual([]);
    expect(s.issues.join(' | ')).toMatch(/wrong side/);
  });

  it('flags a stop on the wrong side of a numeric entry and drops bad TPs', () => {
    const s = parseSignal('#BTC long Entry 60000 SL 61000 TP 59000 TP 65000');
    expect(s.needsReview).toBe(true);
    expect(s.issues.join(' | ')).toMatch(/not below the long entry/);
    expect(s.issues.join(' | ')).toMatch(/wrong side of the long entry/);
    expect(s.takeProfits).toEqual([65000]);
  });

  it('flags a short with the stop below entry', () => {
    const s = parseSignal('#ETH short Entry 3000 SL 2900 TP 2500');
    expect(s.needsReview).toBe(true);
    expect(s.issues.join(' | ')).toMatch(/not above the short entry/);
  });

  it('flags a stop equal to entry', () => {
    const s = parseSignal('#BTC long Entry 60000 SL 60000 TP 65000');
    expect(s.needsReview).toBe(true);
    expect(s.issues.join(' | ')).toMatch(/Stop loss equals entry/);
  });

  it('flags posts that mention both LONG and SHORT', () => {
    const s = parseSignal('#BTC long short cmp SL 90 TP 120');
    expect(s.needsReview).toBe(true);
    expect(s.issues.join(' | ')).toMatch(/both LONG and SHORT/);
  });

  it('flags absurd leverage', () => {
    const s = parseSignal('#BTC long cmp SL 90 TP 120 500x');
    expect(s.needsReview).toBe(true);
    expect(s.leverage).toBeNull();
    expect(s.issues.join(' | ')).toMatch(/out of range/);
  });

  it('flags a second stop loss', () => {
    const s = parseSignal('#BTC long cmp SL 90 SL 91 TP 120');
    expect(s.stopLoss).toBe(90);
    expect(s.issues.join(' | ')).toMatch(/More than one stop loss/);
    expect(s.needsReview).toBe(true);
  });

  it('treats a post with only a pair and direction as a review candidate', () => {
    const s = parseSignal('#BTC long');
    expect(s.kind).toBe('signal');
    expect(s.isTradeCandidate).toBe(true);
    expect(s.needsReview).toBe(true);
    expect(s.issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe('non-signal posts', () => {
  it('classifies chatter as noise', () => {
    expect(parseSignal("Gm trader's").kind).toBe('noise');
    expect(parseSignal("React if you're active🤸‍♂🤸‍♂🤸‍♂").kind).toBe('noise');
    expect(parseSignal('Not so useless after all😁😁').kind).toBe('noise');
    expect(parseSignal('#').kind).toBe('noise');
  });

  it('classifies management posts without turning them into trades', () => {
    const partial = parseSignal('Close 50% on this too💸🚀🥳🥳');
    expect(partial.kind).toBe('management');
    expect(partial.isTradeCandidate).toBe(false);
    expect(partial.management).toMatchObject({ intent: 'partial_close', percent: 50 });

    const be = parseSignal('Kindly break even and take partials🥳🚀💸💸💸');
    expect(be.kind).toBe('management');
    expect(be.management?.intent).toBe('break_even');

    const full = parseSignal("Close fully if you're satisfied🥳💸🚀🚀🏋‍♂");
    expect(full.kind).toBe('management');
    expect(full.management?.intent).toBe('close_all');

    const be2 = parseSignal('Kindly break even\n\nClose 50% profits 🥳🚀💸💸💸');
    expect(be2.kind).toBe('management');
    expect(be2.management?.intent).toBe('break_even');

    const move = parseSignal('Moving too🚀🥳💸💸');
    expect(move.kind).toBe('management');
    expect(move.management?.intent).toBe('update');

    const trail = parseSignal('Move SL to entry now');
    expect(trail.kind).toBe('management');
    expect(trail.verdict).toBeUndefined();
    expect(trail.management?.intent).toBe('move_stop');
  });

  it('prefers signal classification when a post has real levels', () => {
    const s = parseSignal('#BTC long cmp SL 43687 TP 48379 Apply risk management');
    expect(s.kind).toBe('signal');
    expect(s.management).toBeNull();
  });

  it('detectManagement returns null for plain chatter', () => {
    expect(detectManagement('Massive profits 🚀🥳💸💸')).toMatchObject({ intent: 'update' });
    expect(detectManagement('gm')).toBeNull();
  });
});
