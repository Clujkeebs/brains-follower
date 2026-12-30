// Settings updates, paper reset, AI re-review and the dashboard state builder.

import { buildEquityCurve, computeStats, feeFor, pnlForQty, round } from '../../lib/engine';
import type { CalibrationBucket, AiReview, AppState, ChannelStatus, PositionRow, PostRow, Settings, SignalRow, SyncStatus } from '../../lib/types';
import type { Env } from '../env';
import { SETTING_LIMITS } from '../../config/settings';
import { sanitizeHandle } from '../../config/channels';
import { getAiStatus, loadCustomModels, reviewSignalPost, type KeylessAiProblems } from '../ai';
import {
  ensureSchema,
  getJsonMeta,
  getMeta,
  loadSettings,
  mapEvent,
  mapLog,
  mapPosition,
  mapPost,
  mapPostChange,
  mapSignal,
  safeJson,
  saveSettings,
} from '../db';
import { getExchangeInfo } from '../exchange/registry';
import { loadLiveCash, paperCash, totalCash } from './cash';
import { applyChannelToggleMap, loadChannels } from './channels';
import { loadAnalytics } from './analytics';
import { buildBackupStatus } from './backups';
import { cronKeyConfigured } from '../auth';
import { ActionError } from './common';
import { loadAlerts, OWNER_ID } from './alerts';
import { loadBoard } from './board';
import { buildPeople } from './people';
import { pollIntervalMs } from './sync';
import { buildTerminalStatuses } from './terminals';
import { buildToolStatuses } from './tools';
import { loadBotRuns, loadBots } from './bots';
import { loadShadowBook } from './shadow';
import { userKeysStatus } from './keys';

/** Run (or re-run) the AI review for one signal. The verdict is saved for display only. */
export async function runAiReviewForSignal(env: Env, signalId: number): Promise<AiReview> {
  await ensureSchema(env.DB);
  const raw = await env.DB.prepare(`SELECT s.*, p.text AS post_text, p.images AS post_images FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.id = ?`)
    .bind(signalId)
    .first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Signal not found', 404);
  const sig = mapSignal(raw);
  if (sig.kind !== 'signal') throw new ActionError('Only trade signals can be reviewed by AI');
  const review = await reviewSignalPost(env, sig, {
    text: String(raw.post_text ?? ''),
    images: safeJson<string[]>(raw.post_images as string | null, []),
  });
  await env.DB.prepare(`UPDATE signals SET ai_review = ? WHERE id = ?`).bind(JSON.stringify(review), sig.id).run();
  return review;
}

/**
 * Save bot settings. Accepts tp_weights, starting_equity, fee_pct, follow_new,
 * poll_interval_sec, position_size_pct, risk_cap_pct, max_leverage, channels and the desk rules
 * (min_ai_confidence_pct, min_reward_risk, max_open_positions, max_trades_per_day, custom_rules).
 * `mode` and the live fields never change here (live has its own confirm endpoint).
 */
export async function updateSettings(env: Env, patch: Record<string, unknown>): Promise<Settings> {
  const current = await loadSettings(env);
  const next = patchSettings(current, patch);
  if (patch.channels !== undefined) {
    if (!patch.channels || typeof patch.channels !== 'object' || Array.isArray(patch.channels)) {
      throw new ActionError('channels must be an object like {"mychannel": true}');
    }
    // Validate against the stored channel list (Settings → Channels) and save the new on/off state.
    const updated = await applyChannelToggleMap(env, patch.channels as Record<string, unknown>);
    const merged: Record<string, boolean> = { ...current.channels };
    for (const [rawHandle, on] of Object.entries(patch.channels as Record<string, unknown>)) {
      const handle = sanitizeHandle(rawHandle);
      const match = updated.find((c) => c.handle.toLowerCase() === handle.toLowerCase());
      if (match && typeof on === 'boolean') merged[match.handle] = on;
    }
    next.channels = merged;
  }
  // mode and live fields are never changed here. Legacy keys are ignored and dropped on save.
  return saveSettings(env, next);
}

