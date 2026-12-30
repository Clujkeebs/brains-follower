// AI trade call prompt + reply parser.
// The AI executes the call: pass 1 locks a call (execute or skip); pass 2 re-checks that call
// with fresh market facts. The worker applies the final call and keeps the desk rules (long or
// short, the maximum Kraken spot-margin leverage up to the desk limit, market entry, fixed
// direction, stop and take profits).

export type TradeCall = 'execute' | 'skip';

export interface ExecMarket {
  price: number;
  change1hPct: number | null;
  change24hPct: number | null;
  high24h: number | null;
  low24h: number | null;
  rangePosPct: number | null;
  candles: number;
}

export interface ExecReview {
  verdict: string;
  confidence: number;
  summary: string;
  reasons: string[];
  imageRead: string | null;
}

/** Everything the AI sees when it makes the trade call. */
export interface ExecBrief {
  postText: string;
  pair: string;
  symbol: string;
  /** Market data and live order venue: 'kraken' (spot/spot margin) or 'bybit' (USDT perpetuals). Default kraken. */
  venue?: 'kraken' | 'bybit';
  mode: 'paper' | 'live';
  /** Trade direction from the signal. */
  direction?: 'long' | 'short';
  /** Leverage the desk will use (the most the venue allows for the pair, up to the desk limit). */
  leverage?: number;
  signalEntryType: string | null;
  signalEntry: number | null;
  /** Fixed stop loss of the order. */
  stopLoss: number;
  /** Fixed take profits of the order, nearest first (targets on the wrong side of the market entry are already dropped). */
  takeProfits: number[];
  droppedTakeProfits: number;
  /** Distance from the market entry price to the stop loss, in percent. */
  stopPct: number;
  /** Distance from the market entry price to the first take profit, in percent. */
  firstTargetPct: number;
  /** Reward:risk to the first take profit (firstTargetPct / stopPct). */
  rewardRisk: number | null;
  positionSizePct: number;
  feePct: number;
  freeCash: number;
  orderNotional: number;
  orderQty: number;
  openPositions: Array<{ pair: string; pnlPct: number | null }>;
  /** Earlier research review by the AI (not the call). Null when no review ran. */
  review: ExecReview | null;
  market: ExecMarket | null;
  /** How the desk's recent trades turned out, so the AI can weigh its own track record. Null when no closed trades. */
  trackRecord?: ExecTrackRecord | null;
  /** Free-text owner rules from Settings → Desk rules (max 1000 chars). Null when none are set. */
  ownerRules?: string | null;
}

/** Recent closed-trade results the AI sees before making a call. */
export interface ExecTrackRecord {
  calls: number;
  wins: number;
  losses: number;
  /** Share of wins in percent (0-100). */
  winRatePct: number;
  /** Total result in USD after fees. */
  totalUsd: number;
  /** Average R multiple of the closed trades (result ÷ initial risk). */
  avgR: number | null;
  /** The most recent closed trades, newest first. */
  recent: Array<{ pair: string; channel: string | null; resultUsd: number; r: number | null }>;
  /** Win rate per channel, largest absolute result first, so the AI can judge the source. */
  byChannel: Array<{ channel: string; calls: number; winRatePct: number; totalUsd: number }>;
}

export interface TradeCallDecision {
  call: TradeCall;
  /** 0..1 */
  confidence: number;
  reason: string;
  raw: string;
}

function fmt(n: number | null | undefined, dp = 2): string {
  return n === null || n === undefined || !Number.isFinite(n) ? 'unknown' : String(Math.round(n * 10 ** dp) / 10 ** dp);
}

function signed(n: number | null, suffix = '%'): string {
  if (n === null || !Number.isFinite(n)) return 'unknown';
  return `${n > 0 ? '+' : ''}${fmt(n)}${suffix}`;
}

