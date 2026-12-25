// Normalize a memecoin terminal call (webhook body or feed item) into the desk's post and
// signal fields. Terminal payloads differ by vendor, so common field names and shapes are
// accepted. Structured levels win; missing fields fall back to the signal text parser.
// Nothing is guessed silently: missing pieces become issues and needsReview = true.

import { parseSignal } from './parser';
import type { Direction, EntryType, ParsedSignal } from './types';

export interface NormalizedTerminalCall {
  /** Stable id for dedupe: explicit payload id/tx hash, or a hash of the call content. */
  externalId: string;
  /** Post text stored in the feed and sent to the AI. */
  text: string;
  /** ISO time of the call (now when the payload has no valid time). */
  postedAt: string;
  /** Source link from the payload, if any. */
  url: string | null;
  /** Parsed signal fields (or management/noise when the payload is text only). */
  parsed: ParsedSignal;
  /** True when the payload had structured trade fields, not only text. */
  structured: boolean;
}

export interface NormalizeTerminalOptions {
  /** Terminal display name used in the generated post footer. */
  sourceName: string;
  /** Current time in ms (for tests). */
  now?: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function numOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim().replace(/[$,]/g, '');
    if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (isObj(v)) {
    const nested = pick(v, ['price', 'value', 'target', 'level', 'amount']);
    return nested === undefined ? null : numOf(nested);
  }
  return null;
}

function positive(v: unknown): number | null {
  const n = numOf(v);
  return n !== null && n > 0 ? n : null;
}

function cleanPair(v: unknown): string | null {
  const s = textOf(v).trim();
  if (!s) return null;
  // A contract address is not a ticker.
  if (/^(?:0x[0-9a-fA-F]{6,}|[1-9A-HJ-NP-Za-km-z]{20,})$/.test(s)) return null;
  let p = s
    .replace(/^\$/, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  if (!p) return null;
  for (const q of ['USDT', 'USDC', 'USD']) {
    if (p.length > q.length + 1 && p.endsWith(q)) {
      p = p.slice(0, -q.length);
      break;
    }
  }
  if (!/^[A-Z0-9]{2,15}$/.test(p)) return null;
  return p;
}

function cleanAddress(v: unknown): string | null {
  const s = textOf(v).trim();
  if (!s) return null;
  return s.length <= 120 ? s : null;
}

function directionOf(v: unknown): Direction | null {
  const s = textOf(v).trim().toLowerCase();
  if (!s) return null;
  if (/^(long|buy|bought|bull|bullish|bid|up)$/.test(s) || /\blong\b/.test(s)) return 'long';
  if (/^(short|sell|sold|bear|bearish|ask|down)$/.test(s) || /\bshort\b/.test(s)) return 'short';
  return null;
}

function entryTypeOf(v: unknown): EntryType | null {
  const s = textOf(v).trim().toLowerCase();
  if (!s) return null;
  if (/^(market|mkt|cmp|now|spot)$/.test(s)) return 'market';
  if (/^(limit|limit order)$/.test(s)) return 'limit';
  if (/^(range|zone|entry zone)$/.test(s)) return 'range';
  return null;
}

function priceList(v: unknown): number[] {
  const out: number[] = [];
  const add = (x: unknown) => {
    if (Array.isArray(x)) {
      for (const y of x) add(y);
      return;
    }
    if (typeof x === 'string') {
      for (const part of x.split(/[,\s/|]+/)) {
        const n = positive(part);
        if (n !== null) out.push(n);
      }
      return;
    }
    const n = positive(x);
    if (n !== null) out.push(n);
  };
  add(v);
  return [...new Set(out)];
}

function httpUrl(v: unknown): string | null {
  const s = textOf(v).trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function dateOf(v: unknown, now: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  let ms = NaN;
  if (typeof v === 'number' && Number.isFinite(v)) {
    ms = v < 1e12 ? v * 1000 : v;
  } else if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{10,13}$/.test(s)) {
      const n = Number(s);
      ms = n < 1e12 ? n * 1000 : n;
    } else {
      ms = Date.parse(s);
    }
  }
  if (!Number.isFinite(ms)) return null;
  if (ms > now + 5 * 60_000) ms = now;
  return new Date(ms).toISOString();
}