/** Check a settings change and apply it to a copy. Throws a readable error for a bad value. */
export function patchSettings(current: Settings, patch: Record<string, unknown>): Settings {
  const next: Settings = { ...current, channels: { ...current.channels } };
  if (patch.tp_weights !== undefined) {
    const arr = (Array.isArray(patch.tp_weights) ? patch.tp_weights : []).map((x) => Number(x));
    if (arr.length < SETTING_LIMITS.tp_weights.minCount || arr.length > SETTING_LIMITS.tp_weights.maxCount || arr.some((x) => !Number.isFinite(x) || x <= 0 || x >= 100)) {
      throw new ActionError('TP split needs 1 to 4 positive numbers below 100, e.g. 50, 30');
    }
    const sum = arr.reduce((a, b) => a + b, 0);
    if (sum >= 100) throw new ActionError('TP split weights must add up to less than 100 (the last target takes the rest)');
    next.tp_weights = arr.map((x) => round(x, 3));
  }
  if (patch.starting_equity !== undefined) {
    const v = Number(patch.starting_equity);
    const { min, max } = SETTING_LIMITS.starting_equity;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Paper cash must be between ${min} and ${max.toLocaleString('en-US')}`);
    next.starting_equity = round(v, 4);
  }
  if (patch.fee_pct !== undefined) {
    const v = Number(patch.fee_pct);
    const { min, max } = SETTING_LIMITS.fee_pct;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError('Fee per side must be between 0% and 1%');
    next.fee_pct = round(v, 4);
  }
  if (patch.maker_fee_pct !== undefined) {
    const v = Number(patch.maker_fee_pct);
    const { min, max } = SETTING_LIMITS.maker_fee_pct;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError('Maker fee must be between 0% and 1%');
    next.maker_fee_pct = round(v, 4);
  }
  if (patch.slippage_bps !== undefined) {
    const v = Number(patch.slippage_bps);
    const { min, max } = SETTING_LIMITS.slippage_bps;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError('Paper slippage must be between 0 and 100 bps');
    next.slippage_bps = Math.round(v);
  }
  if (patch.follow_new !== undefined) next.follow_new = !!patch.follow_new;
  if (patch.heuristic_fallback !== undefined) next.heuristic_fallback = !!patch.heuristic_fallback;
  if (patch.max_daily_loss_pct !== undefined) {
    const v = Number(patch.max_daily_loss_pct);
    const { min, max } = SETTING_LIMITS.max_daily_loss_pct;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Max daily loss must be between ${min} and ${max} percent (0 = off)`);
    next.max_daily_loss_pct = round(v, 2);
  }
  if (patch.channel_cooldown_min !== undefined) {
    const v = Number(patch.channel_cooldown_min);
    const { min, max } = SETTING_LIMITS.channel_cooldown_min;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Channel cooldown must be between ${min} and ${max} minutes (0 = off)`);
    next.channel_cooldown_min = Math.round(v);
  }
  if (patch.blocked_coins !== undefined) next.blocked_coins = String(patch.blocked_coins).slice(0, 200);
  if (patch.allowed_coins !== undefined) next.allowed_coins = String(patch.allowed_coins).slice(0, 200);
  if (patch.trading_hours_start_utc !== undefined) {
    const v = Number(patch.trading_hours_start_utc);
    const { min, max } = SETTING_LIMITS.trading_hours_start_utc;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Trading hours start must be between ${min} and ${max} (UTC hours)`);
    next.trading_hours_start_utc = Math.round(v);
  }
  if (patch.trading_hours_end_utc !== undefined) {
    const v = Number(patch.trading_hours_end_utc);
    const { min, max } = SETTING_LIMITS.trading_hours_end_utc;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Trading hours end must be between ${min} and ${max} (UTC hours)`);
    next.trading_hours_end_utc = Math.round(v);
  }
  if (patch.max_signal_age_min !== undefined) {
    const v = Number(patch.max_signal_age_min);
    const { min, max } = SETTING_LIMITS.max_signal_age_min;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Signal age limit must be between ${min} and ${max} minutes (0 = off)`);
    next.max_signal_age_min = Math.round(v);
  }
  if (patch.poll_interval_sec !== undefined) {
    const v = Number(patch.poll_interval_sec);
    const { min, max } = SETTING_LIMITS.poll_interval_sec;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Poll interval must be between ${min} and ${max} seconds`);
    next.poll_interval_sec = Math.round(v);
  }
  if (patch.position_size_pct !== undefined) {
    const v = Number(patch.position_size_pct);
    const { min, max } = SETTING_LIMITS.position_size_pct;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Position size must be between ${min}% and ${max}% of free cash`);
    next.position_size_pct = round(v, 2);
  }
  if (patch.risk_cap_pct !== undefined) {
    const v = Number(patch.risk_cap_pct);
    const { min, max } = SETTING_LIMITS.risk_cap_pct;
    if (!Number.isFinite(v) || v < min || v > max) throw new ActionError(`Risk cap must be between ${min}% and ${max}% of free cash`);
    next.risk_cap_pct = round(v, 2);
  }
  if (patch.max_leverage !== undefined) {
    const v = Number(patch.max_leverage);
    const { min, max } = SETTING_LIMITS.max_leverage;
    if (!Number.isFinite(v) || !Number.isInteger(v) || v < min || v > max) {
      throw new ActionError(`Max leverage must be a whole number between ${min}x and ${max}x`);
    }
    next.max_leverage = v;
  }
  if (patch.min_ai_confidence_pct !== undefined) {
    const v = Number(patch.min_ai_confidence_pct);
    if (!Number.isFinite(v) || v < SETTING_LIMITS.min_ai_confidence_pct.min || v > SETTING_LIMITS.min_ai_confidence_pct.max) {
      throw new ActionError('Minimum AI confidence must be between 0% and 100%');
    }
    next.min_ai_confidence_pct = round(v, 2);
  }
  if (patch.min_reward_risk !== undefined) {
    const v = Number(patch.min_reward_risk);
    if (!Number.isFinite(v) || v < SETTING_LIMITS.min_reward_risk.min || v > SETTING_LIMITS.min_reward_risk.max) {
      throw new ActionError('Minimum reward:risk must be between 0 and 100');
    }
    next.min_reward_risk = round(v, 2);
  }
  if (patch.max_open_positions !== undefined) {
    const v = Number(patch.max_open_positions);
    if (!Number.isFinite(v) || v < SETTING_LIMITS.max_open_positions.min || v > SETTING_LIMITS.max_open_positions.max) {
      throw new ActionError('Max open positions must be between 0 and 50');
    }
    next.max_open_positions = Math.round(v);
  }
  if (patch.max_trades_per_day !== undefined) {
    const v = Number(patch.max_trades_per_day);
    if (!Number.isFinite(v) || v < SETTING_LIMITS.max_trades_per_day.min || v > SETTING_LIMITS.max_trades_per_day.max) {
      throw new ActionError('Max new trades per day must be between 0 and 100');
    }
    next.max_trades_per_day = Math.round(v);
  }
  if (patch.custom_rules !== undefined) {
    if (typeof patch.custom_rules !== 'string') throw new ActionError('Custom rules must be text');
    const text = patch.custom_rules.trim();
    if (text.length > SETTING_LIMITS.custom_rules.maxLen) throw new ActionError(`Custom rules must be ${SETTING_LIMITS.custom_rules.maxLen} characters or less`);
    next.custom_rules = text;
  }
  return next;
}

