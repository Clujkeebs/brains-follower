// Shared types between the worker (API/server) and the React dashboard.

export type Direction = 'long' | 'short';
export type EntryType = 'market' | 'limit' | 'range';
export type PostKind = 'signal' | 'management' | 'noise';
export type Mode = 'paper' | 'live';
export type PositionStatus = 'pending' | 'open' | 'closed' | 'cancelled' | 'rejected';
export type AiProvider = 'gemini' | 'kilo' | 'pollinations' | 'openai-compatible' | 'heuristic';

/** One pass of the AI trade call (lock in, or the self re-check). */
export interface AiCallPass {
  call: 'execute' | 'skip';
  /** 0..1 */
  confidence: number;
  reason: string;
  provider: AiProvider;
  model: string | null;
}

/**
 * AI trade call for one signal: pass 1 locks execute or skip, pass 2 re-checks that call with
 * fresh Kraken market facts. The desk applies `final`: execute = market entry, skip = no trade.
 */
export interface AiCall {
  /** Pass 1: the call the AI locked in. Null when no model answered. */
  lock: AiCallPass | null;
  /** Pass 2: the AI re-checked the locked call. Null when no model answered. */
  recheck: AiCallPass | null;
  /** The call the desk applies. Always 'skip' unless the re-check answered execute. */
  final: 'execute' | 'skip';
  /** True when the re-check changed the locked call. */
  reversed: boolean;
  /** Why no trade was taken when a pass got no valid answer. */
  error: string | null;
  /** Market entry price at the lock pass. */
  price: number | null;
  /** Fresh Kraken price at the re-check pass (null when unavailable). */
  recheck_price: number | null;
  at: string;
  mode: Mode;
}

/** Verdict of the free AI research review. The trade call is in AiCall. */
export interface AiReview {
  /** 'unavailable' means no judgement was possible. Trades do not wait for it. */
  verdict: 'take' | 'skip' | 'unavailable';
  /** 0..1 */
  confidence: number;
  summary: string;
  reasons: string[];
  image_read: string | null;
  provider: AiProvider;
  model: string | null;
  images_read: number;
  at: string;
  error: string | null;
}

/** One line of the AI model list (src/config/models.ts) with its live status. */
export interface AiModelStatus {
  name: string;
  provider: AiProvider;
  /** Model id after env overrides. Empty when switched off through env (e.g. KILO_VISION_MODEL=off). */
  model: string;
  /** Env var name that holds the API key, if the model uses one. */
  keyEnv: string | null;
  /** true = key env var is set; false = missing; null = model needs no key. */
  keySet: boolean | null;
  vision: boolean;
  /** active = used now; ready = usable now; cooldown = rate limited; needs_key = env key missing; disabled = off. */
  status: 'active' | 'ready' | 'cooldown' | 'needs_key' | 'disabled';
  note: string;
  /** true = added in the dashboard (Settings → AI models) and stored in the database. */
  custom?: boolean;
}

export interface AiStatus {
  provider: AiProvider;
  model: string;
  vision: boolean;
  ready: boolean;
  note: string;
  /** The whole model list, in priority order, with each model's status. */
  models: AiModelStatus[];
}

export interface ParsedSignal {
  kind: PostKind;
  pair: string | null;
  direction: Direction | null;
  entryType: EntryType | null;
  /** Planned entry price for limit/range entries. Null for market entries (filled at first price). */
  entry: number | null;
  entryLow: number | null;
  entryHigh: number | null;
  stopLoss: number | null;
  takeProfits: number[];
  leverage: number | null;
  /** 0..1. Lower = more guesses were needed. */
  confidence: number;
  needsReview: boolean;
  issues: string[];
  /** True when the post looks like a signal but is missing pieces. */
  isTradeCandidate: boolean;
  /** His own advice, e.g. "Use 5% capital with 5x leverage" -> 5. Not followed automatically. */
  suggestedCapitalPct: number | null;
  management: {
    intent: 'partial_close' | 'close_all' | 'break_even' | 'move_stop' | 'update' | 'unknown';
    percent: number | null;
    raw: string;
  } | null;
}

