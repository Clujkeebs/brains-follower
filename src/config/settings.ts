// Default bot settings. These are the defaults for a Kraken account with spot margin.
//
// Change them in the dashboard (Settings → Trading); saved values live in the
// database and win over these defaults. The environment variables listed in the README
// (POLL_INTERVAL_SEC, CHANNEL, EXCHANGE, ...) can override a default before anything is
// saved from the dashboard.
//
// Rules baked into the defaults:
//  - Max leverage: every trade uses the most the venue allows for that coin, up to the 20x
//    desk limit. Kraken spot margin lists at most 10x on any pair (BTC/USD is 10x). A coin
//    without margin uses 1x. Short signals need margin (2x or more).
//  - Position size 100% = the margin used per trade is the whole free cash.
//  - Paper mode by default: live mode needs exchange keys, a trade-only confirm and a manual opt-in.

export const DEFAULT_BOT_SETTINGS = {
  /** 'paper' = simulated account (default). 'live' = real Kraken cash orders (opt-in). */
  mode: 'paper' as 'paper' | 'live',
  /** Follow new clean LONG signals automatically. Off = approve each one by hand. */
  follow_new: true,
  /** Seconds between Telegram polls (clamped 30-3600). */
  poll_interval_sec: 120,
  /** Percent of free cash used per trade (1-100). 100 = all free cash. */
  position_size_pct: 100,
  /** Max % of free cash that may be lost at the stop (0.1-100). 100 = no extra cap. */
  risk_cap_pct: 100,
  /** Upper limit for leverage (1-20). Each trade uses the most the venue allows for the coin (Kraken lists at most 10x; Bybit perpetuals go up to 20x), up to this. */
  max_leverage: 20,
  /** Take-profit split weights, nearest first. The last target takes the rest. */
  tp_weights: [50, 30] as number[],
  /** Paper account size in USD (mirrors a small ~$50 Kraken cash account). */
  starting_equity: 50,
  /** Taker fee per side in percent (market orders, exits and live fills). */
  fee_pct: 0.26,
  /** Maker fee per side in percent (paper limit orders that rest until the price reaches them). */
  maker_fee_pct: 0.16,
  /** Paper slippage in basis points. 0 = off. Each paper market fill is this much worse than the shown price. */
  slippage_bps: 0,
  /** Minimum confidence (0-100) of the AI's final re-check call required to execute. 0 = off. */
  min_ai_confidence_pct: 0,
  /** Minimum reward:risk to the first target required before the AI call. 0 = off. */
  min_reward_risk: 0,
  /** Max open positions in the current mode. 0 = no limit (cash and position size still apply). */
  max_open_positions: 0,
  /** Max new positions opened per UTC day. 0 = no limit. */
  max_trades_per_day: 0,
  /** Stop opening new trades after the day's realized losses reach this percent of the reference equity. 0 = off. */
  max_daily_loss_pct: 0,
  /** Minutes that must pass between two automatic trades from the same channel. 0 = off. */
  channel_cooldown_min: 0,
  /** Comma-separated coin list that is never auto-traded. Empty = nothing blocked. */
  blocked_coins: '',
  /** Comma-separated coin allowlist: only these coins are auto-traded. Empty = all allowed. */
  allowed_coins: '',
  /** Auto-trading window in UTC hours (inclusive start, exclusive end). 0 to 24 = always. */
  trading_hours_start_utc: 0,
  trading_hours_end_utc: 24,
  /** Automatic trades only for signals younger than this many minutes. 0 = off (any age). */
  max_signal_age_min: 0,
  /** Free-text owner rules sent to the AI trader on every call. Empty = none. */
  custom_rules: '',
  /** When no AI model answers, make the trade call with the written desk rules (provider "heuristic"). Off by default. */
  heuristic_fallback: false,
} as const;

export const SETTING_LIMITS = {
  poll_interval_sec: { min: 30, max: 3600 },
  position_size_pct: { min: 1, max: 100 },
  risk_cap_pct: { min: 0.1, max: 100 },
  starting_equity: { min: 10, max: 100_000_000 },
  fee_pct: { min: 0, max: 1 },
  maker_fee_pct: { min: 0, max: 1 },
  slippage_bps: { min: 0, max: 100 },
  max_leverage: { min: 1, max: 20 },
  tp_weights: { minCount: 1, maxCount: 4, maxEach: 99, maxSum: 99 },
  min_ai_confidence_pct: { min: 0, max: 100 },
  max_daily_loss_pct: { min: 0, max: 100 },
  channel_cooldown_min: { min: 0, max: 1440 },
  trading_hours_start_utc: { min: 0, max: 24 },
  trading_hours_end_utc: { min: 0, max: 24 },
  max_signal_age_min: { min: 0, max: 1440 },
  min_reward_risk: { min: 0, max: 100 },
  max_open_positions: { min: 0, max: 50 },
  max_trades_per_day: { min: 0, max: 100 },
  custom_rules: { maxLen: 1000 },
} as const;

/**
 * Whole-number leverage cap between 1x and 20x.
 * A missing, null, blank or non-numeric value uses the default cap (20x).
 * 0 or a negative number clamps to 1x; anything above 20 clamps to 20x.
 */
export function normalizeMaxLeverage(value: unknown): number {
  if (value === null || value === undefined || value === '') return DEFAULT_BOT_SETTINGS.max_leverage;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_BOT_SETTINGS.max_leverage;
  return Math.min(SETTING_LIMITS.max_leverage.max, Math.max(SETTING_LIMITS.max_leverage.min, Math.round(n)));
}
