// Prompt builder and deterministic pre-checks for the AI research review (input for the trade call).
// The AI only gives an opinion (take / skip); it never changes levels, size or stops.

import type { Direction, EntryType } from '../../lib/types';
import { plannedEntry } from '../../lib/parser';

export interface AiPromptInput {
  text: string;
  parsed: {
    kind: string;
    pair: string | null;
    direction: string | null;
    entryType: string | null;
    entry: number | null;
    entryLow: number | null;
    entryHigh: number | null;
    stopLoss: number | null;
    takeProfits: number[];
    leverage: number | null;
  };
  imageCount: number;
  imagesAvailable: number;
  canSeeImages: boolean;
  checks: QuantChecks;
}

/** Deterministic numeric checks so the AI does not have to do (and misdo) the arithmetic. */
export interface QuantChecks {
  entryUsed: number | null;
  entrySource: 'market price' | 'planned entry' | 'none';
  stopLossSide: 'valid' | 'invalid' | 'unknown';
  targetsSide: 'valid' | 'invalid' | 'unknown';
  rewardRisk: number | null;
  notes: string[];
}

export function computeQuantChecks(
  parsed: {
    direction: string | null;
    entryType: string | null;
    entry: number | null;
    entryLow: number | null;
    entryHigh: number | null;
    stopLoss: number | null;
    takeProfits: number[];
  },
  marketPrice: number | null,
): QuantChecks {
  const dir: Direction | null = parsed.direction === 'long' || parsed.direction === 'short' ? parsed.direction : null;
  const entryType: EntryType | null =
    parsed.entryType === 'market' || parsed.entryType === 'limit' || parsed.entryType === 'range' ? parsed.entryType : null;
  const notes: string[] = [];
  let entryUsed: number | null = null;
  let entrySource: QuantChecks['entrySource'] = 'none';
  if (entryType === 'limit' || entryType === 'range') {
    const plan = plannedEntry({ entryType, entry: parsed.entry, entryLow: parsed.entryLow, entryHigh: parsed.entryHigh, direction: dir });
    if (plan !== null && plan > 0) {
      entryUsed = plan;
      entrySource = 'planned entry';
    }
  } else if (marketPrice !== null && marketPrice > 0) {
    entryUsed = marketPrice;
    entrySource = 'market price';
  }
  let stopLossSide: QuantChecks['stopLossSide'] = 'unknown';
  let targetsSide: QuantChecks['targetsSide'] = 'unknown';
  let rewardRisk: number | null = null;
  if (!dir) {
    notes.push('Direction is missing.');
  } else if (entryUsed === null) {
    notes.push('No entry price could be computed (no reference market price for this pair).');
  } else if (parsed.stopLoss !== null) {
    const slOk = dir === 'long' ? parsed.stopLoss < entryUsed : parsed.stopLoss > entryUsed;
    stopLossSide = slOk ? 'valid' : 'invalid';
    if (parsed.takeProfits.length > 0) {
      const tpsOk = parsed.takeProfits.every((tp) => (dir === 'long' ? tp > entryUsed : tp < entryUsed));
      targetsSide = tpsOk ? 'valid' : 'invalid';
      const risk = Math.abs(entryUsed - parsed.stopLoss);
      if (slOk && tpsOk && risk > 0) {
        rewardRisk = Math.round((Math.abs(parsed.takeProfits[0] - entryUsed) / risk) * 100) / 100;
      }
    }
  }
  return { entryUsed, entrySource, stopLossSide, targetsSide, rewardRisk, notes };
}