export interface TakeProfit {
  price: number;
  /** Percent of the initial quantity closed at this target (0..100). */
  allocation: number;
  hitAt: string | null;
  hitPrice: number | null;
}

export interface PostRow {
  message_id: number;
  channel: string;
  text: string;
  posted_at: string;
  edited: boolean;
  edited_at: string | null;
  /** True when the post was gone from Telegram (confirmed with the embed page). */
  deleted: boolean;
  deleted_at: string | null;
  revision: number;
  first_seen_at: string;
  last_seen_at: string;
  url: string;
  reply_to_message_id: number | null;
  /** Telegram CDN photo/video preview URLs attached to the post. */
  images: string[];
}

export type PostChangeKind = 'edited' | 'deleted' | 'restored';

/** One change the channel owner made to a message (message watch). */
export interface PostChange {
  id: number;
  channel: string;
  message_id: number;
  kind: PostChangeKind;
  /** Changed parts: 'text', 'images', 'reply'. Empty for a delete or a plain restore. */
  fields: string[];
  old_text: string | null;
  new_text: string | null;
  old_images: string[];
  new_images: string[];
  detected_at: string;
}

export interface SignalRow {
  id: number;
  message_id: number;
  /** Channel handle this post came from (for example mychannel). */
  channel: string;
  kind: PostKind;
  pair: string | null;
  direction: Direction | null;
  entry_type: EntryType | null;
  entry: number | null;
  entry_low: number | null;
  entry_high: number | null;
  stop_loss: number | null;
  take_profits: number[];
  leverage: number | null;
  confidence: number;
  needs_review: boolean;
  issues: string[];
  suggested_capital_pct: number | null;
  follow_status: string;
  follow_note: string | null;
  management: ParsedSignal['management'];
  parsed_at: string;
  ai_review: AiReview | null;
  /** AI trade call (lock in + re-check) for this signal. Null when the AI call never ran. */
  ai_call?: AiCall | null;
  post?: PostRow;
}

export interface PositionRow {
  id: number;
  mode: Mode;
  signal_id: number | null;
  message_id: number | null;
  /** Channel handle of the signal that opened this position. */
  channel: string | null;
  /** Trailing stop distance in percent (0/null = off). The stop ratchets with favorable price extremes. */
  trailing_stop_pct: number | null;
  pair: string;
  symbol: string | null;
  price_source: string | null;
  direction: Direction;
  status: PositionStatus;
  entry_type: EntryType;
  entry_price: number | null;
  planned_entry: number | null;
  stop_loss: number;
  initial_stop_loss: number;
  take_profits: TakeProfit[];
  leverage: number;
  leverage_used: number | null;
  qty: number;
  initial_qty: number;
  notional: number | null;
  margin: number | null;
  risk_amount: number;
  realized_pnl: number;
  fees: number;
  current_price: number | null;
  filled_at: string | null;
  closed_at: string | null;
  close_reason: string | null;
  last_checked_at: string | null;
  exchange_order_id: string | null;
  exchange_position_id: string | null;
  /** AI provider/model of the execution call that opened this position (or of the review for manual approvals). */
  ai_provider: string | null;
  ai_model: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
  event_count?: number;
}

export interface TradeEvent {
  id: number;
  position_id: number;
  ts: string;
  type: string;
  price: number | null;
  qty: number | null;
  pnl: number | null;
  message: string | null;
}