function hash64(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function flatten(raw: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> = { ...raw };
  for (const key of ['signal', 'data', 'callout', 'event', 'payload', 'result']) {
    const v = raw[key];
    if (isObj(v)) out = { ...out, ...v };
  }
  const tok = out.token;
  if (isObj(tok)) {
    out = {
      ...out,
      ...(out.symbol === undefined && out.pair === undefined && (tok.symbol ?? tok.ticker) !== undefined ? { symbol: tok.symbol ?? tok.ticker } : {}),
      ...(out.address === undefined && out.tokenAddress === undefined && tok.address !== undefined ? { tokenAddress: tok.address } : {}),
      ...(out.chain === undefined && tok.chain !== undefined ? { chain: tok.chain } : {}),
      ...(out.tokenName === undefined && tok.name !== undefined ? { tokenName: tok.name } : {}),
    };
  }
  return out;
}

function explicitIdOf(flat: Record<string, unknown>): string | null {
  const raw = pick(flat, [
    'externalId',
    'external_id',
    'id',
    'callId',
    'call_id',
    'messageId',
    'message_id',
    'txHash',
    'tx_hash',
    'transactionHash',
    'signature',
    'uuid',
    'hash',
  ]);
  if (raw === undefined) return null;
  const s = textOf(raw)
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, '')
    .slice(0, 120);
  return s || null;
}

/**
 * Flatten a webhook/feed body into single call objects. Accepts one object, an array, or
 * common wrappers such as { signals: [...] }, { calls: [...] }, { items: [...] } and
 * { data: { signals: [...] } }.
 */
export function extractTerminalItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isObj(payload)) return [];
  for (const key of ['signals', 'items', 'calls', 'events', 'results', 'data', 'result', 'payload']) {
    const v = payload[key];
    if (Array.isArray(v)) return v;
    if (isObj(v)) {
      const nested = extractTerminalItems(v);
      if (nested.length > 0) return nested;
    }
  }
  return [payload];
}

