// D1 schema, migrations, row mappers and settings for the bot.
//
// Tables:
//   meta            key/value JSON (settings, sync locks, cached prices, AI flags)
//   posts           raw Telegram posts keyed by uid = "<channel>:<message_id>" (deleted_at when gone)
//   post_revisions  every edited text of a post
//   post_changes    message watch log: edited / deleted / restored posts
//   signals         parsed result of each post (same uid)
//   positions       paper and live trades
//   events          trade event log (opened, filled, tp_hit, closed, ...)
//   members         people who signed up, with their own settings
//   member_*        their paper trades and per-signal outcomes, always scoped by user_id
//   price_alerts    price alerts of the owner (@owner) and members
//   leaderboard     public names of members who chose to be listed
//   agent_chats     the last messages with the desk agent and today's question count
//   shared_calls    the AI decision used by every member desk
//   live_log        every live Kraken call (visible in Settings)
//   user_ai         each person's own AI key (encrypted with AES-GCM; never sent back)
//   user_exchange   each person's own Kraken API key (encrypted; trade-only, never sent back)
//   bots            custom rule bots per desk (owner and members)
//   bot_runs        log of bot trade attempts (triggered, skipped, failed)

import type { D1Database, Env } from './env';
import type { AiCall, AiReview, LiveLogEntry, Mode, PositionRow, PostChange, PostRow, Settings, ShadowReason, ShadowTrade, SignalRow, TradeEvent } from '../lib/types';
import { DEFAULT_BOT_SETTINGS, normalizeMaxLeverage } from '../config/settings';

export const DEFAULT_SETTINGS: Settings = {
  mode: DEFAULT_BOT_SETTINGS.mode,
  follow_new: DEFAULT_BOT_SETTINGS.follow_new,
  tp_weights: [...DEFAULT_BOT_SETTINGS.tp_weights],
  starting_equity: DEFAULT_BOT_SETTINGS.starting_equity,
  fee_pct: DEFAULT_BOT_SETTINGS.fee_pct,
  maker_fee_pct: DEFAULT_BOT_SETTINGS.maker_fee_pct,
  slippage_bps: DEFAULT_BOT_SETTINGS.slippage_bps,
  poll_interval_sec: DEFAULT_BOT_SETTINGS.poll_interval_sec,
  position_size_pct: DEFAULT_BOT_SETTINGS.position_size_pct,
  risk_cap_pct: DEFAULT_BOT_SETTINGS.risk_cap_pct,
  max_leverage: DEFAULT_BOT_SETTINGS.max_leverage,
  heuristic_fallback: DEFAULT_BOT_SETTINGS.heuristic_fallback,
  channels: {},
  live_confirmed_trade_only: false,
  live_confirmed_at: null,
  live_enabled_at: null,
  updated_at: new Date(0).toISOString(),
};

const POSTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS posts (
  uid TEXT PRIMARY KEY,
  message_id INTEGER NOT NULL,
  channel TEXT NOT NULL,
  text TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  url TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  edited_at TEXT,
  deleted_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  reply_to_message_id INTEGER,
  images TEXT NOT NULL DEFAULT '[]',
  UNIQUE(channel, message_id)
)`;

const SIGNALS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  pair TEXT,
  direction TEXT,
  entry_type TEXT,
  entry REAL,
  entry_low REAL,
  entry_high REAL,
  stop_loss REAL,
  take_profits TEXT NOT NULL,
  leverage INTEGER,
  confidence REAL NOT NULL,
  needs_review INTEGER NOT NULL,
  issues TEXT NOT NULL,
  suggested_capital_pct REAL,
  follow_status TEXT NOT NULL,
  follow_note TEXT,
  management TEXT,
  parsed_at TEXT NOT NULL,
  ai_review TEXT,
  ai_call TEXT,
  follow_attempts INTEGER
)`;