/** Parse a practice balance in dollars. Throws a readable error for bad values. */
export function parsePracticeBalance(amountRaw: unknown): number {
  const { min, max } = SETTING_LIMITS.starting_equity;
  const empty = amountRaw === '' || amountRaw === null || amountRaw === undefined || typeof amountRaw === 'boolean';
  const amount = empty ? NaN : Math.round(Number(amountRaw) * 100) / 100;
  if (!Number.isFinite(amount)) throw new ActionError('Enter a practice balance in dollars');
  if (amount < min || amount > max) {
    throw new ActionError(`Practice balance must be between $${min.toLocaleString('en-US')} and $${max.toLocaleString('en-US')}`);
  }
  return amount;
}

/**
 * Set the paper balance. With `reset`, every paper trade is cleared first, so the paper account
 * starts again with exactly this amount. Where live trading is on, the paper balance waits.
 */
export async function setPaperBalance(env: Env, amountRaw: unknown, opts: { reset?: boolean } = {}): Promise<Settings> {
  await ensureSchema(env.DB);
  const current = await loadSettings(env);
  if (current.mode === 'live') throw new ActionError('Switch back to paper mode before changing the practice balance');
  const amount = parsePracticeBalance(amountRaw);
  const next = patchSettings(current, { starting_equity: amount });
  if (opts.reset) await resetPaperAccount(env);
  return saveSettings(env, next);
}