export interface Settings {
  mode: Mode;
  follow_new: boolean;
  tp_weights: number[];
  starting_equity: number;
  /** Taker fee per side in percent (market orders, exits, live fills). */
  fee_pct: number;
  /** Maker fee per side in percent (paper limit orders that rest until the price reaches them). */
  maker_fee_pct: number;
  /** Paper slippage in basis points (0.01% = 1 bps). Each paper market fill is this much worse than the shown price. */
  slippage_bps: number;
  /** Seconds between Telegram polls (30-3600). */
  poll_interval_sec: number;
  /** Percent of free cash used per trade (1-100). 100 = all free cash. */
  position_size_pct: number;
  /** Max % of free cash that may be lost at the stop (0.1-100). 100 = no extra cap. */
  risk_cap_pct: number;
  /** Upper limit for leverage (1-20). Every trade uses the most the venue allows for the coin (Kraken lists at most 10x; Bybit perpetuals go up to 20x), up to this. */
  max_leverage: number;
  /** Per-channel on/off overrides: handle -> true/false. The channel list itself lives in D1 (Settings → Channels). */
  channels: Record<string, boolean>;
  /** Desk rules (optional; 0 or empty = off). */
  min_ai_confidence_pct?: number;
  min_reward_risk?: number;
  max_open_positions?: number;
  max_trades_per_day?: number;
  /** Stop opening new trades after the day's realized losses reach this percent of the reference equity. 0 = off. */
  max_daily_loss_pct?: number;
  /** Minutes that must pass between two automatic trades from the same channel. 0 = off. */
  channel_cooldown_min?: number;
  /** Comma-separated coin list that is never auto-traded (for example "PEPE,FLOKI"). Empty = nothing blocked. */
  blocked_coins?: string;
  /** Comma-separated coin allowlist: only these coins are auto-traded. Empty = all allowed. */
  allowed_coins?: string;
  /** Auto-trading window in UTC hours (inclusive start, exclusive end). 0 to 24 = always. */
  trading_hours_start_utc?: number;
  trading_hours_end_utc?: number;
  /** Automatic trades only for signals younger than this many minutes. 0 = off (any age). */
  max_signal_age_min?: number;
  custom_rules?: string;
  /** When no AI model answers, make the trade call with the written desk rules (provider "heuristic"). Off by default: no AI answer normally means no trade. */
  heuristic_fallback?: boolean;
  live_confirmed_trade_only: boolean;
  live_confirmed_at: string | null;
  live_enabled_at: string | null;
  updated_at: string;
}

/** One confidence bucket of the AI calibration report. */
export interface CalibrationBucket {
  /** Human bucket label, for example "70-79%" or "90-100%". */
  bucket: string;
  calls: number;
  wins: number;
  winRatePct: number;
  avgR: number | null;
  totalUsd: number;
}

export interface Stats {
  equity: number;
  startingEquity: number;
  totalPnl: number;
  totalPnlPct: number;
  realizedPnl: number;
  unrealizedPnl: number | null;
  feesPaid: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  avgR: number | null;
  totalR: number | null;
  openCount: number;
  pendingCount: number;
  profitFactor: number | null;
}

export interface EquityPoint {
  ts: string;
  equity: number;
  label: string;
}

/** Free cash read from Kraken (USD, USDT and USDC each count as $1). */
export interface ExchangeCash {
  USD: number;
  USDT: number;
  USDC: number;
  total: number;
  at: string;
}

export interface ExchangeInfo {
  name: string;
  /** 'perp' = linear perpetuals (Bybit); 'spot-margin' = Kraken spot / spot margin. */
  kind: 'perp' | 'spot-margin' | 'unknown';
  /** Registry venue id: 'kraken', 'bybit', or the raw unimplemented name. */
  venue: string;
  /** Site secret names for the owner's keys, e.g. ['BYBIT_API_KEY', 'BYBIT_API_SECRET']. */
  ownerKeyEnv: string[];
  configured: boolean;
  apiKeyHint: string | null;
  missing: string[];
  /** True when the exchange adapter can place orders (documented + implemented). */
  canTrade: boolean;
  note: string;
  /** Free cash in the account. Null when keys are missing or the balance could not be read. */
  cash: ExchangeCash | null;
  cashError: string | null;
}

