// Default bot settings. These are the sensible defaults for a Kraken spot cash account.
//
// Change them in the dashboard (Settings → Bot settings); saved values live in the
// database and win over these defaults. The environment variables listed in the README
// (POLL_INTERVAL_SEC, CHANNEL, EXCHANGE, ...) can override a default before anything is
// saved from the dashboard.
//
// Owner rules baked into the defaults:
//  - Cash only: position size 100% = every clean LONG uses all free cash.
//  - Max leverage 1x: a Kraken spot cash account cannot borrow (1x = the whole cash).
//  - Paper mode by default: live mode needs Kraken keys and a manual confirm.

export const DEFAULT_BOT_SETTINGS = {
  /** 'paper' = simulated account (default). 'live' = real Kraken cash orders (opt-in). */
  mode: 'paper' as 'paper' | 'live',
  /** Follow new clean LONG signals automatically. Off = approve each one by hand. */
  follow_new: true,
  /** Seconds between Telegram polls (clamped 30-3600). */
  poll_interval_sec: 45,
  /** Percent of free cash used per trade (1-100). 100 = all free cash. */
  position_size_pct: 100,
  /** Max % of free cash that may be lost at the stop (0.1-100). 100 = no extra cap. */
  risk_cap_pct: 100,
  /** Max leverage. Fixed at 1 for a Kraken cash account (no borrowing, no margin). */
  max_leverage: 1,
  /** Take-profit split weights, nearest first. The last target takes the rest. */
  tp_weights: [50, 30] as number[],
  /** Paper account size in USD (mirrors a small ~$50 Kraken cash account). */
  starting_equity: 50,
  /** Fee per side in percent (Kraken spot taker fee at the lowest volume tier). */
  fee_pct: 0.26,
} as const;

export const SETTING_LIMITS = {
  poll_interval_sec: { min: 30, max: 3600 },
  position_size_pct: { min: 1, max: 100 },
  risk_cap_pct: { min: 0.1, max: 100 },
  starting_equity: { min: 10, max: 100_000_000 },
  fee_pct: { min: 0, max: 1 },
  max_leverage: 1,
  tp_weights: { minCount: 1, maxCount: 4, maxEach: 99, maxSum: 99 },
} as const;