/** Delete paper positions, trades and events. Signals and settings are kept. */
export async function resetPaperAccount(env: Env): Promise<void> {
  await ensureSchema(env.DB);
  const ids = (await env.DB.prepare(`SELECT id FROM positions WHERE mode = 'paper'`).all<{ id: number }>()).results.map((r) => r.id);
  if (ids.length === 0) return;
  await env.DB.prepare(`UPDATE signals SET follow_status = 'reset', follow_note = 'Paper account was reset by the owner' WHERE id IN (SELECT signal_id FROM positions WHERE mode = 'paper' AND signal_id IS NOT NULL)`).run();
  await env.DB.prepare(`DELETE FROM events WHERE position_id IN (SELECT id FROM positions WHERE mode = 'paper')`).run();
  await env.DB.prepare(`DELETE FROM positions WHERE mode = 'paper'`).run();
  await env.DB.prepare(`UPDATE signals SET follow_status = 'reset', follow_note = 'Paper account was reset by the owner' WHERE follow_status IN ('followed', 'skipped_duplicate') AND follow_note LIKE '%paper position%'`).run();
}

// ---------------------------------------------------------------------------
// State for the dashboard
// ---------------------------------------------------------------------------

/** Columns every dashboard needs from a signal and its post. */
export const SIGNAL_POST_COLUMNS = `s.*, p.channel AS post_channel, p.text AS post_text, p.posted_at AS post_posted_at, p.url AS post_url, p.revision AS post_revision, p.edited_at AS post_edited_at, p.deleted_at AS post_deleted_at, p.first_seen_at AS post_first_seen_at, p.last_seen_at AS post_last_seen_at, p.reply_to_message_id AS post_reply_to, p.images AS post_images`;

export function signalWithPost(r: Record<string, unknown>): SignalRow {
  const sig = mapSignal(r);
  const post: PostRow = mapPost({
    message_id: r.message_id,
    channel: r.post_channel ?? r.channel ?? 'brainssignals',
    text: r.post_text,
    posted_at: r.post_posted_at,
    edited_at: r.post_edited_at,
    deleted_at: r.post_deleted_at ?? null,
    revision: r.post_revision,
    first_seen_at: r.post_first_seen_at,
    last_seen_at: r.post_last_seen_at,
    url: r.post_url,
    reply_to_message_id: r.post_reply_to ?? null,
    images: r.post_images ?? null,
  });
  sig.post = post;
  return sig;
}

/** Open trades, finished trades, results and the equity curve for one account. */
export function buildLedger(all: PositionRow[], settings: Settings) {
  const openPositions = all.filter((p) => p.status === 'open' || p.status === 'pending');
  const trades = all
    .filter((p) => p.status !== 'open' && p.status !== 'pending')
    .sort((a, b) => {
      const ta = a.closed_at ?? a.updated_at;
      const tb = b.closed_at ?? b.updated_at;
      return ta < tb ? 1 : ta > tb ? -1 : 0;
    });

  const baseStats = computeStats(
    all.map((p) => ({ status: p.status, mode: p.mode, realized_pnl: p.realized_pnl, risk_amount: p.risk_amount, closed_at: p.closed_at, fees: p.fees })),
    settings.starting_equity,
  );
  let unrealized = 0;
  for (const p of openPositions) {
    if (p.status === 'open' && p.entry_price !== null && p.current_price !== null) {
      unrealized += pnlForQty(p.direction, p.entry_price, p.current_price, p.qty) - feeFor(p.current_price * p.qty, settings.fee_pct);
    }
  }
  const stats = {
    ...baseStats,
    unrealizedPnl: round(unrealized, 4),
    openCount: openPositions.filter((p) => p.status === 'open').length,
    pendingCount: openPositions.filter((p) => p.status === 'pending').length,
  };
  const equityCurve = buildEquityCurve(
    all.map((p) => ({ status: p.status, mode: p.mode, realized_pnl: p.realized_pnl, risk_amount: p.risk_amount, closed_at: p.closed_at, fees: p.fees })),
    settings.starting_equity,
  );
  return { openPositions, trades, stats, equityCurve };
}


interface AiCallConfidence {
  final?: string;
  recheck?: { confidence?: number; provider?: string } | null;
  lock?: { confidence?: number; provider?: string } | null;
}

/**
 * AI confidence calibration of closed trades: for each confidence bucket, the win rate the
 * calls actually produced. A well-calibrated desk wins about as often as the AI claimed.
 * Owner desk by default; pass a member user id for that member's own trades (the AI call on
 * a signal is shared, the trades are private per desk).
 */