/** Keys a person brought themselves (Settings → My keys). Secrets never reach the browser. */
export interface UserKeys {
  ai: { configured: boolean; baseUrl: string; model: string; hint: string } | null;
  exchange: { configured: boolean; hint: string } | null;
}

export interface BackgroundSyncStatus {
  /** True when CRON_KEY or CRON_KEY_2 is set and the protected /api/cron endpoint is open. */
  configured: boolean;
  last_ping_at: string | null;
  last_ok: boolean | null;
  last_new_posts: number | null;
  last_error: string | null;
}

export interface SyncStatus {
  last_poll_at: string | null;
  last_poll_ok: boolean | null;
  last_poll_error: string | null;
  last_poll_new_posts: number | null;
  last_position_check_at: string | null;
  last_position_check_error: string | null;
  poll_interval_sec: number;
  price_source: string | null;
  /** Primary channel handle (first enabled channel). Per-channel status is in AppState.channels. */
  channel: string;
  bootstrapped_at: string | null;
  background: BackgroundSyncStatus;
}

/** One configured Telegram channel with its on/off state and last poll result. */
export interface ChannelStatus {
  handle: string;
  name: string;
  enabled: boolean;
  last_poll_at: string | null;
  last_poll_ok: boolean | null;
  last_poll_error: string | null;
  last_poll_new_posts: number | null;
  bootstrapped_at: string | null;
  /** Number of stored signals from this channel. */
  signal_count: number;
  /** Stored messages of this channel that are currently flagged deleted. */
  deleted_count: number;
  /** Edited messages seen by the message watch on this channel (all time). */
  edited_count: number;
  last_poll_deleted: number | null;
  /** Last delete-check problem (Telegram embed page unreachable, etc.). */
  last_watch_error: string | null;
}

export interface LiveLogEntry {
  id: number;
  ts: string;
  action: string;
  ok: boolean;
  detail: string | null;
}

export type AnalyticsMetric =
  | 'page_views'
  | 'sync_runs'
  | 'sync_failures'
  | 'signals_new'
  | 'terminal_webhooks'
  | 'terminal_feed_polls'
  | 'api_errors'
  | 'backups_created';

/** One UTC day of privacy-friendly usage counters. */
export type AnalyticsDay = { day: string } & Record<AnalyticsMetric, number>;

export interface AnalyticsSummary {
  today: string;
  timezone: 'UTC';
  /** Oldest first, including today (UTC). */
  days: AnalyticsDay[];
  totals: Record<AnalyticsMetric, number>;
  note: string;
}

export interface BackupInfo {
  key: string;
  bytes: number;
  at: string;
  source?: string;
}

export interface BackupStatus {
  /** True when the R2 backup bucket (FILES) is bound to this site. */
  available: boolean;
  last_at: string | null;
  last_key: string | null;
  last_bytes: number | null;
  last_source: string | null;
  last_error: string | null;
  count: number;
  /** Number of newest snapshots kept. */
  keep: number;
  note: string;
}

/** One connected memecoin terminal (Settings → Memecoin terminal). */
export interface TerminalStatus {
  id: string;
  name: string;
  enabled: boolean;
  /** Synthetic source channel terminal:<id> used in posts, signals and positions. */
  channel: string;
  /** JSON feed polled during sync. Null = webhook only. */
  feedUrl: string | null;
  keyEnv: string | null;
  /** true/false when keyEnv is set; null when the feed uses no key. */
  keySet: boolean | null;
  secretSet: boolean;
  /** Current webhook secret. Only returned in the owner-protected dashboard state, for Copy. */
  webhookSecret: string;
  signal_count: number;
  last_event_at: string | null;
  last_webhook_at: string | null;
  last_webhook_ok: boolean | null;
  last_webhook_error: string | null;
  last_poll_at: string | null;
  last_poll_ok: boolean | null;
  last_poll_error: string | null;
  last_poll_new: number | null;
  bootstrapped_at: string | null;
}

/** Can a new person make an account right now? 'off' = sign-in is not set up on this site. */
export type SignupStatus = 'open' | 'full' | 'closed' | 'off';