function factsLines(b: ExecBrief): string[] {
  const dir = b.direction ?? 'long';
  const lev = Math.max(1, Math.floor(Number(b.leverage ?? 1) || 1));
  const margin = b.orderNotional / lev;
  const perp = b.venue === 'bybit';
  const paper = b.mode === 'paper';
  const V = perp ? 'Bybit' : 'Kraken';
  // Paper trades are simulated: no order goes to an exchange, and the facts say so.
  const venueRule = paper
    ? `paper mode: ${fmt(margin)} paper cash tied, fill at the ${V} market price (paper slippage, if set, applies), nothing is sent to an exchange`
    : perp
      ? `Bybit perpetual: ${fmt(margin)} margin tied, max leverage for this pair, sent to Bybit`
      : `Kraken spot margin: ${fmt(margin)} margin tied, max leverage for this pair, sent to Kraken`;
  const lines = [
    `Pair: ${b.pair} (${b.symbol}) · Direction: ${dir === 'short' ? 'SHORT (sell to open, profit when price falls)' : 'LONG (buy, profit when price rises)'} · Mode: ${b.mode === 'live' ? `LIVE (real ${V} order)` : 'PAPER (simulated with paper cash)'}`,
    `Signal entry type: ${b.signalEntryType ?? 'unknown'}${b.signalEntry !== null ? ` (signal limit price ${b.signalEntry})` : ''} → filled at MARKET at the current price ${b.market ? fmt(b.market.price, 8) : 'unknown'}`,
    `Stop loss (fixed): ${b.stopLoss} · Stop distance from entry: ${fmt(b.stopPct)}%${dir === 'short' ? ' above entry' : ' below entry'}`,
    `Take profits (fixed, nearest first): ${b.takeProfits.length > 0 ? b.takeProfits.join(', ') : 'none'}${b.droppedTakeProfits > 0 ? ` (${b.droppedTakeProfits} target(s) on the wrong side of the market price were dropped)` : ''}`,
    `First target distance from entry: ${fmt(b.firstTargetPct)}% · Reward:risk to first target: ${b.rewardRisk !== null ? fmt(b.rewardRisk) : 'n/a'}`,
    `Order: market ${dir === 'short' ? 'sell to open a short' : 'buy to open a long'} with ${fmt(b.orderNotional)} ${b.mode === 'live' ? 'quote notional' : 'USD notional'} (${b.positionSizePct}% of ${fmt(b.freeCash)} free cash, fee ${b.feePct}% per side) at ${lev}x leverage (${venueRule})`,
  ];
  if (b.openPositions.length === 0) {
    lines.push('Open positions now: none');
  } else {
    lines.push(
      `Open positions now: ${b.openPositions
        .slice(0, 6)
        .map((p) => `${p.pair}${p.pnlPct !== null ? ` (${signed(p.pnlPct)})` : ''}`)
        .join(', ')}`,
    );
  }
  if (b.trackRecord && b.trackRecord.calls > 0) {
    const t = b.trackRecord;
    const chanText = t.byChannel.length > 0 ? ` Per channel: ${t.byChannel.slice(0, 4).map((c) => `@${c.channel} ${Math.round(c.winRatePct)}% of ${c.calls} (${signed(c.totalUsd, ' USD')})`).join(', ')}.` : '';
    lines.push(
      `Your track record on this desk (${t.calls} closed trades, results after fees): ${t.wins} wins, ${t.losses} losses (${Math.round(t.winRatePct)}% win rate), total ${signed(t.totalUsd, ' USD')}${t.avgR !== null ? `, average ${fmt(t.avgR)}R` : ''}. Recent: ${t.recent.slice(0, 5).map((r) => `${r.pair}${r.r !== null ? ` ${fmt(r.r)}R` : ''} (${signed(r.resultUsd, ' USD')})`).join(', ')}.${chanText} Weigh this honestly: keep taking good setups, and be more careful with the kinds of trades that have been losing.`,
    );
  }
  if (b.market) {
    const m = b.market;
    lines.push(
      `${V} market facts at price ${fmt(m.price, 8)}: 1h change ${signed(m.change1hPct)} · 24h change ${signed(m.change24hPct)} · 24h high ${m.high24h !== null ? fmt(m.high24h, 8) : 'unknown'} · 24h low ${m.low24h !== null ? fmt(m.low24h, 8) : 'unknown'} · price sits at ${m.rangePosPct !== null ? `${fmt(m.rangePosPct, 1)}%` : 'an unknown position'} of the 24h range (${m.candles} hourly candles read)`,
    );
  } else {
    lines.push(`${V} market facts: unavailable`);
  }
  if (b.review) {
    const r = b.review;
    lines.push(
      `Earlier research review (a separate opinion, not the call): ${r.verdict.toUpperCase()} ${Math.round(r.confidence * 100)}%${r.summary ? ` — ${r.summary}` : ''}${r.reasons.length > 0 ? ` (reasons: ${r.reasons.slice(0, 3).join('; ')})` : ''}${r.imageRead ? ` (image: ${r.imageRead})` : ''}`,
    );
  } else {
    lines.push('Earlier research review: none');
  }
  return lines;
}

function hardRules(b: ExecBrief): string[] {
  const perp = b.venue === 'bybit';
  const V = perp ? 'Bybit' : 'Kraken';
  return [
    'Hard rules (the desk enforces them; never suggest anything else):',
    perp
      ? '- LONG and SHORT trades are both supported. The direction is fixed by the signal. The desk uses the most leverage Bybit allows for this pair (USDT perpetual, 1x to 20x), up to the desk limit, and the stop is placed so it is hit before liquidation. Never suggest another leverage or direction.'
      : '- LONG and SHORT trades are both supported. The direction is fixed by the signal. The desk uses the most leverage Kraken allows for this pair (spot margin), up to the desk limit, and the stop is placed so it is hit before liquidation. Never suggest another leverage or direction.',
    `- Every entry of a followed signal is a market order at the current ${V} price. A limit or range entry in the post is filled at market now.`,
    '- The stop loss and the take profits below are fixed. Never suggest changing them. Do not ask to wait: the call is execute now or skip.',
  ];
}