export function buildAiPrompt(input: AiPromptInput): string {
  let imageNote = '';
  if (input.imageCount > 0) {
    if (!input.canSeeImages) {
      imageNote = `\n\nAttached Telegram images: ${input.imageCount}. You cannot see them; you are a text-only reviewer. Judge from the text only. If the text alone is not enough, answer skip.`;
    } else if (input.imagesAvailable < input.imageCount) {
      imageNote = `\n\nAttached Telegram images: ${input.imageCount}. Only ${input.imagesAvailable} could be loaded and attached to this message.`;
    } else {
      imageNote = `\n\nAttached Telegram images: ${input.imageCount}. They are attached to this message. Check them for chart context and for any contradiction with the text.`;
    }
  }
  const parsed = {
    pair: input.parsed.pair,
    direction: input.parsed.direction,
    entryType: input.parsed.entryType,
    entry: input.parsed.entry,
    entryLow: input.parsed.entryLow,
    entryHigh: input.parsed.entryHigh,
    stopLoss: input.parsed.stopLoss,
    takeProfits: input.parsed.takeProfits,
    leverage: input.parsed.leverage,
  };
  const c = input.checks;
  const entryLine =
    c.entryUsed !== null
      ? `- entryUsed: ${c.entryUsed} (${c.entrySource === 'market price' ? 'current market price, used for the market/CMP entry' : 'planned entry from the parser'})`
      : '- entryUsed: null (no entry price could be computed; missing reference price)';
  const slLine = `- stopLossSide: ${c.stopLossSide} (stop loss: ${input.parsed.stopLoss ?? 'missing'}; valid means below the entry for a long, above the entry for a short)`;
  const tpLine = `- targetsSide: ${c.targetsSide} (take profits: ${input.parsed.takeProfits.length > 0 ? input.parsed.takeProfits.join(', ') : 'missing'}; valid means every target is above the entry for a long, below the entry for a short)`;
  const rrLine = `- rewardRisk: ${c.rewardRisk !== null ? c.rewardRisk : 'null'} (distance from entry to first take profit divided by distance from entry to stop loss; null means not computable)`;
  return [
    'You are the research reviewer of an automated crypto signal desk. Study this Telegram signal and give your verdict: is it a good trade at the planned levels? Your verdict is research input for the trader AI, which makes the separate execute or skip call. You cannot change the order size or the levels; you only answer take or skip.',
    '',
    'How to read the parser output:',
    '- entryType "market" means the entry is the first market price at execution (CMP). A market entry is complete without a numeric entry price; this is the normal format of this channel.',
    '- entryType "limit" or "range" means the entry is the listed entry price or the entry_low-entry_high range.',
    '- takeProfits is the list of target prices. leverage is the value written in the post; it may be null and the bot ignores it (the bot buys with cash only, never with leverage).',
    '',
    'Pre-checks computed by code from the parser output and the live market price. Treat them as facts and do not redo the arithmetic yourself:',
    entryLine,
    slLine,
    tpLine,
    rrLine,
    ...(c.notes.length > 0 ? [`- notes: ${c.notes.join(' ')}`] : []),
    '',
    'Answer "take" only when ALL of these are true:',
    '- The post is a clear trade signal, not chatter, a results screenshot, an advertisement or a management note.',
    '- Pair and direction are clear, entryType is market, limit or range, stop loss is present and at least one take profit is present.',
    '- stopLossSide is "valid" or "unknown", and targetsSide is "valid" or "unknown". A side marked "invalid" means the stop or a target is on the wrong side of the entry.',
    '- rewardRisk is at least 1.0 or null. A rewardRisk below 1.0 is poor reward for the risk.',
    '- Nothing contradicts, nothing important is missing, and nothing looks like a scam or a guaranteed-profit pitch.',
    '',
    'Otherwise answer "skip". Be strict about contradictions and scams, but do not skip a clean signal just because its entry is written as cmp/market or because an entry is not a number. If you are still unsure, answer "skip".',
    '',
    'Return ONLY one JSON object (no markdown, no prose) with these keys:',
    '{"verdict":"take" or "skip","confidence":integer 0-100,"summary":"one short sentence, max 200 chars","reasons":["short reason"],"image_read":"what the attached image shows, max 160 chars, or empty string"}',
    '',
    'Signal post text:',
    '"""',
    input.text.trim().slice(0, 2000) || '(no text)',
    '"""',
    '',
    'Parser output (does not include image content):',
    JSON.stringify(parsed) + imageNote,
  ].join('\n');
}