/** Owner's view of the people who signed up. */
export interface PeopleStatus {
  available: boolean;
  open: boolean;
  max: number;
  max_limit: number;
  /** Members may use the desk agent. */
  chat: boolean;
  members: Array<{ id: string; name: string; active: boolean; joined_at: string; open_trades: number }>;
}

export interface PriceAlert {
  id: number;
  pair: string;
  direction: 'above' | 'below';
  price: number;
  created_at: string;
  hit_at: string | null;
  hit_price: number | null;
}

export interface Leaderboard {
  /** The reader's public name. Null = not on the board. */
  nick: string | null;
  rows: Array<{ nick: string; trades: number; wins: number; total_r: number; you: boolean }>;
}

/** Why the desk skipped a clean signal that the shadow book follows on paper. */
export type ShadowReason = 'ai_skip' | 'ai_unavailable' | 'rule_max_open' | 'rule_max_day' | 'rule_min_rr' | 'rule_min_confidence' | 'rule_daily_loss' | 'rule_channel_cooldown' | 'rule_coin_blocked' | 'rule_coin_not_allowed' | 'rule_trading_hours' | 'rule_signal_old';

/** One clean signal the desk did not trade, followed on paper from the skip price. */
export interface ShadowTrade {
  id: number;
  signal_id: number | null;
  channel: string | null;
  pair: string;
  symbol: string | null;
  price_source: string | null;
  direction: Direction;
  reason: ShadowReason;
  /** The desk's own words for the skip (the signal's follow note). */
  reason_note: string | null;
  status: 'open' | 'closed';
  entry_price: number;
  stop_loss: number;
  take_profits: TakeProfit[];
  leverage: number;
  qty: number;
  initial_qty: number;
  notional: number;
  margin: number;
  risk_amount: number;
  realized_pnl: number;
  fees: number;
  current_price: number | null;
  opened_at: string;
  closed_at: string | null;
  close_reason: string | null;
  last_checked_at: string | null;
  /** Closed: the final result. Open: the result if it closed now (after an estimated exit fee). */
  mark_pnl: number;
}

/** Totals for one kind of skip (the AI, the desk rules, or no AI answer). */
export interface ShadowGroup {
  count: number;
  closed: number;
  pnl: number;
  wins: number;
  losses: number;
}

/** Paper results of the clean signals the desk skipped (owner desk only). */
export interface ShadowSummary {
  /** Newest first. */
  rows: ShadowTrade[];
  open: number;
  closed: number;
/** Final result of closed shadow trades. Negative = the skips avoided a loss. */
  pnl: number;
  /** Paper result of open shadow trades if they closed now. */
  open_pnl: number;
  wins: number;
  losses: number;
  groups: { ai: ShadowGroup; rules: ShadowGroup; no_ai: ShadowGroup };
  max_age_days: number;
}

/** One tool the agent used while it worked on a reply or an automation. */
export interface AgentStep {
  /** Tool name, for example close_trade or list_trades. */
  tool: string;
  /** Short plain label of what the step did, for example "Close BTC trade". */
  label: string;
  ok: boolean;
  /** What came back, in a few words. Errors are shown here too. */
  detail: string;
}

export interface AgentMessage {
  role: 'user' | 'agent';
  text: string;
  at: string;
  /** Tools the agent used for this reply. Empty for a plain answer. */
  steps?: AgentStep[];
}

/** A scheduled task the desk agent runs on its own (briefing, trade check, signal triage...). */
export interface Automation {
  id: number;
  name: string;
  /** What the agent is asked to do, in plain words. */
  instruction: string;
  /** Minutes between runs. 0 means it runs at daily_at instead. */
  every_minutes: number;
  /** Time of day in UTC, HH:MM. Empty when every_minutes is set. */
  daily_at: string;
  weekdays_only: boolean;
  /** The agent may use change tools during this automation (real orders too when live mode is on). */
  allow_changes: boolean;
  enabled: boolean;
  /** Next run, ISO time. */
  next_run_at: string;
  last_run_at: string | null;
  last_status: 'ok' | 'error' | 'skipped' | null;
  last_summary: string;
  run_count: number;
  created_at: string;
}