const JSON_SHAPE = 'Return ONLY one JSON object (no markdown, no prose, no code fences):';

function postBlock(b: ExecBrief): string[] {
  const postText = b.postText.replace(/\s+/g, ' ').trim().slice(0, 1500) || '(no post text stored)';
  return ['Signal post text:', '"""', postText, '"""'];
}

function ownerRulesLines(b: ExecBrief): string[] {
  const text = (b.ownerRules ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!text) return [];
  return ['Owner rules (set by the desk owner; mandatory — if the trade breaks any owner rule, skip it):', text, ''];
}

/** Pass 1 prompt: lock in execute or skip. */
export function buildExecPrompt(b: ExecBrief): string {
  const intro =
    b.venue === 'bybit'
      ? 'You are the trader of an automated crypto signal desk on a Bybit USDT perpetual account (long or short, 1x to 20x leverage, funding paid or received). You make the call and the desk executes it. Your one decision: execute this trade now at market, or skip it. Higher leverage raises risk: judge the setup as it is, never assume the trade will win.'
      : b.mode === 'paper'
        ? 'You are the trader of an automated crypto signal desk in paper mode: trades are simulated at Kraken prices and no order is sent to an exchange. You make the call and the desk opens or skips the simulated trade. Your one decision: execute this trade now at market, or skip it. Higher leverage raises risk: judge the setup as it is, never assume the trade will win.'
        : 'You are the trader of an automated crypto signal desk on a Kraken spot account (cash or spot margin). You make the call and the desk executes it. Your one decision: execute this trade now at market, or skip it. Higher leverage raises risk: judge the setup as it is, never assume the trade will win.';
  return [
    intro,
    '',
    ...hardRules(b),
    '',
    ...ownerRulesLines(b),
    'Think like a disciplined trader before you lock the call:',
    '- Does the setup make sense at the current market price, not only on paper?',
    '- Read momentum (1h and 24h change), where the price sits in its 24h range, the stop distance and the reward:risk.',
    '- Look for late entries (price already near the targets), a stop that is too tight or too far, contradictions between the post and the plan, and scam or guaranteed-profit language.',
    '- Skip when the trade is weak, unclear, or the market facts go against the plan. Execute only when the setup still makes sense at this price.',
    '',
    'Facts computed by code (treat them as true; do not redo the arithmetic):',
    ...factsLines(b),
    '',
    ...postBlock(b),
    '',
    JSON_SHAPE,
    '{"call":"execute" or "skip","confidence":integer 0-100,"reason":"one or two short sentences: why execute or why skip"}',
  ].join('\n');
}

/** Pass 2 prompt: re-check the locked call with fresh facts. */
export function buildRecheckPrompt(b: ExecBrief, locked: TradeCallDecision): string {
  return [
    'RE-CHECK PASS. You are re-checking your own trade call before the desk executes it.',
    `You already locked this call: ${locked.call.toUpperCase()} (confidence ${Math.round(locked.confidence * 100)}%).`,
    `Your reason was: ${locked.reason.replace(/[.\s]+$/, '')}.`,
    '',
    'Now re-check that call critically. Try to prove yourself wrong: look for a mistake, a contradiction, a changed price, a worse reward:risk or a reason to be more careful. Keep the locked call only if it still holds; otherwise change it. EXECUTE = open the trade now at market; SKIP = no trade.',
    '',
    ...hardRules(b),
    '',
    ...ownerRulesLines(b),
    'Fresh facts from code (treat them as true):',
    ...factsLines(b),
    '',
    ...postBlock(b),
    '',
    JSON_SHAPE,
    '{"call":"execute" or "skip","confidence":integer 0-100,"reason":"short: why the locked call stands, or what changed your mind"}',
  ].join('\n');
}

const EXECUTE_WORDS = new Set(['execute', 'enter', 'buy', 'take', 'long', 'go']);
const SKIP_WORDS = new Set(['skip', 'cancel', 'wait', 'pass', 'no', 'hold', 'no_trade', 'none', 'stop']);

/** Parse an execute/skip call. Anything that is not valid JSON with an execute or skip call returns null. */
export function parseTradeCall(raw: string): TradeCallDecision | null {
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(s.slice(start, end + 1));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    obj = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const rawCall = obj.call ?? obj.action ?? obj.verdict;
  const word = String(rawCall ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  let call: TradeCall | null = null;
  if (EXECUTE_WORDS.has(word)) call = 'execute';
  else if (SKIP_WORDS.has(word)) call = 'skip';
  if (!call) return null;
  let conf = Number(obj.confidence);
  if (!Number.isFinite(conf)) conf = 0;
  if (conf > 1) conf = conf / 100;
  conf = Math.max(0, Math.min(1, conf));
  const reason = String(obj.reason ?? '').trim().slice(0, 240) || (call === 'execute' ? 'Execute at market.' : 'No trade.');
  return { call, confidence: Math.round(conf * 100) / 100, reason, raw };
}
