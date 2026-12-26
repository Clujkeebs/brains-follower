// AI trade call for one clean signal, long or short (paper and live).
//
// Pass 1 locks in a call: execute or skip. Pass 2 re-checks that call with fresh Kraken market
// facts (price, 1h and 24h change, 24h range). The desk applies the final call:
//   execute -> follow.ts opens a market order; skip -> no trade (signal status ai_skipped).
// If no AI model answers the lock or the re-check, or the reply is not valid, no trade is taken
// (signal status ai_unavailable / ai_skipped) and the reason is saved on the signal.
// The AI never changes the stop loss, the take profits or the size: those stay fixed by code.

import { round } from '../../lib/engine';
import type { AiCall, AiCallPass, Direction, Mode, Settings, SignalRow } from '../../lib/types';
import { buildExecPrompt, buildRecheckPrompt, completeJsonWithAi, parseTradeCall, type ExecBrief } from '../ai';
import type { Env } from '../env';
import { makePriceContext, summarizeMarket, type MarketRef } from '../prices';


export interface EntryCallInput {
  sig: SignalRow;
  postText: string;
  mode: Mode;
  settings: Settings;
  ref: MarketRef;
  /** Market entry price used for sizing and for the locked facts. */
  price: number;
  stopLoss: number;
  takeProfits: number[];
  droppedTakeProfits: number;
  freeCash: number;
  notional: number;
  qty: number;
  /** Signal direction; defaults to the signal's own direction. */
  direction?: Direction;
  /** Leverage the desk will use for this trade (venue max for the pair, capped by Settings). */
  leverage?: number;
  openPositions: Array<{ pair: string; pnlPct: number | null }>;
  /** Free-text owner rules (Settings → Desk rules), sent to the AI in both prompts. */
  ownerRules?: string | null;
}

function briefBase(input: EntryCallInput, price: number, takeProfits: number[], dropped: number, market: ExecBrief['market']): ExecBrief {
  const risk = Math.abs(price - input.stopLoss);
  const firstTp = takeProfits.length > 0 ? takeProfits[0] : null;
  const stopPct = price > 0 && risk > 0 ? round((risk / price) * 100, 3) : 0;
  const firstTargetPct = firstTp !== null && price > 0 ? round((Math.abs(firstTp - price) / price) * 100, 3) : 0;
  const r = input.sig.ai_review;
  return {
    postText: input.postText,
    pair: input.sig.pair ?? input.ref.pair,
    symbol: input.ref.symbol,
    // Perp market facts (Bybit) on a live Bybit entry; Kraken data on paper and Kraken live.
    venue: input.ref.source === 'bybit' ? 'bybit' : 'kraken',
    mode: input.mode,
    direction: input.direction ?? input.sig.direction ?? 'long',
    leverage: input.leverage ?? 1,
    signalEntryType: input.sig.entry_type,
    signalEntry: input.sig.entry,
    stopLoss: input.stopLoss,
    takeProfits,
    droppedTakeProfits: dropped,
    stopPct,
    firstTargetPct,
    rewardRisk: stopPct > 0 ? round(firstTargetPct / stopPct, 2) : null,
    positionSizePct: input.settings.position_size_pct,
    feePct: input.settings.fee_pct,
    freeCash: input.freeCash,
    orderNotional: input.notional,
    orderQty: price > 0 ? round(input.notional / price, 8) : input.qty,
    openPositions: input.openPositions,
    review: r ? { verdict: r.verdict, confidence: r.confidence, summary: r.summary, reasons: r.reasons, imageRead: r.image_read } : null,
    market,
    ownerRules: input.ownerRules?.trim() ? input.ownerRules.trim().slice(0, 1000) : null,
  };
}

/**
 * Ask the AI for the trade call: lock in a call, then re-check it with fresh market facts.
 * Never throws. `final` is 'execute' only when the re-check pass answered execute.
 */
