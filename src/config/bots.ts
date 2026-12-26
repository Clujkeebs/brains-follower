// Custom rule bots. A bot watches one coin and opens a leveraged (perp style) long or short
// when its rule fires. Bots never hold positions: the trade goes to the same trade desk as a
// manual ticket (paper by default, live with the desk's own enabled live mode and keys).
//
// This file holds the shared types, limits and input validation only.

export type BotSide = 'long' | 'short';
export type BotTrigger = 'price_below' | 'price_above' | 'drop_24h' | 'rise_24h';

export const MAX_BOTS_OWNER = 10;
export const MAX_BOTS_MEMBER = 3;
export const MIN_COOLDOWN_MINUTES = 5;
export const MAX_COOLDOWN_MINUTES = 10_080;
export const MAX_BOT_LEVERAGE = 20;

export const BOT_TRIGGERS: ReadonlyArray<{ id: BotTrigger; label: string; needs: 'price' | 'pct' }> = [
  { id: 'price_below', label: 'Price falls to or below', needs: 'price' },
  { id: 'price_above', label: 'Price rises to or above', needs: 'price' },
  { id: 'drop_24h', label: '24h change falls to -%', needs: 'pct' },
  { id: 'rise_24h', label: '24h change rises to +%', needs: 'pct' },
];

export interface BotFields {
  name: string;
  coin: string;
  side: BotSide;
  trigger: BotTrigger;
  trigger_price: number | null;
  trigger_pct: number | null;
  /** Cash margin per trade (USD). Null = all free cash. */
  amount: number | null;
  /** Leverage per trade. 0 = the most the desk allows. */
  leverage: number;
  stop_pct: number;
  tp_pct: number;
  cooldown_minutes: number;
  one_shot: boolean;
  enabled: boolean;
}

export interface BotInput extends Partial<Record<keyof BotFields | 'id', unknown>> {}

function finite(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Validate one bot from user input. `existing` fills fields that the input leaves out. */
export function parseBotInput(input: BotInput, existing?: BotFields): BotFields {
  const pick = <K extends keyof BotFields>(key: K): unknown => (input[key] !== undefined ? input[key] : existing?.[key]);
  const err = (message: string): never => {
    throw new Error(message);
  };

  const coin = (() => {
    const raw = pick('coin');
    const c = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/^\$/, '') : '';
    if (!/^[A-Z0-9]{1,15}$/.test(c)) err('Choose a coin, for example BTC');
    return c;
  })();

  const sideRaw = pick('side');
  const sideText = typeof sideRaw === 'string' ? sideRaw.trim().toLowerCase() : '';
  const side: BotSide = sideText === 'short' || sideText === 'sell' ? 'short' : sideText === 'long' || sideText === 'buy' ? 'long' : sideText === '' && !existing ? 'long' : err('Choose long or short');
  if (input.side !== undefined && sideText !== 'short' && sideText !== 'sell' && sideText !== 'long' && sideText !== 'buy') err('Choose long or short');

  const triggerRaw = pick('trigger');
  const trigger = triggerRaw === 'price_below' || triggerRaw === 'price_above' || triggerRaw === 'drop_24h' || triggerRaw === 'rise_24h' ? triggerRaw : err('Choose a trigger: price_below, price_above, drop_24h or rise_24h');
  const needsPrice = trigger === 'price_below' || trigger === 'price_above';

  let trigger_price: number | null = null;
  let trigger_pct: number | null = null;
  if (needsPrice) {
    const p = finite(pick('trigger_price'));
    if (p === null || p <= 0) err('Enter a trigger price above 0');
    trigger_price = Number(p);
  } else {
    const p = finite(pick('trigger_pct'));
    if (p === null || p < 0.1 || p > 99) err('Enter a 24h move between 0.1% and 99%');
    trigger_pct = Number(p);
  }

  const amountRaw = finite(pick('amount'));
  if (amountRaw !== null && (amountRaw < 1 || amountRaw > 10_000_000)) err('Trade amount must be between $1 and $10,000,000 (or empty for all free cash)');
  const amount = amountRaw === null ? null : Math.round(amountRaw * 100) / 100;

  const levRaw = finite(pick('leverage'));
  const leverage = levRaw === null ? 0 : levRaw;
  if (!Number.isInteger(leverage) || leverage < 0 || leverage > MAX_BOT_LEVERAGE) err(`Leverage must be a whole number between 1 and ${MAX_BOT_LEVERAGE} (0 = the most your desk allows)`);

  const stop = finite(pick('stop_pct'));
  if (stop === null || stop < 0.1 || stop > 50) err('Stop loss must be between 0.1% and 50% from the entry');
  const tp = finite(pick('tp_pct'));
  if (tp === null || tp < 0.1 || tp > 1000) err('Take profit must be between 0.1% and 1000% from the entry');

  const cdRaw = finite(pick('cooldown_minutes'));
  const cooldown = cdRaw === null ? 60 : cdRaw;
  if (!Number.isInteger(cooldown) || cooldown < MIN_COOLDOWN_MINUTES || cooldown > MAX_COOLDOWN_MINUTES) err(`Cooldown must be a whole number of minutes between ${MIN_COOLDOWN_MINUTES} and ${MAX_COOLDOWN_MINUTES}`);

  const oneShotRaw = pick('one_shot');
  const one_shot = oneShotRaw === undefined ? false : !!oneShotRaw;
  const enabledRaw = pick('enabled');
  const enabled = enabledRaw === undefined ? (existing ? existing.enabled : true) : !!enabledRaw;

  const rawName = pick('name');
  const name = (typeof rawName === 'string' ? rawName.trim() : '').slice(0, 40) || `${coin} ${side} bot`;

  return {
    name,
    coin,
    side,
    trigger,
    trigger_price,
    trigger_pct,
    amount,
    leverage,
    stop_pct: Number(stop),
    tp_pct: Number(tp),
    cooldown_minutes: cooldown,
    one_shot,
    enabled,
  };
}

const fmt = (n: number): string => (Math.abs(n) >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(Number(n.toFixed(8))));

/** Plain words for what makes the bot trade, e.g. "BTC at or below 95,000". */
export function describeBotTrigger(bot: Pick<BotFields, 'coin' | 'trigger' | 'trigger_price' | 'trigger_pct'>): string {
  switch (bot.trigger) {
    case 'price_below':
      return `${bot.coin} price at or below ${fmt(Number(bot.trigger_price))}`;
    case 'price_above':
      return `${bot.coin} price at or above ${fmt(Number(bot.trigger_price))}`;
    case 'drop_24h':
      return `${bot.coin} falls ${fmt(Number(bot.trigger_pct))}% in 24h`;
    case 'rise_24h':
      return `${bot.coin} rises ${fmt(Number(bot.trigger_pct))}% in 24h`;
  }
}

/** Short words for the trade a bot opens, e.g. "long 5x, stop 2% / target 6%". */
export function describeBotTrade(bot: Pick<BotFields, 'side' | 'leverage' | 'stop_pct' | 'tp_pct' | 'amount' | 'one_shot'>): string {
  const lev = bot.leverage > 0 ? `${bot.leverage}x` : 'max leverage';
  const size = bot.amount === null ? 'all free cash' : `$${fmt(bot.amount)} margin`;
  return `${bot.side} ${lev}, ${size}, stop ${fmt(bot.stop_pct)}% / target ${fmt(bot.tp_pct)}%${bot.one_shot ? ', one shot' : ''}`;
}