const POSITION_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  signal_id INTEGER,
  message_id INTEGER,
  channel TEXT,
  pair TEXT NOT NULL,
  symbol TEXT,
  price_source TEXT,
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  entry_price REAL,
  planned_entry REAL,
  stop_loss REAL NOT NULL,
  initial_stop_loss REAL NOT NULL,
  take_profits TEXT NOT NULL,
  leverage INTEGER NOT NULL,
  leverage_used REAL,
  qty REAL NOT NULL,
  initial_qty REAL NOT NULL,
  notional REAL,
  margin REAL,
  risk_amount REAL NOT NULL,
  realized_pnl REAL NOT NULL DEFAULT 0,
  fees REAL NOT NULL DEFAULT 0,
  current_price REAL,
  filled_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  last_checked_at TEXT,
  exchange_order_id TEXT,
  exchange_position_id TEXT,
  ai_provider TEXT,
  ai_model TEXT,
  note TEXT,
  trailing_stop_pct REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  POSTS_TABLE_SQL,
  `CREATE TABLE IF NOT EXISTS post_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT,
    message_id INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    text TEXT NOT NULL,
    seen_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS post_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    fields TEXT NOT NULL DEFAULT '[]',
    old_text TEXT,
    new_text TEXT,
    old_images TEXT NOT NULL DEFAULT '[]',
    new_images TEXT NOT NULL DEFAULT '[]',
    detected_at TEXT NOT NULL
  )`,
  SIGNALS_TABLE_SQL,
  `CREATE TABLE IF NOT EXISTS positions (${POSITION_COLUMNS})`,
  `CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status)`,
  `CREATE INDEX IF NOT EXISTS idx_positions_signal ON positions(signal_id)`,
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    position_id INTEGER NOT NULL,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    price REAL,
    qty REAL,
    pnl REAL,
    message TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_position ON events(position_id)`,
  `CREATE TABLE IF NOT EXISTS live_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    action TEXT NOT NULL,
    ok INTEGER NOT NULL,
    detail TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS analytics_daily (
    day TEXT NOT NULL,
    metric TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, metric)
  )`,
  // Members (people who sign up). Their paper trades never share a table with the owner's trades,
  // so owner code that sells on Kraken can never pick up a member's position, or the other way round.
  `CREATE TABLE IF NOT EXISTS members (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    settings TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    actions_day TEXT NOT NULL DEFAULT '',
    actions_n INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS member_positions (${POSITION_COLUMNS},
  user_id TEXT NOT NULL,
  log TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_member_positions_user ON member_positions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_member_positions_open ON member_positions(status) WHERE status = 'open'`,
  `CREATE TABLE IF NOT EXISTS member_signals (
    user_id TEXT NOT NULL,
    signal_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (user_id, signal_id)
  )`,
  // One AI decision per signal, shared by every member desk. It never contains owner data.
  `CREATE TABLE IF NOT EXISTS shared_calls (
    signal_id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,
    note TEXT,
    ai_call TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS price_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    pair TEXT NOT NULL,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    price REAL NOT NULL,
    created_at TEXT NOT NULL,
    hit_at TEXT,
    hit_price REAL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_price_alerts_user ON price_alerts(user_id)`,
  `CREATE TABLE IF NOT EXISTS leaderboard (user_id TEXT PRIMARY KEY, nick TEXT NOT NULL COLLATE NOCASE UNIQUE)`,
  `CREATE TABLE IF NOT EXISTS agent_chats (
    user_id TEXT PRIMARY KEY,
    messages TEXT NOT NULL DEFAULT '[]',
    day TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0
  )`,
  // Automations: scheduled tasks the desk agent runs by itself. Always scoped by user_id.
  `CREATE TABLE IF NOT EXISTS agent_automations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    every_minutes INTEGER NOT NULL DEFAULT 0,
    daily_at TEXT NOT NULL DEFAULT '',
    weekdays_only INTEGER NOT NULL DEFAULT 0,
    allow_changes INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at TEXT NOT NULL,
    last_run_at TEXT,
    last_status TEXT NOT NULL DEFAULT '',
    last_summary TEXT NOT NULL DEFAULT '',
    run_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_automations_due ON agent_automations(enabled, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_automations_user ON agent_automations(user_id)`,
  // Recent automation runs, newest first. Steps hold the tools the agent used.
  `CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    automation_id INTEGER,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    steps TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_user ON agent_runs(user_id, id)`,
  // Bring-your-own keys. Every value is encrypted at rest (core/keys.ts); hints hold the last 4 characters only.
  `CREATE TABLE IF NOT EXISTS user_ai (
    user_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT '',
    base_url TEXT NOT NULL,
    model TEXT NOT NULL,
    key_enc TEXT NOT NULL,
    key_hint TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_exchange (
    user_id TEXT PRIMARY KEY,
    venue TEXT NOT NULL DEFAULT 'kraken',
    api_key_enc TEXT NOT NULL,
    api_secret_enc TEXT NOT NULL,
    key_hint TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  // Custom rule bots. Every row is scoped by user_id (the owner uses @owner).
  `CREATE TABLE IF NOT EXISTS bots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    coin TEXT NOT NULL,
    side TEXT NOT NULL,
    trigger TEXT NOT NULL,
    trigger_price REAL,
    trigger_pct REAL,
    amount REAL,
    leverage INTEGER NOT NULL DEFAULT 0,
    stop_pct REAL NOT NULL,
    tp_pct REAL NOT NULL,
    cooldown_minutes INTEGER NOT NULL DEFAULT 60,
    one_shot INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_status TEXT NOT NULL DEFAULT '',
    last_note TEXT,
    last_attempt_at TEXT,
    last_trade_at TEXT,
    trades_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_bots_enabled ON bots(enabled)`,
  `CREATE TABLE IF NOT EXISTS bot_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    at TEXT NOT NULL,
    ok INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL,
    trade_id INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bot_runs_user ON bot_runs(user_id, id)`,
  // Shadow book (owner desk): clean signals the desk skipped, followed on paper so the owner
  // can see what each skip saved or cost. Always paper; no exchange order ever reads this table.
  `CREATE TABLE IF NOT EXISTS shadow_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER UNIQUE,
    channel TEXT,
    pair TEXT NOT NULL,
    symbol TEXT,
    price_source TEXT,
    direction TEXT NOT NULL,
    reason TEXT NOT NULL,
    reason_note TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    entry_price REAL NOT NULL,
    stop_loss REAL NOT NULL,
    take_profits TEXT NOT NULL DEFAULT '[]',
    leverage INTEGER NOT NULL DEFAULT 1,
    qty REAL NOT NULL,
    initial_qty REAL NOT NULL,
    notional REAL NOT NULL DEFAULT 0,
    margin REAL NOT NULL DEFAULT 0,
    risk_amount REAL NOT NULL DEFAULT 0,
    realized_pnl REAL NOT NULL DEFAULT 0,
    fees REAL NOT NULL DEFAULT 0,
    current_price REAL,
    opened_at TEXT NOT NULL,
    closed_at TEXT,
    close_reason TEXT,
    last_checked_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shadow_status ON shadow_trades(status)`,
];

let schemaReady = false;

async function columnNames(db: D1Database, table: string): Promise<Set<string>> {
  const res = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return new Set((res.results ?? []).map((r) => String(r.name)));
}

async function addColumnIfMissing(db: D1Database, table: string, column: string, ddl: string, existing: Set<string>): Promise<void> {
  if (existing.has(column)) return;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`).run();
    existing.add(column);
  } catch {
    /* column already exists */
  }
}

/**
 * Migrate old single-channel databases in place.
 *  1. posts + signals get a `uid` key ("<channel>:<message_id>") so two channels can share message ids.
 *  2. post_revisions gets `uid`.
 *  3. positions gets `channel`, `ai_provider`, `ai_model`.
 */
async function migrate(db: D1Database): Promise<void> {
  const postCols = await columnNames(db, 'posts');
  await addColumnIfMissing(db, 'posts', 'deleted_at', 'deleted_at TEXT', postCols);
  if (!postCols.has('uid')) {
    // Old shape: message_id was the primary key and there was one channel.
    await addColumnIfMissing(db, 'posts', 'reply_to_message_id', 'reply_to_message_id INTEGER', postCols);
    await addColumnIfMissing(db, 'posts', 'images', "images TEXT NOT NULL DEFAULT '[]'", postCols);
    await db.batch([
      db.prepare(`ALTER TABLE posts RENAME TO posts_v1`),
      db.prepare(POSTS_TABLE_SQL),
      db.prepare(
        `INSERT INTO posts (uid, message_id, channel, text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, images)
         SELECT COALESCE(NULLIF(channel, ''), 'brainssignals') || ':' || message_id,
                message_id, COALESCE(NULLIF(channel, ''), 'brainssignals'),
                text, posted_at, url, revision, edited_at, first_seen_at, last_seen_at, reply_to_message_id, COALESCE(images, '[]')
         FROM posts_v1`,
      ),
      db.prepare(`DROP TABLE posts_v1`),
    ]);
  }

  const signalCols = await columnNames(db, 'signals');
  if (!signalCols.has('uid')) {
    await addColumnIfMissing(db, 'signals', 'ai_review', 'ai_review TEXT', signalCols);
    await db.batch([
      db.prepare(`ALTER TABLE signals RENAME TO signals_v1`),
      db.prepare(SIGNALS_TABLE_SQL),
      db.prepare(
        `INSERT INTO signals (id, uid, channel, message_id, kind, pair, direction, entry_type, entry, entry_low, entry_high, stop_loss, take_profits, leverage, confidence, needs_review, issues, suggested_capital_pct, follow_status, follow_note, management, parsed_at, ai_review)
         SELECT s.id,
                COALESCE(p.channel, 'brainssignals') || ':' || s.message_id,
                COALESCE(p.channel, 'brainssignals'),
                s.message_id, s.kind, s.pair, s.direction, s.entry_type, s.entry, s.entry_low, s.entry_high, s.stop_loss, s.take_profits,
                s.leverage, s.confidence, s.needs_review, s.issues, s.suggested_capital_pct, s.follow_status, s.follow_note, s.management, s.parsed_at, s.ai_review
         FROM signals_v1 s LEFT JOIN posts p ON p.message_id = s.message_id`,
      ),
      db.prepare(`DROP TABLE signals_v1`),
    ]);
  }
  const signalColsNow = await columnNames(db, 'signals');
  await addColumnIfMissing(db, 'signals', 'ai_call', 'ai_call TEXT', signalColsNow);
  await addColumnIfMissing(db, 'signals', 'follow_attempts', 'follow_attempts INTEGER', signalColsNow);

  // Trailing stop (Feature Pack 1): 0 / NULL = off, otherwise the trail distance in percent.
  const trailCols = await columnNames(db, 'positions');
  await addColumnIfMissing(db, 'positions', 'trailing_stop_pct', 'trailing_stop_pct REAL', trailCols);
  const memberTrailCols = await columnNames(db, 'member_positions');
  await addColumnIfMissing(db, 'member_positions', 'trailing_stop_pct', 'trailing_stop_pct REAL', memberTrailCols);

  const revCols = await columnNames(db, 'post_revisions');
  if (!revCols.has('uid')) {
    await addColumnIfMissing(db, 'post_revisions', 'uid', 'uid TEXT', revCols);
  }
  await db
    .prepare(
      `UPDATE post_revisions
       SET uid = COALESCE((SELECT p.channel FROM posts p WHERE p.message_id = post_revisions.message_id ORDER BY p.first_seen_at LIMIT 1), 'brainssignals') || ':' || message_id
       WHERE uid IS NULL`,
    )
    .run();

  const posCols = await columnNames(db, 'positions');
  await addColumnIfMissing(db, 'positions', 'channel', 'channel TEXT', posCols);
  await addColumnIfMissing(db, 'positions', 'ai_provider', 'ai_provider TEXT', posCols);
  await addColumnIfMissing(db, 'positions', 'ai_model', 'ai_model TEXT', posCols);
  // Member exchange keys are tied to the venue that tested them (old rows are Kraken keys).
  const uxCols = await columnNames(db, 'user_exchange');
  await addColumnIfMissing(db, 'user_exchange', 'venue', "venue TEXT NOT NULL DEFAULT 'kraken'", uxCols);
  await db
    .prepare(
      `UPDATE positions
       SET channel = COALESCE((SELECT p.channel FROM posts p WHERE p.message_id = positions.message_id ORDER BY p.first_seen_at LIMIT 1), 'brainssignals')
       WHERE channel IS NULL AND message_id IS NOT NULL`,
    )
    .run();
}

/** One-time settings migration marker. After it is set, a saved 1x cap stays 1x on purpose. */
export const LEVERAGE_MIGRATION_KEY = 'migration:max_leverage_default_20';

/**
 * Old builds saved max_leverage = 1 before margin and perpetual leverage existed, so those
 * desks stayed at 1x after the default changed to 20x. Raise that old value to the current
 * default once, for the owner and for every member, then mark the database. A 1x cap saved
 * later is the user's own choice and is kept.
 */
export async function migrateLegacyLeverage(db: D1Database): Promise<void> {
  const done = await db.prepare(`SELECT value FROM meta WHERE key = ?`).bind(LEVERAGE_MIGRATION_KEY).first();
  if (done) return;
  const isOldDefault = (value: unknown): boolean => value === undefined || value === null || value === '' || normalizeMaxLeverage(value) <= 1;
  const fixedJson = (raw: unknown): string | null => {
    const stored = safeJson<Record<string, unknown> | null>(typeof raw === 'string' ? raw : null, null);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !isOldDefault(stored.max_leverage)) return null;
    return JSON.stringify({ ...stored, max_leverage: DEFAULT_SETTINGS.max_leverage });
  };
  const owner = await db.prepare(`SELECT value FROM meta WHERE key = 'settings'`).first<{ value: string }>();
  const fixedOwner = fixedJson(owner?.value);
  if (fixedOwner) await db.prepare(`UPDATE meta SET value = ? WHERE key = 'settings'`).bind(fixedOwner).run();
  const members = await db.prepare(`SELECT user_id, settings FROM members`).all<{ user_id: string; settings: string }>();
  for (const m of members.results ?? []) {
    const fixed = fixedJson(m.settings);
    if (fixed) await db.prepare(`UPDATE members SET settings = ? WHERE user_id = ?`).bind(fixed, m.user_id).run();
  }
  await db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')`).bind(LEVERAGE_MIGRATION_KEY).run();
}

export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  await migrate(db);
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_signals_channel ON signals(channel)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_post_revisions_uid ON post_revisions(uid)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_post_changes_uid ON post_changes(uid)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_post_changes_channel ON post_changes(channel, id)`).run();
  await db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('settings', ?)`).bind(JSON.stringify(DEFAULT_SETTINGS)).run();
  // A fresh database already holds the current default, so this only raises an old stored 1x cap.
  await migrateLegacyLeverage(db);
  schemaReady = true;
}

export async function getMeta(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = ?`).bind(key).first<{ value: string }>();
  return row ? row.value : null;
}

export async function setMeta(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, value).run();
}

export async function getJsonMeta<T>(env: Env, key: string): Promise<T | null> {
  const raw = await getMeta(env, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function clampNumber(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/**
 * Stored settings merged with the defaults in src/config/settings.ts.
 * Only current fields are picked, so removed legacy keys (risk_pct, ai_gate...) never leak into state.
 * The poll interval default can be overridden by the POLL_INTERVAL_SEC env var.
 */
export async function loadSettings(env: Env): Promise<Settings> {
  return cleanSettings(env, (await getJsonMeta<Partial<Settings>>(env, 'settings')) ?? {});
}

/** Stored settings with every field present and inside its limits. */
export function cleanSettings(env: Env, stored: Partial<Settings>): Settings {
  const num = (v: unknown, fallback: number): number => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const envPoll = Number(env.POLL_INTERVAL_SEC);
  const pollDefault = Number.isFinite(envPoll) ? Math.round(clampNumber(envPoll, 30, 3600)) : DEFAULT_SETTINGS.poll_interval_sec;
  const channels: Record<string, boolean> = {};
  if (stored.channels && typeof stored.channels === 'object' && !Array.isArray(stored.channels)) {
    for (const [handle, on] of Object.entries(stored.channels)) {
      if (typeof on === 'boolean' && handle) channels[handle] = on;
    }
  }
  return {
    mode: stored.mode === 'live' ? 'live' : 'paper',
    follow_new: stored.follow_new === undefined ? DEFAULT_SETTINGS.follow_new : !!stored.follow_new,
    tp_weights:
      Array.isArray(stored.tp_weights) && stored.tp_weights.length > 0
        ? stored.tp_weights.map((x) => num(x, 0)).filter((x) => x > 0)
        : [...DEFAULT_SETTINGS.tp_weights],
    starting_equity: num(stored.starting_equity, DEFAULT_SETTINGS.starting_equity),
    fee_pct: clampNumber(num(stored.fee_pct, DEFAULT_SETTINGS.fee_pct), 0, 1),
    maker_fee_pct: clampNumber(num(stored.maker_fee_pct, DEFAULT_SETTINGS.maker_fee_pct), 0, 1),
    slippage_bps: Math.round(clampNumber(num(stored.slippage_bps, DEFAULT_SETTINGS.slippage_bps), 0, 100)),
    poll_interval_sec: Math.round(clampNumber(num(stored.poll_interval_sec, pollDefault), 30, 3600)),
    position_size_pct: clampNumber(num(stored.position_size_pct, DEFAULT_SETTINGS.position_size_pct), 1, 100),
    risk_cap_pct: clampNumber(num(stored.risk_cap_pct, DEFAULT_SETTINGS.risk_cap_pct), 0.1, 100),
    // Every trade uses the most leverage the venue allows for the coin, up to this limit.
    max_leverage: normalizeMaxLeverage(stored.max_leverage),
    // Desk rules (optional; 0 or empty = off).
    min_ai_confidence_pct: clampNumber(num(stored.min_ai_confidence_pct, DEFAULT_SETTINGS.min_ai_confidence_pct ?? 0), 0, 100),
    min_reward_risk: clampNumber(num(stored.min_reward_risk, DEFAULT_SETTINGS.min_reward_risk ?? 0), 0, 100),
    max_open_positions: Math.round(clampNumber(num(stored.max_open_positions, DEFAULT_SETTINGS.max_open_positions ?? 0), 0, 50)),
    max_trades_per_day: Math.round(clampNumber(num(stored.max_trades_per_day, DEFAULT_SETTINGS.max_trades_per_day ?? 0), 0, 100)),
    max_daily_loss_pct: clampNumber(num(stored.max_daily_loss_pct, DEFAULT_SETTINGS.max_daily_loss_pct ?? 0), 0, 100),
    channel_cooldown_min: Math.round(clampNumber(num(stored.channel_cooldown_min, DEFAULT_SETTINGS.channel_cooldown_min ?? 0), 0, 1440)),
    blocked_coins: typeof stored.blocked_coins === 'string' ? stored.blocked_coins.slice(0, 200) : '',
    allowed_coins: typeof stored.allowed_coins === 'string' ? stored.allowed_coins.slice(0, 200) : '',
    trading_hours_start_utc: Math.round(clampNumber(num(stored.trading_hours_start_utc, DEFAULT_SETTINGS.trading_hours_start_utc ?? 0), 0, 24)),
    trading_hours_end_utc: Math.round(clampNumber(num(stored.trading_hours_end_utc, DEFAULT_SETTINGS.trading_hours_end_utc ?? 24), 0, 24)),
    max_signal_age_min: Math.round(clampNumber(num(stored.max_signal_age_min, DEFAULT_SETTINGS.max_signal_age_min ?? 0), 0, 1440)),
    custom_rules: typeof stored.custom_rules === 'string' ? stored.custom_rules.slice(0, 1000) : '',
    heuristic_fallback: stored.heuristic_fallback === undefined ? DEFAULT_SETTINGS.heuristic_fallback : !!stored.heuristic_fallback,
    channels,
    live_confirmed_trade_only: !!stored.live_confirmed_trade_only,
    live_confirmed_at: stored.live_confirmed_at ?? null,
    live_enabled_at: stored.live_enabled_at ?? null,
    updated_at: typeof stored.updated_at === 'string' ? stored.updated_at : DEFAULT_SETTINGS.updated_at,
  };
}

export async function saveSettings(env: Env, settings: Settings): Promise<Settings> {
  const next = { ...settings, max_leverage: normalizeMaxLeverage(settings.max_leverage), updated_at: new Date().toISOString() };
  await setMeta(env, 'settings', JSON.stringify(next));
  return next;
}

export function mapSignal(row: Record<string, unknown>): SignalRow {
  return {
    id: Number(row.id),
    message_id: Number(row.message_id),
    channel: String(row.channel ?? row.post_channel ?? 'brainssignals'),
    kind: row.kind as SignalRow['kind'],
    pair: (row.pair as string | null) ?? null,
    direction: (row.direction as SignalRow['direction']) ?? null,
    entry_type: (row.entry_type as SignalRow['entry_type']) ?? null,
    entry: row.entry === null || row.entry === undefined ? null : Number(row.entry),
    entry_low: row.entry_low === null || row.entry_low === undefined ? null : Number(row.entry_low),
    entry_high: row.entry_high === null || row.entry_high === undefined ? null : Number(row.entry_high),
    stop_loss: row.stop_loss === null || row.stop_loss === undefined ? null : Number(row.stop_loss),
    take_profits: safeJson<number[]>(row.take_profits as string, []),
    leverage: row.leverage === null || row.leverage === undefined ? null : Number(row.leverage),
    confidence: Number(row.confidence),
    needs_review: !!row.needs_review,
    issues: safeJson<string[]>(row.issues as string, []),
    suggested_capital_pct: row.suggested_capital_pct === null || row.suggested_capital_pct === undefined ? null : Number(row.suggested_capital_pct),
    follow_status: String(row.follow_status ?? 'new'),
    follow_note: (row.follow_note as string | null) ?? null,
    management: safeJson<SignalRow['management']>(row.management as string, null),
    parsed_at: String(row.parsed_at),
    ai_review: safeJson<AiReview | null>(row.ai_review as string | null | undefined, null),
    ai_call: safeJson<AiCall | null>(row.ai_call as string | null | undefined, null),
  };
}

export function mapPost(row: Record<string, unknown>): PostRow {
  return {
    message_id: Number(row.message_id),
    channel: String(row.channel ?? 'brainssignals'),
    text: String(row.text),
    posted_at: String(row.posted_at),
    edited: row.edited_at !== null && row.edited_at !== undefined,
    edited_at: (row.edited_at as string | null) ?? null,
    deleted: row.deleted_at !== null && row.deleted_at !== undefined,
    deleted_at: (row.deleted_at as string | null) ?? null,
    revision: Number(row.revision ?? 1),
    first_seen_at: String(row.first_seen_at),
    last_seen_at: String(row.last_seen_at),
    url: String(row.url),
    reply_to_message_id: row.reply_to_message_id === null || row.reply_to_message_id === undefined ? null : Number(row.reply_to_message_id),
    images: safeJson<string[]>(row.images as string | null | undefined, []).filter((u) => typeof u === 'string'),
  };
}

export function mapPostChange(row: Record<string, unknown>): PostChange {
  return {
    id: Number(row.id),
    channel: String(row.channel ?? ''),
    message_id: Number(row.message_id),
    kind: row.kind as PostChange['kind'],
    fields: safeJson<string[]>(row.fields as string | null | undefined, []).filter((f) => typeof f === 'string'),
    old_text: (row.old_text as string | null) ?? null,
    new_text: (row.new_text as string | null) ?? null,
    old_images: safeJson<string[]>(row.old_images as string | null | undefined, []).filter((u) => typeof u === 'string'),
    new_images: safeJson<string[]>(row.new_images as string | null | undefined, []).filter((u) => typeof u === 'string'),
    detected_at: String(row.detected_at),
  };
}

export function mapPosition(row: Record<string, unknown>): PositionRow {
  return {
    id: Number(row.id),
    mode: row.mode as Mode,
    signal_id: row.signal_id === null || row.signal_id === undefined ? null : Number(row.signal_id),
    message_id: row.message_id === null || row.message_id === undefined ? null : Number(row.message_id),
    channel: (row.channel as string | null) ?? null,
    trailing_stop_pct: numOrNull(row.trailing_stop_pct),
    pair: String(row.pair),
    symbol: (row.symbol as string | null) ?? null,
    price_source: (row.price_source as string | null) ?? null,
    direction: row.direction as PositionRow['direction'],
    status: row.status as PositionRow['status'],
    entry_type: row.entry_type as PositionRow['entry_type'],
    entry_price: numOrNull(row.entry_price),
    planned_entry: numOrNull(row.planned_entry),
    stop_loss: Number(row.stop_loss),
    initial_stop_loss: Number(row.initial_stop_loss),
    take_profits: safeJson(row.take_profits as string, []),
    leverage: Number(row.leverage),
    leverage_used: numOrNull(row.leverage_used),
    qty: Number(row.qty),
    initial_qty: Number(row.initial_qty),
    notional: numOrNull(row.notional),
    margin: numOrNull(row.margin),
    risk_amount: Number(row.risk_amount),
    realized_pnl: Number(row.realized_pnl ?? 0),
    fees: Number(row.fees ?? 0),
    current_price: numOrNull(row.current_price),
    filled_at: (row.filled_at as string | null) ?? null,
    closed_at: (row.closed_at as string | null) ?? null,
    close_reason: (row.close_reason as string | null) ?? null,
    last_checked_at: (row.last_checked_at as string | null) ?? null,
    exchange_order_id: (row.exchange_order_id as string | null) ?? null,
    exchange_position_id: (row.exchange_position_id as string | null) ?? null,
    ai_provider: (row.ai_provider as string | null) ?? null,
    ai_model: (row.ai_model as string | null) ?? null,
    note: (row.note as string | null) ?? null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function mapShadowTrade(row: Record<string, unknown>): ShadowTrade {
  return {
    id: Number(row.id),
    signal_id: numOrNull(row.signal_id),
    channel: (row.channel as string | null) ?? null,
    pair: String(row.pair),
    symbol: (row.symbol as string | null) ?? null,
    price_source: (row.price_source as string | null) ?? null,
    direction: row.direction === 'short' ? 'short' : 'long',
    reason: String(row.reason) as ShadowReason,
    reason_note: (row.reason_note as string | null) ?? null,
    status: row.status === 'closed' ? 'closed' : 'open',
    entry_price: Number(row.entry_price),
    stop_loss: Number(row.stop_loss),
    take_profits: safeJson(row.take_profits as string, []),
    leverage: Math.max(1, Number(row.leverage) || 1),
    qty: Number(row.qty),
    initial_qty: Number(row.initial_qty),
    notional: Number(row.notional ?? 0),
    margin: Number(row.margin ?? 0),
    risk_amount: Number(row.risk_amount ?? 0),
    realized_pnl: Number(row.realized_pnl ?? 0),
    fees: Number(row.fees ?? 0),
    current_price: numOrNull(row.current_price),
    opened_at: String(row.opened_at),
    closed_at: (row.closed_at as string | null) ?? null,
    close_reason: (row.close_reason as string | null) ?? null,
    last_checked_at: (row.last_checked_at as string | null) ?? null,
    mark_pnl: Number(row.realized_pnl ?? 0),
  };
}

export function mapEvent(row: Record<string, unknown>): TradeEvent {
  return {
    id: Number(row.id),
    position_id: Number(row.position_id),
    ts: String(row.ts),
    type: String(row.type),
    price: numOrNull(row.price),
    qty: numOrNull(row.qty),
    pnl: numOrNull(row.pnl),
    message: (row.message as string | null) ?? null,
  };
}

export function mapLog(row: Record<string, unknown>): LiveLogEntry {
  return {
    id: Number(row.id),
    ts: String(row.ts),
    action: String(row.action),
    ok: !!row.ok,
    detail: (row.detail as string | null) ?? null,
  };
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function addEvent(
  env: Env,
  positionId: number,
  type: string,
  data: { ts?: string; price?: number | null; qty?: number | null; pnl?: number | null; message?: string | null } = {},
): Promise<void> {
  await env.DB.prepare(`INSERT INTO events (position_id, ts, type, price, qty, pnl, message) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(positionId, data.ts ?? new Date().toISOString(), type, data.price ?? null, data.qty ?? null, data.pnl ?? null, data.message ?? null)
    .run();
}

export async function addLiveLog(env: Env, action: string, ok: boolean, detail: string | null): Promise<void> {
  await env.DB.prepare(`INSERT INTO live_log (ts, action, ok, detail) VALUES (?, ?, ?, ?)`)
    .bind(new Date().toISOString(), action, ok ? 1 : 0, detail ? detail.slice(0, 900) : null)
    .run();
}