export async function runEntryCall(env: Env, input: EntryCallInput): Promise<AiCall> {
  const at = new Date().toISOString();
  const base: AiCall = {
    lock: null,
    recheck: null,
    final: 'skip',
    reversed: false,
    error: null,
    price: input.price,
    recheck_price: null,
    at,
    mode: input.mode,
  };

  // Lock pass: hourly market facts at the entry price used for sizing.
  const lockHourly = await makePriceContext(env).hourly(input.ref, 30);
  const lockBrief = briefBase(input, input.price, input.takeProfits, input.droppedTakeProfits, summarizeMarket(lockHourly, input.price));
  // A model that answers with unusable text counts as a failure: the next model is tried.
  const first = await completeJsonWithAi(env, buildExecPrompt(lockBrief), parseTradeCall);
  if (!first.ok) return { ...base, error: first.error || 'No AI model is configured' };
  const locked = first.value;
  const lock: AiCallPass = { call: locked.call, confidence: locked.confidence, reason: locked.reason, provider: first.provider, model: first.model };

  // Re-check pass: fresh price and fresh hourly facts, then the AI judges its own locked call.
  // No fresh price = no re-check (and so no trade): the AI must judge the price it will be executed at.
  const reCtx = makePriceContext(env);
  const freshPrice = await reCtx.price(input.ref);
  if (freshPrice === null || !(freshPrice > 0)) {
    return { ...base, lock, error: `AI re-check unavailable: fresh ${input.ref.source === 'bybit' ? 'Bybit' : 'Kraken'} price unavailable` };
  }
  const freshHourly = await reCtx.hourly(input.ref, 30);
  // Every fact in the re-check brief is recomputed at the fresh price, which becomes the entry price.
  const dir = input.direction ?? input.sig.direction ?? 'long';
  const movedTps = input.takeProfits.filter((tp) => (dir === 'long' ? tp > freshPrice : tp < freshPrice));
  const movedDropped = input.droppedTakeProfits + (input.takeProfits.length - movedTps.length);
  const reBrief = briefBase(input, freshPrice, movedTps, movedDropped, summarizeMarket(freshHourly, freshPrice));
  const second = await completeJsonWithAi(env, buildRecheckPrompt(reBrief, locked), parseTradeCall);
  if (!second.ok) return { ...base, lock, recheck_price: freshPrice, error: `AI re-check unavailable: ${second.error || 'No answer'}` };
  const checked = second.value;
  const recheck: AiCallPass = { call: checked.call, confidence: checked.confidence, reason: checked.reason, provider: second.provider, model: second.model };
  return {
    lock,
    recheck,
    final: recheck.call,
    reversed: recheck.call !== lock.call,
    error: null,
    price: input.price,
    recheck_price: freshPrice,
    at,
    mode: input.mode,
  };
}

export async function saveAiCall(env: Env, signalId: number, call: AiCall): Promise<void> {
  await env.DB.prepare(`UPDATE signals SET ai_call = ? WHERE id = ?`).bind(JSON.stringify(call), signalId).run();
}

const pctText = (n: number) => `${Math.round(n * 100)}%`;

/** Short line for the position note. */
export function aiCallShort(call: AiCall): string {
  if (!call.lock) return 'AI call: none (AI unavailable)';
  if (!call.recheck) return `AI call: locked ${call.lock.call}, re-check missing`;
  if (call.reversed) return `AI call: lock ${call.lock.call} → re-check ${call.recheck.call} (reversed)`;
  return `AI call: ${call.recheck.call} (re-check ${pctText(call.recheck.confidence)})`;
}

/** Full line for the signal follow note (max 300 chars). */
export function aiCallSummary(call: AiCall): string {
  let text: string;
  if (!call.lock) {
    text = `AI executor unavailable: ${call.error ?? 'no answer'}. No trade was taken.`;
  } else if (!call.recheck) {
    text = `AI call locked ${call.lock.call.toUpperCase()} (${pctText(call.lock.confidence)}), but the re-check got no answer: ${call.error ?? 'no answer'}. No trade was taken.`;
  } else if (call.reversed) {
    text = `AI call: lock ${call.lock.call.toUpperCase()} (${pctText(call.lock.confidence)}) → re-check ${call.recheck.call.toUpperCase()} (${pctText(call.recheck.confidence)}), reversed. ${call.recheck.reason}`;
  } else {
    text = `AI call: ${call.recheck.call.toUpperCase()} (${pctText(call.recheck.confidence)}), confirmed by the re-check. ${call.recheck.reason}`;
  }
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