export async function loadCalibration(env: Env, userId?: string): Promise<CalibrationBucket[] | null> {
  const table = userId ? 'member_positions' : 'positions';
  const sql = `SELECT s.ai_call AS ai_call, p.realized_pnl AS pnl, p.risk_amount AS risk FROM ${table} p
    JOIN signals s ON s.id = p.signal_id
    WHERE p.status = 'closed' AND s.ai_call IS NOT NULL ${userId ? 'AND p.user_id = ?' : ''}`;
  const stmt = env.DB.prepare(sql);
  const rows = await (userId ? stmt.bind(userId) : stmt).all<Record<string, unknown>>();
  const buckets = new Map<number, { calls: number; wins: number; rs: number[]; total: number }>();
  for (const r of rows.results ?? []) {
    let call: AiCallConfidence | null = null;
    try {
      call = JSON.parse(String(r.ai_call)) as AiCallConfidence;
    } catch {
      continue;
    }
    // The rule fallback is not an AI confidence: its trades are counted under "Opened by" in
    // the Performance section instead, so this table stays about the AI's own calls.
    if (call?.recheck?.provider === 'heuristic' || call?.lock?.provider === 'heuristic') continue;
    // Only calls the AI actually approved: a signal the AI skipped and the owner opened anyway
    // ("Open it anyway") shares its signal_id, but its result is not the AI's call.
    if (call?.final !== 'execute') continue;
    const raw = Number(call?.recheck?.confidence ?? call?.lock?.confidence);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const pct = raw <= 1 ? raw * 100 : raw;
    const edge = Math.max(0, Math.min(90, Math.floor(pct / 10) * 10));
    const g = buckets.get(edge) ?? { calls: 0, wins: 0, rs: [], total: 0 };
    const pnl = Number(r.pnl ?? 0);
    const risk = Number(r.risk ?? 0);
    g.calls += 1;
    if (pnl > 0) g.wins += 1;
    g.total += pnl;
    if (risk > 0) g.rs.push(pnl / risk);
    buckets.set(edge, g);
  }
  if (buckets.size === 0) return null;
  return [...buckets.entries()]
    .map(([edge, g]) => ({
      bucket: edge >= 90 ? '90-100%' : `${edge}-${edge + 9}%`,
      calls: g.calls,
      wins: g.wins,
      winRatePct: round((g.wins / g.calls) * 100, 1),
      avgR: g.rs.length > 0 ? round(g.rs.reduce((a, b) => a + b, 0) / g.rs.length, 2) : null,
      totalUsd: round(g.total, 2),
    }))
    .sort((a, b) => b.calls - a.calls);
}

