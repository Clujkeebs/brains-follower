// AI fill rescue prompt + reply parser.
// Separate from the research review and the entry trade call (ai/exec.ts).
// The AI picks one action from the list the caller allows, first as a locked action and then
// again in a re-check pass (core/rescue.ts); the worker applies the final action and keeps every
// desk rule (the signal's direction, the maximum Kraken leverage for the pair, fixed stop/targets).

export type FillTrigger = 'live_buy_failed' | 'pending_unfilled';
export type FillAction = 'retry' | 'market' | 'wait' | 'cancel';

/** Actions allowed when a live Kraken market buy failed. */
export const LIVE_FILL_ACTIONS: FillAction[] = ['retry', 'cancel'];
/** Actions allowed for an old pending order that still has no fill. */
export const PENDING_FILL_ACTIONS: FillAction[] = ['market', 'wait', 'cancel'];

export interface FillContext {
  trigger: FillTrigger;
  mode: 'paper' | 'live';
  /** Live order venue: 'kraken' (spot/spot margin) or 'bybit' (USDT perpetuals). Default kraken. */
  venue?: 'kraken' | 'bybit';
  pair: string;
  /** Direction of the trade. Defaults to long for old rows. */
  direction?: 'long' | 'short';
  /** Leverage the retry will use (same as the position was sized with). */
  leverage?: number;
  symbol: string | null;
  postText: string;
  entryType: string | null;
  /** Limit price of an old pending order. Null when a live market buy failed. */
  limitPrice: number | null;
  stopLoss: number;
  takeProfits: number[];
  marketPrice: number | null;
  freeCash: number;
  problem: string;
  ageMinutes: number;
  /** Earlier fill-rescue "wait" decisions for this order. */
  waits: number;
  /** True when a market fill at the current price passes the code checks (stop below price, one TP above price, size OK). */
  canMarket: boolean;
}

export interface FillDecision {
  action: FillAction;
  /** 0..1 */
  confidence: number;
  reason: string;
  raw: string;
}

function actionHelp(V: string): Record<FillAction, string> {
  return {
    retry: `"retry": send the ${V} market order again now, after the bot reads the cash balance and the price again. ${V} clearly rejected the first order, so no order exists. Use it only when the rejection looks temporary (for example funds on hold or a rate limit) and the setup is still valid at the current price.`,
    market: `"market": fill the old pending order now at the current ${V} market price. Use it only when the setup is still valid at the current price (price on the stop side and at least one take profit on the profit side of the market price).`,
    wait: '"wait": leave the order pending and let the bot check again in 15 minutes. Use it when the setup is still valid and the price may become better.',
    cancel:
      '"cancel": drop this trade. No position is opened and the cash stays free. Use it when the setup is no longer valid (price at or below the stop loss, all targets already passed) or the order error is permanent (minimum size, invalid pair, insufficient funds).',
  };
}

export function buildFillPrompt(ctx: FillContext, allowed: FillAction[]): string {
  const tps = ctx.takeProfits.length > 0 ? ctx.takeProfits.join(', ') : 'none';
  const postText = ctx.postText.replace(/\s+/g, ' ').trim().slice(0, 1200) || '(no post text stored)';
  const dir = ctx.direction === 'short' ? 'short' : 'long';
  const lev = Math.max(1, Math.floor(Number(ctx.leverage ?? 1) || 1));
  const perp = ctx.venue === 'bybit';
  const V = perp ? 'Bybit' : 'Kraken';
  const ACTION_HELP = actionHelp(V);
  const lines = [
    perp ? 'You are the fill rescue for a Bybit USDT perpetual Telegram signal follower (long and short with leverage).' : 'You are the fill rescue for a Kraken spot Telegram signal follower (cash and spot margin).',
    `The follower enters with a market order: ${dir === 'short' ? 'sell to open a SHORT' : 'buy to open a LONG'} at ${lev}x leverage (${perp ? 'USDT perpetual' : 'spot margin when above 1x'}).`,
    'One entry order did not fill. Pick ONE action from the allowed list.',
    '',
    'Hard rules:',
    '- The direction, the leverage, the stop loss and the take profits are fixed by the signal. Never suggest changing them.',
    `- You only pick the action. The bot applies it with its own ${V} price, cash and minimum-size checks.`,
    '- "market" and "retry" must only be picked when the setup is still valid at the current price.',
    '',
    `Case: ${ctx.trigger === 'live_buy_failed' ? (dir === 'short' ? 'LIVE MARKET SHORT SELL FAILED' : 'LIVE MARKET BUY FAILED') : 'OLD PENDING ORDER NOT FILLED'}`,
    `Pair: ${ctx.pair}${ctx.symbol ? ` (${ctx.symbol})` : ''}`,
    `Direction: ${dir.toUpperCase()} · Leverage: ${lev}x`,
    `Mode: ${ctx.mode}`,
    `Signal post text: """${postText}"""`,
    `Signal entry type: ${ctx.entryType ?? 'unknown'}${ctx.limitPrice !== null ? ` (old limit price ${ctx.limitPrice})` : ''}`,
    `Stop loss: ${ctx.stopLoss}`,
    `Take profits: ${tps}`,
    `Current ${V} market price: ${ctx.marketPrice !== null ? ctx.marketPrice : 'unavailable'}`,
    `Free cash: ${ctx.freeCash.toFixed(2)}`,
    `Problem: ${ctx.problem}`,
    `Order age: ${ctx.ageMinutes} minutes`,
    `Earlier "wait" decisions for this order: ${ctx.waits}`,
    `Market fill valid now: ${ctx.canMarket ? 'yes' : 'no'}`,
    '',
    'Allowed actions:',
    ...allowed.map((a) => `- ${ACTION_HELP[a]}`),
    '',
    'Answer with JSON only, no code fences:',
    `{"action":"${allowed[0]}","confidence":0,"reason":"one short sentence"}`,
    `The action must be one of: ${allowed.join(', ')}. confidence is 0-100.`,
  ];
  return lines.join('\n');
}

/** Re-check pass: the AI reviews the action it locked in and picks the final action. */
export function buildFillRecheckPrompt(ctx: FillContext, allowed: FillAction[], locked: FillDecision): string {
  return [
    buildFillPrompt(ctx, allowed),
    '',
    'RE-CHECK PASS. You already locked the action below.',
    `Locked action: ${locked.action.toUpperCase()} (confidence ${Math.round(locked.confidence * 100)}%) — ${locked.reason.replace(/[.\s]+$/, '')}.`,
    'Re-check your own decision with the facts above. Look for a mistake, changed conditions or a safer action. Keep the locked action only if it still holds; otherwise pick a different allowed action.',
    'Answer with JSON only, no code fences:',
    `{"action":"${allowed[0]}","confidence":0,"reason":"one short sentence: why the locked action stands or what changed"}`,
    `The action must be one of: ${allowed.join(', ')}. confidence is 0-100.`,
  ].join('\n');
}

/** Parse the reply. Anything that is not valid JSON with an allowed action returns null. */
export function parseFillDecision(raw: string, allowed: FillAction[]): FillDecision | null {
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
  const action = String(obj.action ?? '').trim().toLowerCase() as FillAction;
  if (!allowed.includes(action)) return null;
  let conf = Number(obj.confidence);
  if (!Number.isFinite(conf)) conf = 0;
  if (conf > 1) conf = conf / 100;
  conf = Math.max(0, Math.min(1, conf));
  const reason = String(obj.reason ?? '').trim().slice(0, 240) || 'No reason given';
  return { action, confidence: Math.round(conf * 100) / 100, reason, raw };
}