/** One recorded run of an automation. */
export interface AgentRun {
  id: number;
  automation_id: number | null;
  title: string;
  status: 'ok' | 'error' | 'skipped';
  summary: string;
  steps: AgentStep[];
  created_at: string;
}

export interface AppState {
  now: string;
  /** Whose desk this is. The server decides; the dashboard only hides what a member cannot use. */
  viewer: { role: 'owner' | 'member'; name: string };
  /** Null for members. */
  people: PeopleStatus | null;
  locked: boolean;
  needsToken: boolean;
  liveAvailable: boolean;
  settings: Settings;
  /** equity = paper ledger (start + closed PnL). freePaperCash = paper cash not tied in open or pending positions. */
  account: { equity: number; startingEquity: number; freePaperCash: number };
  stats: Stats;
  equityCurve: EquityPoint[];
  signals: SignalRow[];
  positions: PositionRow[];
  trades: PositionRow[];
  events: Record<number, TradeEvent[]>;
  exchange: ExchangeInfo;
  ai: AiStatus;
  sync: SyncStatus;
  /** Every configured channel (Settings → Channels), with on/off and last poll. */
  channels: ChannelStatus[];
  /** Connected memecoin terminals (Settings → Memecoin terminal). */
  terminals: TerminalStatus[];
  /** Outbound tool connections (Settings → Tools). Owner only. */
  tools: ToolStatus[];
  /** Custom rule bots of this desk (Settings → Bots). */
  bots: BotStatus[];
  /** Last bot runs, newest first. */
  botRuns: BotRun[];
  /** Privacy-friendly usage counters from D1 (last 14 UTC days). */
  analytics: AnalyticsSummary;
  /** R2 database backup status. */
  backups: BackupStatus;
  /** Recent edits, deletions and restores of channel messages (message watch), newest first. */
  changes: PostChange[];
  liveLog: LiveLogEntry[];
  alerts: PriceAlert[];
  board: Leaderboard;
  /** Shadow book of skipped signals. Null on member desks (owner desk only). */
  shadow: ShadowSummary | null;
  /** AI confidence calibration of closed AI-called trades. Null when there are none yet. */
  calibration?: CalibrationBucket[] | null;
  /** False when the owner switched the agent off for members. */
  agent: boolean;
  /** True after the first question to the agent. */
  asked_agent: boolean;
  /** The viewer's own keys (AI key and Kraken account). Hints only, never the secrets. */
  keys: UserKeys;
}

/** One outbound tool connection. */
export interface ToolStatus {
  id: string;
  name: string;
  kind: 'webhook' | 'discord' | 'slack';
  url: string;
  /** Shared secret for kind webhook. Empty for Discord and Slack. */
  secret: string;
  events: Array<'trade_opened' | 'trade_filled' | 'trade_closed' | 'price_alert' | 'bot_trade'>;
  enabled: boolean;
  last_at: string | null;
  last_ok: boolean | null;
  last_error: string | null;
  /** Number of messages delivered to this tool. */
  sent: number;
}

/** One custom rule bot of a desk. */
export interface BotStatus {
  id: number;
  name: string;
  coin: string;
  side: 'long' | 'short';
  trigger: 'price_below' | 'price_above' | 'drop_24h' | 'rise_24h';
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
  last_status: 'triggered' | 'waiting' | 'skipped' | 'error' | '';
  last_note: string | null;
  last_attempt_at: string | null;
  last_trade_at: string | null;
  trades_count: number;
  created_at: string;
  updated_at: string;
}

/** One bot run that tried a trade (successful or not). */
export interface BotRun {
  id: number;
  bot_id: number;
  at: string;
  ok: boolean;
  message: string;
  trade_id: number | null;
}