export async function buildState(env: Env): Promise<AppState> {
  await ensureSchema(env.DB);
  const now = new Date().toISOString();
  const settings = await loadSettings(env);
  const mode = settings.mode;

  const signalRows = (
    await env.DB.prepare(
      `SELECT ${SIGNAL_POST_COLUMNS}
       FROM signals s JOIN posts p ON p.uid = s.uid ORDER BY p.posted_at DESC, s.id DESC LIMIT 80`,
    ).all<Record<string, unknown>>()
  ).results;
  const signals = signalRows.map(signalWithPost);

  // Message watch: newest edits, deletions and restores of channel posts.
  const changes = (await env.DB.prepare(`SELECT * FROM post_changes ORDER BY id DESC LIMIT 40`).all<Record<string, unknown>>()).results.map(mapPostChange);

  const allModePositions = (await env.DB.prepare(`SELECT * FROM positions WHERE mode = ? ORDER BY id DESC`).bind(mode).all<Record<string, unknown>>()).results.map(mapPosition);
  const { openPositions, trades, stats, equityCurve } = buildLedger(allModePositions, settings);

  const eventRows = (
    await env.DB.prepare(
      `SELECT * FROM events WHERE position_id IN (SELECT id FROM positions WHERE mode = ? ORDER BY id DESC LIMIT 150) ORDER BY id DESC LIMIT 600`,
    )
      .bind(mode)
      .all<Record<string, unknown>>()
  ).results.map(mapEvent);
  const events: Record<number, typeof eventRows> = {};
  for (const ev of eventRows) {
    const list = (events[ev.position_id] ??= []);
    if (list.length < 10) list.push(ev);
  }
  for (const k of Object.keys(events)) events[Number(k)].reverse();

  const logRows = (await env.DB.prepare(`SELECT * FROM live_log ORDER BY id DESC LIMIT 12`).all<Record<string, unknown>>()).results.map(mapLog);

  // Channels: the stored list (Settings → Channels, seeded on first use) with last poll status.
  const configured = await loadChannels(env, settings);
  const signalCounts = (await env.DB.prepare(`SELECT channel, COUNT(*) AS n FROM signals GROUP BY channel`).all<{ channel: string; n: number }>()).results;
  // Deleted = stored posts currently flagged deleted (a restored post drops out); edited = edit events (all time).
  const deletedCounts = (
    await env.DB.prepare(`SELECT channel, COUNT(*) AS n FROM posts WHERE deleted_at IS NOT NULL GROUP BY channel`).all<{ channel: string; n: number }>()
  ).results;
  const editedCounts = (
    await env.DB.prepare(`SELECT channel, COUNT(*) AS n FROM post_changes WHERE kind = 'edited' GROUP BY channel`).all<{ channel: string; n: number }>()
  ).results;
  type ChannelPollMeta = { at: number; ok: boolean; error: string; newPosts: number; deleted?: number; watchError?: string };
  // New single-row poll result first; fall back to the older separate keys on a database that has not polled since the upgrade.
  const pollResult = await getJsonMeta<{ at: number; ok: boolean; error: string; newPosts: number; channels?: Record<string, ChannelPollMeta> }>(env, 'last_poll_result');
  const channels: ChannelStatus[] = [];
  for (const ch of configured) {
    const poll = pollResult?.channels
      ? pollResult.channels[ch.handle] ?? null
      : await getJsonMeta<ChannelPollMeta>(env, `channel_poll:${ch.handle}`);
    const deletedNow = deletedCounts.find((r) => r.channel === ch.handle);
    const editedEver = editedCounts.find((r) => r.channel === ch.handle);
    channels.push({
      handle: ch.handle,
      name: ch.name,
      enabled: ch.enabled,
      last_poll_at: poll?.at ? new Date(poll.at).toISOString() : null,
      last_poll_ok: poll ? !!poll.ok : null,
      last_poll_error: poll?.error || null,
      last_poll_new_posts: poll ? Number(poll.newPosts ?? 0) : null,
      last_poll_deleted: poll ? Number(poll.deleted ?? 0) : null,
      last_watch_error: poll?.watchError || null,
      bootstrapped_at: await getMeta(env, `bootstrapped_at:${ch.handle}`),
      signal_count: Number(signalCounts.find((r) => r.channel === ch.handle)?.n ?? 0),
      deleted_count: Number(deletedNow?.n ?? 0),
      edited_count: Number(editedEver?.n ?? 0),
    });
  }
  const primaryHandle = (channels.find((c) => c.enabled) ?? channels[0])?.handle ?? '';

  const legacyPoll = pollResult ? null : await getJsonMeta<{ at: number }>(env, 'last_poll');
  const lastPollAtMs = pollResult?.at ?? legacyPoll?.at ?? null;
  const legacyOk = pollResult ? null : await getMeta(env, 'last_poll_ok');
  const posCheck = await getJsonMeta<{ at?: string; error?: string }>(env, 'last_position_check');
  const lastPositionCheckError = posCheck ? posCheck.error || null : (await getMeta(env, 'last_position_check_error')) || null;
  const cronResult = await getJsonMeta<{ at: number; ok: boolean; newPosts: number; positionsChecked?: number; errors: string[] }>(env, 'last_cron');
  // Quiet background checks are not saved one by one, so the last scheduler ping can be the newer check.
  const savedCheckAt = posCheck?.at ?? (await getMeta(env, 'last_position_check_at')) ?? null;
  const cronCheckAt = cronResult?.at && Number(cronResult.positionsChecked) > 0 ? new Date(cronResult.at).toISOString() : null;
  const lastPositionCheckAt = savedCheckAt && cronCheckAt ? (cronCheckAt > savedCheckAt ? cronCheckAt : savedCheckAt) : savedCheckAt ?? cronCheckAt;
  const sync: SyncStatus = {
    last_poll_at: lastPollAtMs ? new Date(lastPollAtMs).toISOString() : null,
    last_poll_ok: pollResult ? !!pollResult.ok : legacyOk === null ? null : legacyOk === '1',
    last_poll_error: pollResult ? pollResult.error || null : (await getMeta(env, 'last_poll_error')) || null,
    last_poll_new_posts: pollResult ? Number(pollResult.newPosts ?? 0) : Number((await getMeta(env, 'last_poll_new_posts')) ?? 0),
    last_position_check_at: lastPositionCheckAt,
    last_position_check_error: lastPositionCheckError,
    poll_interval_sec: Math.round(pollIntervalMs(env, settings) / 1000),
    price_source: getExchangeInfo(env).venue === 'bybit' ? 'Kraken public market for paper, Bybit perpetual market for live' : 'Kraken public cash market (spot)',
    channel: primaryHandle,
    bootstrapped_at: (channels.find((c) => c.handle === primaryHandle)?.bootstrapped_at ?? null) || (await getMeta(env, 'bootstrapped_at')),
    background: {
      configured: cronKeyConfigured([env.CRON_KEY, env.CRON_KEY_2]),
      last_ping_at: cronResult?.at ? new Date(cronResult.at).toISOString() : null,
      last_ok: cronResult ? !!cronResult.ok : null,
      last_new_posts: cronResult && typeof cronResult.newPosts === 'number' ? cronResult.newPosts : null,
      last_error: cronResult?.errors && cronResult.errors.length > 0 ? cronResult.errors.join(' | ').slice(0, 300) : null,
    },
  };

  const freePaperCash = await paperCash(env, settings);
  const terminals = await buildTerminalStatuses(env);
  const tools = await buildToolStatuses(env);
  const bots = await loadBots(env, OWNER_ID);
  const botRuns = await loadBotRuns(env, OWNER_ID);
  const analytics = await loadAnalytics(env);
  const backups = await buildBackupStatus(env);

  let exchange = getExchangeInfo(env);
  if (exchange.configured) {
    const read = await loadLiveCash(env, 20_000);
    if (read.ok) exchange = { ...exchange, cash: { ...read.cash, total: totalCash(read.cash), at: read.at } };
    else exchange = { ...exchange, cashError: read.error };
  }

  return {
    now,
    viewer: { role: 'owner', name: 'Owner' },
    people: await buildPeople(env),
    locked: false,
    needsToken: false,
    liveAvailable: !!env.OWNER_TOKEN,
    settings,
    account: { equity: stats.equity, startingEquity: settings.starting_equity, freePaperCash: round(freePaperCash, 4) },
    stats,
    equityCurve,
    signals,
    positions: openPositions,
    trades,
    events,
    exchange,
    ai: getAiStatus(env, await keylessAiProblems(env), await loadCustomModels(env)),
    sync,
    channels,
    terminals,
    tools,
    bots,
    botRuns,
    analytics,
    backups,
    changes,
    liveLog: logRows,
    alerts: await loadAlerts(env, OWNER_ID),
    board: await loadBoard(env, OWNER_ID),
    calibration: await loadCalibration(env),
    shadow: await loadShadowBook(env, settings),
    agent: true,
    asked_agent: true,
    keys: await userKeysStatus(env, OWNER_ID),
  };
}