/** Build a ParsedSignal for structured terminal fields, using the parser as fallback for missing pieces. */
function buildStructuredParsed(
  flat: Record<string, unknown>,
  textParsed: ParsedSignal | null,
): { parsed: ParsedSignal; pair: string | null; direction: Direction | null; tokenAddress: string | null; chain: string | null; tokenName: string | null } {
  const pair = cleanPair(pick(flat, ['pair', 'symbol', 'ticker', 'base', 'asset', 'tokenSymbol', 'token_symbol', 'coin', ...(typeof flat.token === 'string' ? ['token'] : [])])) ?? textParsed?.pair ?? null;
  const direction = directionOf(pick(flat, ['direction', 'side', 'bias', 'action', 'position', 'tradeType', 'signal'])) ?? textParsed?.direction ?? null;

  const rawTps = pick(flat, ['takeProfits', 'take_profits', 'takeProfit', 'take_profit', 'targets', 'target', 'tps', 'tp']);
  let structuredTps = priceList(rawTps);
  if (structuredTps.length === 0) {
    for (let i = 1; i <= 6; i++) {
      const v = flat[`tp${i}`];
      const n = positive(v);
      if (n !== null) structuredTps.push(n);
    }
    structuredTps = [...new Set(structuredTps)];
  }
  const stopLoss = positive(pick(flat, ['stopLoss', 'stop_loss', 'stop', 'sl', 'stopPrice', 'stop_price', 'stop_loss_price'])) ?? textParsed?.stopLoss ?? null;

  const entryRaw = pick(flat, ['entry', 'entryPrice', 'entry_price', 'price', 'buyPrice', 'buy_price', 'entryZone', 'entry_zone']);
  const entryObj = isObj(entryRaw) ? entryRaw : null;
  const lowRaw = pick(flat, ['entryLow', 'entry_low', 'entryMin', 'entry_min', 'minEntry']) ?? (entryObj ? pick(entryObj, ['low', 'min', 'from']) : undefined);
  const highRaw = pick(flat, ['entryHigh', 'entry_high', 'entryMax', 'entry_max', 'maxEntry']) ?? (entryObj ? pick(entryObj, ['high', 'max', 'to']) : undefined);
  let entrySingle = entryObj ? numOf(pick(entryObj, ['price', 'value', 'mid'])) : numOf(entryRaw);
  let entryLow = positive(lowRaw);
  let entryHigh = positive(highRaw);
  let range = false;
  if (entryLow !== null && entryHigh !== null && entryLow !== entryHigh) {
    range = true;
  } else if (entryLow !== null || entryHigh !== null) {
    // One side of a zone, or the same price twice: treat it as a single entry price.
    if (entrySingle === null) entrySingle = entryLow ?? entryHigh;
    entryLow = null;
    entryHigh = null;
  }

  const explicitEntryType = entryTypeOf(pick(flat, ['entryType', 'entry_type', 'orderType', 'order_type', 'entryMode']));
  let entryType: EntryType | null = null;
  let entry: number | null = null;
  let planned: number | null = null;
  let entryMissing = false;

  if (range && entryLow !== null && entryHigh !== null) {
    entryType = 'range';
    planned = direction === 'short' ? entryLow : entryHigh;
  } else if (entrySingle !== null && entrySingle > 0) {
    if (explicitEntryType === 'market' || explicitEntryType === 'range') {
      entryType = 'market';
    } else {
      entryType = 'limit';
      entry = entrySingle;
      planned = entrySingle;
    }
  } else if (explicitEntryType === 'limit' || explicitEntryType === 'range') {
    entryType = explicitEntryType;
    entryMissing = true;
  } else if (textParsed && (textParsed.entryType === 'limit' || textParsed.entryType === 'range') && textParsed.entry !== null) {
    entryType = textParsed.entryType;
    entry = textParsed.entry;
    planned = textParsed.entryType === 'range' ? textParsed.entry : textParsed.entry;
  } else {
    // Terminal calls are "buy now" calls unless they give an entry price. The desk fills market.
    entryType = textParsed?.entryType ?? 'market';
    if (entryType === 'market') {
      entry = null;
    } else {
      entry = textParsed?.entry ?? null;
      planned = entry;
    }
  }

  let tps: number[] = structuredTps.length > 0 ? structuredTps : [...(textParsed?.takeProfits ?? [])];
  let leverage: number | null = null;
  const leverageRaw = pick(flat, ['leverage', 'lev']);
  if (leverageRaw !== undefined) {
    const lv = numOf(leverageRaw);
    if (lv !== null && Number.isInteger(lv) && lv >= 1 && lv <= 125) leverage = lv;
  } else if (textParsed?.leverage !== undefined && textParsed.leverage !== null) {
    leverage = textParsed.leverage;
  }

  const issues: string[] = [];
  if (!pair) issues.push('Pair not found');
  if (!direction) issues.push('Direction not found');
  if (stopLoss === null) issues.push('Stop loss not found');

  if (entryMissing) issues.push('Entry price missed');
  if (entryType === 'limit' && entry === null) issues.push('Entry price missed');

  let validTps = [...tps];
  if (validTps.length === 0) {
    issues.push('No take profit found');
  }
  if (stopLoss !== null && planned !== null) {
    if (stopLoss === planned) issues.push('Stop loss equals entry');
    if (direction === 'long' && stopLoss >= planned) issues.push(`Stop loss ${stopLoss} is not below the long entry ${planned}`);
    if (direction === 'short' && stopLoss <= planned) issues.push(`Stop loss ${stopLoss} is not above the short entry ${planned}`);
  }
  if (planned !== null && direction) {
    const kept: number[] = [];
    const wrong: number[] = [];
    for (const tp of validTps) {
      if (tp === planned) {
        wrong.push(tp);
        continue;
      }
      if (direction === 'long' && tp > planned) kept.push(tp);
      else if (direction === 'short' && tp < planned) kept.push(tp);
      else wrong.push(tp);
    }
    if (wrong.length > 0) issues.push(`Take profit ${wrong.join(', ')} is on the wrong side of the ${direction} entry`);
    validTps = kept;
  } else if (stopLoss !== null && direction) {
    const kept: number[] = [];
    const wrong: number[] = [];
    for (const tp of validTps) {
      if (direction === 'long' && tp > stopLoss) kept.push(tp);
      else if (direction === 'short' && tp < stopLoss) kept.push(tp);
      else wrong.push(tp);
    }
    if (wrong.length > 0) issues.push(`Take profit ${wrong.join(', ')} is on the wrong side of the ${direction} stop`);
    validTps = kept;
  }
  if (validTps.length === 0 && !issues.includes('No take profit found')) issues.push('No valid take profit left after checks');

  const leverageRawBad = leverageRaw !== undefined && leverage === null && numOf(leverageRaw) !== null;
  if (leverageRawBad) {
    const lv = numOf(leverageRaw);
    issues.push(`Leverage ${lv}x is out of range (1-125)`);
  }

  const sortedTps = [...new Set(validTps)].sort((a, b) => (direction === 'short' ? b - a : a - b));

  let confidence = 1;
  if (entryType === 'market') confidence -= 0.02;
  if (leverage === null) confidence -= 0.05;
  if (stopLoss === null) confidence -= 0.2;
  if (sortedTps.length === 0) confidence -= 0.2;
  if (entryType === null) confidence -= 0.15;
  if (!pair) confidence -= 0.2;
  if (!direction) confidence -= 0.2;
  confidence -= issues.length * 0.05;
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));

  const needsReview = issues.length > 0 || confidence < 0.75 || stopLoss === null || sortedTps.length === 0 || !pair || !direction;

  const parsed: ParsedSignal = {
    kind: 'signal',
    pair,
    direction,
    entryType,
    entry: entryType === 'market' ? null : entry,
    entryLow: entryType === 'range' ? entryLow : null,
    entryHigh: entryType === 'range' ? entryHigh : null,
    stopLoss,
    takeProfits: sortedTps,
    leverage,
    confidence,
    needsReview,
    issues,
    isTradeCandidate: true,
    suggestedCapitalPct: null,
    management: null,
  };

  const tokenAddress = cleanAddress(
    pick(flat, ['tokenAddress', 'token_address', 'address', 'mint', 'contract', 'contractAddress', 'contract_address', 'ca']) ?? (isObj(flat.token) ? flat.token.address : undefined),
  );
  const chain = textOf(pick(flat, ['chain', 'network', 'blockchain', 'chainId', 'chain_id'])).trim().slice(0, 30) || null;
  const tokenName = textOf(pick(flat, ['tokenName', 'token_name', 'name', 'coinName'])).trim().slice(0, 60) || null;

  return { parsed, pair, direction, tokenAddress, chain, tokenName };
}

