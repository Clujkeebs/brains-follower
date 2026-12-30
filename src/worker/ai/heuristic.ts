// Deterministic fallback trader.
//
// When no AI model answers (all providers cooling down, no keys set), the desk can still make
// a disciplined call with this rule check instead of skipping every signal. It is opt-in
// (Settings → Trading → "Rule fallback when the AI is offline") and every trade it takes is
// marked provider "heuristic", so it is always visible what made the call.
//
// The rules mirror what a careful trader checks before entering:
//   1. Reward:risk to the first target must be at least 1 (or the owner's minimum when higher).
//   2. The stop must be a sane distance: not noise (< 0.3%), not careless (> 20%).
//   3. Momentum must not strongly contradict the trade (no knife catching).
//   4. The first target must be reachable: within 2.5x the distance price travelled in 24h.
//   5. Hype and scam language ("guaranteed", "100%", "sure shot") skips the trade.
//   6. A long entry right below a target (less than half the stop distance left) skips: late entry.
//
// It returns the same shape as an AI pass, with a fixed confidence of 0.55, so the owner's
// minimum-confidence rule still gates heuristic trades like AI ones.

import type { TradeCallDecision } from './exec';

/** Words that mark a post as hype; a disciplined desk does not trade them. */
const HYPE_RE = /\b(guaranteed?|guarantee|sure\s?shot|can'?t\s?lose|risk[- ]free|100%?\s*(profit|win|sure|safe)|cannot\s?lose|moon\s?shot\s?guaranteed)\b/i;

/** Lowest reward:risk the fallback accepts to the first target. */
const MIN_REWARD_RISK = 1.0;
/** Stop distance limits as a percent of the entry price. */
const MIN_STOP_PCT = 0.3;
const MAX_STOP_PCT = 20;
/** Momentum contradiction: skip a long after a steep fall on both frames, and the reverse. */
const MOMENTUM_1H_PCT = 3;
const MOMENTUM_24H_PCT = 8;
/** A first target further than this multiple of the 24h range is not reachable in a day trade. */
const MAX_TARGET_RANGE_MULTIPLE = 2.5;

/**
 * Make the fallback trade call from the same brief the AI sees. Pure: same brief in,
 * same decision out. `minRewardRisk` is the owner's desk rule when set (0 = off).
 */
export function heuristicCall(b: {
  postText: string;
  direction?: 'long' | 'short';
  stopLoss: number;
  takeProfits: number[];
  stopPct: number;
  firstTargetPct: number;
  rewardRisk: number | null;
  market: {
    price: number;
    change1hPct: number | null;
    change24hPct: number | null;
    high24h: number | null;
    low24h: number | null;
    rangePosPct: number | null;
    candles: number;
  } | null;
  ownerMinRewardRisk?: number;
}): TradeCallDecision {
  const dir = b.direction ?? 'long';
  const skip = (reason: string): TradeCallDecision => ({ call: 'skip', confidence: 0.55, reason, raw: 'heuristic' });
  const execute = (reason: string): TradeCallDecision => ({ call: 'execute', confidence: 0.55, reason, raw: 'heuristic' });

  // 1. Hype and scam language.
  if (HYPE_RE.test(b.postText)) {
    return skip('Rule fallback: the post uses guaranteed-profit language. No trade.');
  }

  // 2. Take profits must exist.
  if (b.takeProfits.length === 0) {
    return skip('Rule fallback: no valid take profit. No trade.');
  }

  // 3. Reward:risk to the first target.
  const minRr = Math.max(MIN_REWARD_RISK, Number(b.ownerMinRewardRisk ?? 0) || 0);
  if (b.rewardRisk === null || !(b.rewardRisk >= minRr)) {
    return skip(`Rule fallback: reward:risk ${b.rewardRisk ?? 'n/a'} to the first target is below ${round1(minRr)}. No trade.`);
  }

  // 4. Stop distance sanity.
  if (b.stopPct < MIN_STOP_PCT) {
    return skip(`Rule fallback: the stop is only ${round1(b.stopPct)}% away, inside market noise. No trade.`);
  }
  if (b.stopPct > MAX_STOP_PCT) {
    return skip(`Rule fallback: the stop is ${round1(b.stopPct)}% away, too far for a disciplined trade. No trade.`);
  }

  const m = b.market;
  if (m) {
    // 5. Momentum contradiction: a long while both frames fell steeply is knife catching.
    const c1 = m.change1hPct;
    const c24 = m.change24hPct;
    if (dir === 'long' && c1 !== null && c24 !== null && c1 <= -MOMENTUM_1H_PCT && c24 <= -MOMENTUM_24H_PCT) {
      return skip(`Rule fallback: ${round1(c1)}% in the last hour and ${round1(c24)}% in 24h against a long. No trade.`);
    }
    if (dir === 'short' && c1 !== null && c24 !== null && c1 >= MOMENTUM_1H_PCT && c24 >= MOMENTUM_24H_PCT) {
      return skip(`Rule fallback: ${round1(c1)}% in the last hour and ${round1(c24)}% in 24h against a short. No trade.`);
    }

    // 6. Reachable first target: not further than 2.5x the 24h travelled range.
    if (m.high24h !== null && m.low24h !== null && m.high24h > m.low24h && m.price > 0) {
      const range = m.high24h - m.low24h;
      const firstTp = b.takeProfits[0];
      const distToTp = Math.abs(firstTp - m.price);
      if (distToTp > MAX_TARGET_RANGE_MULTIPLE * range) {
        return skip(`Rule fallback: the first target is ${round1((distToTp / range) * 100)}% of the 24h range away, too far to reach soon. No trade.`);
      }
      // 7. Late entry: less than a third of the stop distance left to the first target.
      const distToStop = Math.abs(m.price - b.stopLoss);
      if (distToStop > 0 && distToTp < distToStop / 3) {
        return skip('Rule fallback: the price is already close to the first target (late entry). No trade.');
      }
    }
  }

  const rrText = b.rewardRisk !== null ? `reward:risk ${round1(b.rewardRisk)}` : 'the setup';
  const trendText = m && m.change24hPct !== null ? `, 24h ${round1(m.change24hPct)}%` : '';
  return execute(`Rule fallback (AI offline): ${rrText} to the first target, a ${round1(b.stopPct)}% stop${trendText}. The setup passes the desk's written rules.`);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