const REGION_FLAG_TTL_MS = 6 * 60 * 60 * 1000;

/** A region block is remembered for 6 hours, then the provider is retried once in case it changed. */
export function regionFlagActive(flag: { at?: number } | null, now = Date.now()): boolean {
  return !!flag && typeof flag.at === 'number' && Number.isFinite(flag.at) && now - flag.at < REGION_FLAG_TTL_MS;
}

/** Why each keyless provider is unusable right now, from the last failures stored in meta. */
export async function keylessAiProblems(env: Env): Promise<KeylessAiProblems> {
  const now = Date.now();
  const problems: KeylessAiProblems = {};
  if (regionFlagActive(await getJsonMeta<{ at: number }>(env, 'ai_kilo_region'), now)) {
    problems.kilo = 'region';
  } else {
    const kiloTemp = await getJsonMeta<{ until: number }>(env, 'ai_kilo_backoff');
    if (kiloTemp && kiloTemp.until > now) problems.kilo = 'rate_limited';
  }
  if (regionFlagActive(await getJsonMeta<{ at: number }>(env, 'ai_poll_region'), now)) {
    problems.pollinations = 'region';
  } else {
    const pollBackoff = await getJsonMeta<{ until: number }>(env, 'ai_poll_backoff');
    if (pollBackoff && pollBackoff.until > now) problems.pollinations = 'rate_limited';
  }
  return problems;
}
