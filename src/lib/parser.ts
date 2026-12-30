import type { Direction, EntryType, ParsedSignal } from './types';

/**
 * Parser for human-written Telegram futures signals (e.g. @brainssignals).
 *
 * Design rules:
 *  - Never guess silently. Every missing or contradictory field becomes an issue.
 *  - Any issue makes the signal "needsReview" and the follower will not auto-trade it.
 *  - The token scanner understands one-liners and multi-line posts.
 */

const NUM_RE = /^\d[\d,]*(?:\.\d+)?[kK]?$/;

export function parseNumberToken(token: string): number | null {
  if (!NUM_RE.test(token)) return null;
  const suffix = /[kK]$/.test(token);
  const cleaned = token.replace(/[kK]$/, '').replace(/,/g, '');
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return suffix ? n * 1000 : n;
}

export function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[*`]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

interface Token {
  value: string;
  upper: string;
  start: number;
  end: number;
  kind: 'word' | 'number' | 'symbol';
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const re = /[A-Za-z]+|\d[\d,]*(?:\.\d+)?[kK]?|[^\sA-Za-z\d]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const value = m[0];
    const kind: Token['kind'] = /^[A-Za-z]/.test(value)
      ? 'word'
      : /^\d/.test(value)
        ? 'number'
        : 'symbol';
    tokens.push({ value, upper: value.toUpperCase(), start: m.index, end: m.index + value.length, kind });
  }
  return tokens;
}

const SL_WORDS = new Set(['SL', 'STOP', 'STOPLOSS', 'STOPLOSSES']);
const TP_WORDS = new Set(['TP', 'TPS', 'TARGET', 'TARGETS', 'TAKEPROFIT', 'TAKEPROFITS', 'PROFIT']);
const ENTRY_WORDS = new Set(['ENTRY', 'ENTRIES', 'ENTER', 'ZONE', 'ENTRANCE']);
const MARKET_WORDS = new Set(['CMP', 'MARKET', 'MKT', 'NOW', 'CURRENT', 'SPOT']);
const LEV_WORDS = new Set(['LEVERAGE', 'LEV', 'LEVER']);
const RESET_WORDS = new Set(['USE', 'USING', 'CAPITAL', 'MARGIN', 'RISK', 'APPLY', 'WITH']);
const IGNORE_WORDS = new Set(['THE', 'A', 'AN', 'OF', 'TO', 'FOR', 'MY', 'THIS', 'IT', 'IN', 'FROM']);

type LabelState = 'sl' | 'tp' | 'entry' | 'lev' | null;

export function parseSignal(raw: string): ParsedSignal {
  const text = normalizeText(raw);
  // Remove list markers like "1)" or "(2)" so they are not read as prices.
  const scanText = text
    .replace(/\(\s*\d{1,2}\s*\)/g, ' ')
    .replace(/\b\d{1,2}\)/g, ' ')
    .replace(/\b(TP|TARGET|TAKE\s*PROFIT)\s*[1-9](?=\s|:|\))/gi, '$1 ');
  const tokens = tokenize(scanText);

  const issues: string[] = [];
  let pair: string | null = null;
  let direction: Direction | null = null;
  let stopLoss: number | null = null;
  const takeProfits: number[] = [];
  let leverage: number | null = null;
  let entryType: EntryType | null = null;
  let entry: number | null = null;
  let entryLow: number | null = null;
  let entryHigh: number | null = null;
  let entryMarket = false;
  let suggestedCapitalPct: number | null = null;
  let seenSlCount = 0;
  let bothDirections = false;

  // --- Pair: hashtags first, then BTCUSDT / BTC/USDT style, then $BTC.
  const hashtags = [...text.matchAll(/#\s?([A-Za-z][A-Za-z0-9]{0,14})\b/g)];
  for (const h of hashtags) {
    let p = h[1].toUpperCase();
    if (['USDT', 'USDC', 'USD', 'BUSD', 'PERP', 'SIGNAL', 'SIGNALS', 'CRYPTO', 'FUTURES', 'LONG', 'SHORT'].includes(p)) {
      continue;
    }
    p = p.replace(/(USDT|USDC|BUSD|PERP|USD)$/, (m) => (p.length > m.length + 1 ? '' : m));
    pair = p;
    break;
  }
  if (!pair) {
    const m = text.match(/\b([A-Za-z]{2,12})\s*[/\-]?\s*(USDT|USDC|USD|PERP)\b/);
    if (m && !['THE', 'AND', 'USE', 'WITH', 'FROM', 'LONG', 'SHORT'].includes(m[1].toUpperCase())) {
      pair = m[1].toUpperCase();
    }
  }
  if (!pair) {
    // Plain leading ticker, e.g. "btc long cmp. sl: 43687 tp: 48379".
    const m = text.match(/^([A-Za-z]{2,12})\b/);
    const w = m ? m[1].toUpperCase() : '';
    const reserved = new Set([
      'LONG', 'SHORT', 'ENTRY', 'ENTER', 'ZONE', 'CMP', 'SL', 'TP', 'STOP', 'LOSS', 'TARGET', 'TARGETS',
      'LEVERAGE', 'LEV', 'TAKE', 'PROFIT', 'PROFITS', 'MARKET', 'BUY', 'SELL', 'CLOSE', 'MOVE', 'BREAK',
      'EVEN', 'USE', 'WITH', 'THE', 'AND', 'NOW', 'GM', 'GN', 'MORNING', 'EVENING', 'MASSIVE', 'KINDLY',
    ]);
    if (m && !reserved.has(w)) pair = w;
  }
  if (!pair) {
    const m = text.match(/\$([A-Za-z]{2,12})\b/);
    if (m) pair = m[1].toUpperCase();
  }

  // --- Token scan for direction, SL, TP, entry, leverage.
  let state: LabelState = null;
  let rangePending = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const prev = tokens[i - 1];
    const adjacentToPrev = prev && prev.end === t.start;
    const adjacentToNext = next && next.start === t.end;

    if (t.kind === 'number') {
      const followedByPct = next && next.value === '%' && adjacentToNext;
      const followedByX = next && /^[xX]$/.test(next.value) && adjacentToNext;
      const num = parseNumberToken(t.value);
      if (num === null) continue;

      if (followedByPct) {
        const before = prev ? prev.upper : '';
        const after = tokens[i + 2] ? tokens[i + 2].upper : '';
        const hints = ['CAPITAL', 'EQUITY', 'ACCOUNT', 'BALANCE', 'PORTFOLIO', 'MARGIN'];
        if (hints.includes(before) || hints.includes(after)) {
          suggestedCapitalPct = num;
        }
        continue;
      }
      if (followedByX) {
        if (leverage === null) leverage = num;
        state = null;
        continue;
      }

      if (state === 'sl') {
        if (stopLoss === null) {
          stopLoss = num;
          seenSlCount++;
        } else {
          seenSlCount++;
        }
        state = null;
      } else if (state === 'tp') {
        takeProfits.push(num);
      } else if (state === 'entry') {
        if (entry === null) {
          entry = num;
          state = 'entry';
          rangePending = true;
        } else if (rangePending && prev && (prev.value === '-' || prev.value === '/' || prev.upper === 'TO')) {
          entryLow = Math.min(entry, num);
          entryHigh = Math.max(entry, num);
          rangePending = false;
        } else if (rangePending) {
          entryLow = Math.min(entry, num);
          entryHigh = Math.max(entry, num);
          rangePending = false;
        } else {
          state = null;
        }
      } else if (state === 'lev') {
        leverage = num;
        state = null;
      }
      continue;
    }

    if (t.kind === 'symbol') {
      if (t.value === '\n') {
        // Keep state across line breaks (TP lists are often one per line).
      }
      continue;
    }

    const w = t.upper;
    if (w === 'LONG' || w === 'SHORT') {
      const d = w.toLowerCase() as Direction;
      if (direction && direction !== d) bothDirections = true;
      if (!direction) direction = d;
      else if (direction !== d) bothDirections = true;
      state = null;
      continue;
    }
    if (SL_WORDS.has(w) || (w === 'LOSS' && prev && (prev.upper === 'STOP' || prev.upper === 'STOPLOSS'))) {
      if (w === 'STOP' && next && (next.upper === 'LOSS' || next.upper === 'LOSSES')) {
        i++; // consume "LOSS"
      }
      state = 'sl';
      continue;
    }
    if (TP_WORDS.has(w) || (w === 'PROFIT' && prev && prev.upper === 'TAKE') || (w === 'PROFITS' && prev && prev.upper === 'TAKE')) {
      state = 'tp';
      // "TP1 65000": an index attached to the label is not a price.
      if (next && next.kind === 'number' && next.start === t.end && /^[1-9]$/.test(next.value)) {
        i++;
      }
      continue;
    }
    if (ENTRY_WORDS.has(w)) {
      state = 'entry';
      rangePending = false;
      continue;
    }
    if (MARKET_WORDS.has(w)) {
      // "CMP" / "market" marks a market entry.
      if (state === 'tp') continue; // "TP at market" is an exit style, not an entry.
      entryMarket = true;
      entryType = 'market';
      state = null;
      continue;
    }
    if (LEV_WORDS.has(w)) {
      state = 'lev';
      continue;
    }
    if (w === 'X' && prev && prev.kind === 'number' && prev.end === t.start) {
      continue;
    }
    if (RESET_WORDS.has(w)) {
      // Words like "use 5% capital" end a TP or SL list. Entry waits for its number.
      if (state === 'tp' || state === 'sl') state = null;
      continue;
    }
    if (IGNORE_WORDS.has(w)) continue;
    if (w === 'BREAKEVEN' || w === 'BE') {
      // "SL to breakeven" is management, never a number.
      state = null;
    }
  }

  // --- Direction from emoji only: many channels post "#BTC \ud83d\udfe2" with no long/short word.
  // Conservative: only when no word gave a direction, and only when exactly one side appears.
  if (direction === null && !bothDirections) {
    const LONG_EMOJI = /[\u{1F7E2}\u{1F7E9}\u{1F4C8}\u{1F4B9}]/u;
    const SHORT_EMOJI = /[\u{1F534}\u{1F7E5}\u{1F4C9}\u{1F53B}]/u;
    const hasLong = LONG_EMOJI.test(text);
    const hasShort = SHORT_EMOJI.test(text);
    if (hasLong !== hasShort) direction = hasLong ? 'long' : 'short';
  }

  // --- Entry type resolution.
  if (entryMarket) {
    entryType = 'market';
    entry = null;
    entryLow = null;
    entryHigh = null;
  } else if (entryLow !== null && entryHigh !== null) {
    entryType = 'range';
    // Planned fill: long buys at the upper edge of the zone, short sells at the lower edge.
    entry = direction === 'short' ? entryLow : entryHigh;
  } else if (entry !== null) {
    entryType = 'limit';
  }

  // --- Classification.
  const hasLevels = stopLoss !== null || takeProfits.length > 0;
  const hasDirection = direction !== null;
  const hasPair = pair !== null;
  const isTradeCandidate = (hasLevels && (hasPair || hasDirection)) || (hasPair && hasDirection);

  const management = detectManagement(text);

  if (!isTradeCandidate) {
    const kind = management ? 'management' : 'noise';
    return {
      kind,
      pair,
      direction,
      entryType: null,
      entry: null,
      entryLow: null,
      entryHigh: null,
      stopLoss: null,
      takeProfits: [],
      leverage: null,
      confidence: kind === 'management' ? 0.9 : 0,
      needsReview: false,
      issues: [],
      isTradeCandidate: false,
      suggestedCapitalPct,
      management,
    };
  }

  // --- Validation and sorting.
  if (bothDirections) issues.push('Post mentions both LONG and SHORT; first one was used');
  if (!hasPair) issues.push('Pair not found');
  if (!hasDirection) issues.push('Direction not found');
  if (stopLoss === null) issues.push('Stop loss not found');

  const plannedEntry = entryType === 'market' || entryType === null ? null : entry;

  let validTps = [...takeProfits];
  if (validTps.length === 0) {
    issues.push('No take profit found');
  }
  if (!entryMarket && entry === null) {
    issues.push('No entry price and no CMP/market keyword');
    entryType = null;
  }
  if (stopLoss !== null && plannedEntry !== null && stopLoss === plannedEntry) {
    issues.push('Stop loss equals entry');
  }
  if (stopLoss !== null && plannedEntry !== null && direction) {
    if (direction === 'long' && stopLoss >= plannedEntry) {
      issues.push(`Stop loss ${stopLoss} is not below the long entry ${plannedEntry}`);
    }
    if (direction === 'short' && stopLoss <= plannedEntry) {
      issues.push(`Stop loss ${stopLoss} is not above the short entry ${plannedEntry}`);
    }
  }
  if (plannedEntry !== null && direction) {
    const kept: number[] = [];
    const wrong: number[] = [];
    for (const tp of validTps) {
      if (tp === plannedEntry) {
        wrong.push(tp);
        continue;
      }
      if (direction === 'long' && tp > plannedEntry) kept.push(tp);
      else if (direction === 'short' && tp < plannedEntry) kept.push(tp);
      else wrong.push(tp);
    }
    if (wrong.length > 0) {
      issues.push(`Take profit ${wrong.join(', ')} is on the wrong side of the ${direction} entry`);
    }
    validTps = kept;
  } else if (stopLoss !== null && direction) {
    const kept: number[] = [];
    const wrong: number[] = [];
    for (const tp of validTps) {
      if (direction === 'long' && tp > stopLoss) kept.push(tp);
      else if (direction === 'short' && tp < stopLoss) kept.push(tp);
      else wrong.push(tp);
    }
    if (wrong.length > 0) {
      issues.push(`Take profit ${wrong.join(', ')} is on the wrong side of the ${direction} stop`);
    }
    validTps = kept;
  }
  if (validTps.length === 0) {
    issues.push('No valid take profit left after checks');
  }

  // Order targets from nearest to farthest.
  const sortedTps = [...new Set(validTps)].sort((a, b) =>
    direction === 'short' ? b - a : a - b,
  );

  if (leverage !== null && (leverage < 1 || leverage > 125 || !Number.isInteger(leverage))) {
    if (leverage > 125 || leverage < 1) {
      issues.push(`Leverage ${leverage}x is out of range (1-125)`);
    }
    leverage = null;
  }
  if (seenSlCount > 1) issues.push('More than one stop loss found; the first one was used');

  // --- Confidence. Missing critical fields cost more than small issues.
  let confidence = 1;
  if (entryType === 'market') confidence -= 0.02;
  if (leverage === null) confidence -= 0.05;
  if (direction !== null && !/\b(long|short|buy|sell)\b/i.test(normalizeText(raw))) confidence -= 0.03;
  if (stopLoss === null) confidence -= 0.2;
  if (validTps.length === 0) confidence -= 0.2;
  if (entryType === null) confidence -= 0.15;
  if (!hasPair) confidence -= 0.2;
  if (!hasDirection) confidence -= 0.2;
  confidence -= issues.length * 0.05;
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));

  const needsReview = issues.length > 0 || confidence < 0.75 || stopLoss === null || validTps.length === 0 || !hasPair || !hasDirection;

  return {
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
    suggestedCapitalPct,
    management: null,
  };
}

export function detectManagement(text: string): ParsedSignal['management'] {
  const t = normalizeText(text);
  const pctMatch = t.match(/(\d{1,3})\s*%/);
  const percent = pctMatch ? Number(pctMatch[1]) : null;
  const hasClose = /\b(close|closed|closing|closes|exit|exited|book|booked|secure|secured|cash\s*out)\b/i.test(t);
  const hasPartial = /\b(partial|partials|partially)\b/i.test(t);
  const hasBreakEven = /\b(break\s*-?\s*even|breakeven|risk\s*free)\b/i.test(t);
  const hasMoveStop = /\b(move|moved|moving|trail|trailing|shift)\b[^.\n]{0,20}\b(sl|stop|stops|stop\s*loss|breakeven|break\s*even)\b/i.test(t) ||
    /\bsl\s+to\s+(entry|be|breakeven|break\s*even)\b/i.test(t);
  const hasUpdate = /\b(moving|running|in\s+profit|profits?|pumping|flying|mooning|fired|hit|hits|target\s+hit|tp\s+hit|sl\s+hit|smashing|printing)\b/i.test(t);
  const hasSignalWords = /\b(sl|stop\s*loss|tp|take\s*profit|entry|cmp)\b/i.test(t);

  if (hasBreakEven) return { intent: 'break_even', percent, raw: t };
  if (hasMoveStop) return { intent: 'move_stop', percent, raw: t };
  if (!hasSignalWords) {
    if (hasClose && (percent !== null || /\b(fully|all|everything|100%)\b/i.test(t))) {
      return { intent: percent !== null && percent < 100 ? 'partial_close' : 'close_all', percent, raw: t };
    }
    if (hasClose || hasPartial) return { intent: 'partial_close', percent, raw: t };
  }
  if (hasUpdate) return { intent: 'update', percent, raw: t };
  if (hasClose) return { intent: 'close_all', percent, raw: t };
  return null;
}

/** True when the post contains at least one key phrase used by trade signals. */
export function isSignalCandidate(text: string): boolean {
  return parseSignal(text).isTradeCandidate;
}

/** Planned entry price used for sizing and validation. */
export function plannedEntry(sig: Pick<ParsedSignal, 'entryType' | 'entry' | 'entryLow' | 'entryHigh' | 'direction'>): number | null {
  if (sig.entryType === 'range') {
    if (sig.entryLow === null || sig.entryHigh === null) return null;
    return sig.direction === 'short' ? sig.entryLow : sig.entryHigh;
  }
  if (sig.entryType === 'limit') return sig.entry;
  return null;
}