/**
 * Normalize one terminal call. Returns null when the item has no text and no structured
 * trade fields. Never throws.
 */
export function normalizeTerminalCall(raw: unknown, opts: NormalizeTerminalOptions): NormalizedTerminalCall | null {
  if (!isObj(raw)) return null;
  const now = opts.now ?? Date.now();
  const flat = flatten(raw);

  const rawText = textOf(pick(flat, ['text', 'message', 'content', 'calloutText', 'callout_text', 'body', 'note'])).trim();
  const textParsed = rawText ? parseSignal(rawText) : null;

  const hasStructured =
    cleanPair(pick(flat, ['pair', 'symbol', 'ticker', 'base', 'asset', 'tokenSymbol', 'token_symbol', 'coin', ...(typeof flat.token === 'string' ? ['token'] : [])])) !== null ||
    directionOf(pick(flat, ['direction', 'side', 'bias', 'action', 'position', 'tradeType', 'signal'])) !== null ||
    positive(pick(flat, ['stopLoss', 'stop_loss', 'stop', 'sl', 'stopPrice', 'stop_price', 'stop_loss_price'])) !== null ||
    priceList(pick(flat, ['takeProfits', 'take_profits', 'takeProfit', 'take_profit', 'targets', 'target', 'tps', 'tp'])).length > 0 ||
    pick(flat, ['entry', 'entryPrice', 'entry_price', 'price', 'buyPrice', 'buy_price', 'entryLow', 'entry_low', 'entryHigh', 'entry_high']) !== undefined;

  let parsed: ParsedSignal;
  let pair: string | null;
  let direction: Direction | null;
  let tokenAddress: string | null = null;
  let chain: string | null = null;
  let tokenName: string | null = null;

  if (hasStructured) {
    const built = buildStructuredParsed(flat, textParsed);
    parsed = built.parsed;
    pair = built.pair;
    direction = built.direction;
    tokenAddress = built.tokenAddress;
    chain = built.chain;
    tokenName = built.tokenName;
  } else if (textParsed) {
    parsed = textParsed;
    pair = textParsed.pair;
    direction = textParsed.direction;
    tokenAddress = cleanAddress(pick(flat, ['tokenAddress', 'token_address', 'address', 'mint', 'contract', 'contractAddress', 'contract_address', 'ca']));
    chain = textOf(pick(flat, ['chain', 'network', 'blockchain', 'chainId', 'chain_id'])).trim().slice(0, 30) || null;
    tokenName = textOf(pick(flat, ['tokenName', 'token_name', 'name', 'coinName'])).trim().slice(0, 60) || null;
  } else {
    return null;
  }

  const postedAtRaw = pick(flat, ['postedAt', 'posted_at', 'timestamp', 'time', 'createdAt', 'created_at', 'ts', 'publishedAt', 'published_at']);
  const postedAt = dateOf(postedAtRaw, now) ?? new Date(now).toISOString();
  const url = httpUrl(pick(flat, ['url', 'link', 'sourceUrl', 'source_url', 'txUrl', 'tx_url', 'explorerUrl', 'explorer_url']));

  // Build readable post text. Structured-only calls get a canonical text block; text calls keep
  // their text and gain the terminal/token footer when that info is not already present.
  let text = rawText;
  const sourceLine = `Source: ${opts.sourceName}${chain ? ` · ${chain}` : ''}`;
  const tokenBits: string[] = [];
  if (tokenName && tokenName.toUpperCase() !== pair) tokenBits.push(`Token: ${tokenName}`);
  if (tokenAddress) tokenBits.push(`Contract: ${tokenAddress}`);
  if (!text) {
    const lines: string[] = [];
    if (pair || direction) lines.push(`${pair ? `#${pair}` : 'Token'}${direction ? ` ${direction}` : ''}`);
    else if (tokenName || tokenAddress) lines.push(tokenName || 'Token');
    if (tokenName && pair && tokenName.toUpperCase() !== pair) lines.push(`Name: ${tokenName}`);
    if (chain) lines.push(`Chain: ${chain}`);
    if (tokenAddress) lines.push(`Contract: ${tokenAddress}`);
    if (parsed.kind === 'signal') {
      if (parsed.entryType === 'market') lines.push('Entry: market');
      else if (parsed.entryType === 'range') lines.push(`Entry: ${parsed.entryLow} - ${parsed.entryHigh}`);
      else if (parsed.entry !== null) lines.push(`Entry: ${parsed.entry}`);
      if (parsed.stopLoss !== null) lines.push(`SL: ${parsed.stopLoss}`);
      if (parsed.takeProfits.length > 0) lines.push(`TP: ${parsed.takeProfits.join(', ')}`);
      if (parsed.leverage !== null) lines.push(`Leverage: ${parsed.leverage}x`);
    }
    lines.push(sourceLine);
    text = lines.join('\n');
  } else {
    const alreadyHasSource = /Source:\s*/i.test(text);
    const footer: string[] = [];
    if (!alreadyHasSource) footer.push(sourceLine);
    for (const bit of tokenBits) {
      const value = bit.replace(/^[^:]+:\s*/, '');
      if (value && !text.includes(value)) footer.push(bit);
    }
    if (footer.length > 0 && text.length < 3800) text = `${text}\n\n${footer.join('\n')}`;
  }
  text = text.slice(0, 4000);

  const structuredId = explicitIdOf(flat);
  const canonical = hasStructured
    ? [pair ?? '', direction ?? '', parsed.entryType ?? '', parsed.entry ?? '', parsed.entryLow ?? '', parsed.entryHigh ?? '', parsed.stopLoss ?? '', parsed.takeProfits.join(','), tokenAddress ?? '', rawText].join('|')
    : rawText;
  const externalId = structuredId ?? `h:${hash64(canonical)}`;

  return { externalId, text, postedAt, url, parsed, structured: hasStructured };
}
