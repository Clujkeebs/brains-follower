// Custom rule bots: watch one coin, open a leveraged long or short when the rule fires.
// A bot never holds a position itself: the trade goes through openManualTrade, so every
// check of the normal trade ticket applies (cash, leverage, stop, live mode and keys).
//
// Every query is scoped by user_id. The owner's bots use OWNER_ID (@owner).

import type { BotRun, BotStatus } from '../../lib/types';
import {
  MAX_BOTS_MEMBER,
  MAX_BOTS_OWNER,
  describeBotTrigger,
  parseBotInput,
  type BotFields,
  type BotInput,
} from '../../config/bots';
import { round } from '../../lib/engine';
import type { Env } from '../env';
import { loadSettings, safeJson } from '../db';
import { isPerpVenue, venueLabel } from '../exchange/registry';
import { makePriceContext, summarizeMarket, type PriceContext } from '../prices';
import { OWNER_ID } from './alerts';
import { ActionError } from './common';
import { hasUserExchange } from './keys';
import { notifyTools } from './tools';
import { openManualTrade } from './trade';

const TRIGGERS = ['price_below', 'price_above', 'drop_24h', 'rise_24h'] as const;
const STATUSES = ['triggered', 'waiting', 'skipped', 'error'] as const;

const mapBot = (r: Record<string, unknown>): BotStatus => ({
  id: Number(r.id),
  name: String(r.name ?? ''),
  coin: String(r.coin ?? ''),
  side: r.side === 'short' ? 'short' : 'long',
  trigger: (TRIGGERS as readonly string[]).includes(String(r.trigger)) ? (String(r.trigger) as BotStatus['trigger']) : 'price_below',
  trigger_price: r.trigger_price === null || r.trigger_price === undefined ? null : Number(r.trigger_price),
  trigger_pct: r.trigger_pct === null || r.trigger_pct === undefined ? null : Number(r.trigger_pct),
  amount: r.amount === null || r.amount === undefined ? null : Number(r.amount),
  leverage: Number(r.leverage ?? 0),
  stop_pct: Number(r.stop_pct ?? 0),
  tp_pct: Number(r.tp_pct ?? 0),
  cooldown_minutes: Number(r.cooldown_minutes ?? 60),
  one_shot: !!Number(r.one_shot),
  enabled: !!Number(r.enabled),
  last_status: (STATUSES as readonly string[]).includes(String(r.last_status)) ? (String(r.last_status) as BotStatus['last_status']) : '',
  last_note: (r.last_note as string | null) ?? null,
  last_attempt_at: (r.last_attempt_at as string | null) ?? null,
  last_trade_at: (r.last_trade_at as string | null) ?? null,
  trades_count: Number(r.trades_count ?? 0),
  created_at: String(r.created_at ?? ''),
  updated_at: String(r.updated_at ?? ''),
});

const fieldsOf = (bot: BotStatus): BotFields => ({
  name: bot.name,
  coin: bot.coin,
  side: bot.side,
  trigger: bot.trigger,
  trigger_price: bot.trigger_price,
  trigger_pct: bot.trigger_pct,
  amount: bot.amount,
  leverage: bot.leverage,
  stop_pct: bot.stop_pct,
  tp_pct: bot.tp_pct,
  cooldown_minutes: bot.cooldown_minutes,
  one_shot: bot.one_shot,
  enabled: bot.enabled,
});

function parseOrThrow(input: BotInput, existing?: BotFields): BotFields {
  try {
    return parseBotInput(input, existing);
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : String(e), 400);
  }
}

export async function loadBots(env: Env, userId: string): Promise<BotStatus[]> {
  const rows = (await env.DB.prepare(`SELECT * FROM bots WHERE user_id = ? ORDER BY id DESC LIMIT 50`).bind(userId).all<Record<string, unknown>>()).results ?? [];
  return rows.map(mapBot);
}

export async function loadBotRuns(env: Env, userId: string, limit = 30): Promise<BotRun[]> {
  const rows = (
    await env.DB.prepare(`SELECT * FROM bot_runs WHERE user_id = ? ORDER BY id DESC LIMIT ?`).bind(userId, Math.max(1, Math.min(100, Math.floor(limit)))).all<Record<string, unknown>>()
  ).results ?? [];
  return rows.map((r) => ({
    id: Number(r.id),
    bot_id: Number(r.bot_id),
    at: String(r.at),
    ok: !!Number(r.ok),
    message: String(r.message ?? ''),
    trade_id: r.trade_id === null || r.trade_id === undefined ? null : Number(r.trade_id),
  }));
}

async function getBot(env: Env, userId: string, rawId: unknown): Promise<BotStatus> {
  const id = Number(rawId) || 0;
  const raw = await env.DB.prepare(`SELECT * FROM bots WHERE id = ? AND user_id = ?`).bind(id, userId).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Bot not found', 404);
  return mapBot(raw);
}

// ---------------------------------------------------------------------------
// CRUD (API actions)
// ---------------------------------------------------------------------------

export interface BotActionResult {
  ok: boolean;
  message: string;
  id?: number;
}

/** One API action on a desk's bots. Throws ActionError (400/403/404) for bad input. */
export async function botsAction(env: Env, userId: string, body: Record<string, unknown>): Promise<BotActionResult> {
  const action = String(body.action || '');
  const now = new Date().toISOString();

  if (action === 'create') {
    const f = parseOrThrow(body);
    const cap = userId === OWNER_ID ? MAX_BOTS_OWNER : MAX_BOTS_MEMBER;
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM bots WHERE user_id = ?`).bind(userId).first<{ n: number }>();
    if (Number(row?.n ?? 0) >= cap) throw new ActionError(`You can keep ${cap} bots. Remove one first.`);
    const res = await env.DB.prepare(
      `INSERT INTO bots (user_id, name, coin, side, trigger, trigger_price, trigger_pct, amount, leverage, stop_pct, tp_pct, cooldown_minutes, one_shot, enabled, last_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    )
      .bind(userId, f.name, f.coin, f.side, f.trigger, f.trigger_price, f.trigger_pct, f.amount, f.leverage, f.stop_pct, f.tp_pct, f.cooldown_minutes, f.one_shot ? 1 : 0, f.enabled ? 1 : 0, now, now)
      .run();
    return { ok: true, id: Number(res.meta?.last_row_id ?? 0), message: `Bot "${f.name}" created.` };
  }

  if (action === 'update') {
    const existing = await getBot(env, userId, body.id);
    const f = parseOrThrow(body, fieldsOf(existing));
    await env.DB.prepare(
      `UPDATE bots SET name = ?, coin = ?, side = ?, trigger = ?, trigger_price = ?, trigger_pct = ?, amount = ?, leverage = ?, stop_pct = ?, tp_pct = ?, cooldown_minutes = ?, one_shot = ?, enabled = ?, last_status = '', last_note = NULL, updated_at = ? WHERE id = ? AND user_id = ?`,
    )
      .bind(f.name, f.coin, f.side, f.trigger, f.trigger_price, f.trigger_pct, f.amount, f.leverage, f.stop_pct, f.tp_pct, f.cooldown_minutes, f.one_shot ? 1 : 0, f.enabled ? 1 : 0, now, existing.id, userId)
      .run();
    return { ok: true, id: existing.id, message: `Bot "${f.name}" saved.` };
  }

  if (action === 'delete') {
    const existing = await getBot(env, userId, body.id);
    await env.DB.prepare(`DELETE FROM bots WHERE id = ? AND user_id = ?`).bind(existing.id, userId).run();
    await env.DB.prepare(`DELETE FROM bot_runs WHERE bot_id = ? AND user_id = ?`).bind(existing.id, userId).run();
    return { ok: true, message: `Bot "${existing.name}" deleted.` };
  }

  if (action === 'toggle') {
    if (typeof body.enabled !== 'boolean') throw new ActionError('Send enabled: true or false');
    const existing = await getBot(env, userId, body.id);
    await env.DB.prepare(`UPDATE bots SET enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(body.enabled ? 1 : 0, now, existing.id, userId).run();
    return { ok: true, id: existing.id, message: `Bot "${existing.name}" ${body.enabled ? 'started' : 'paused'}.` };
  }

  if (action === 'run') {
    const bot = await getBot(env, userId, body.id);
    if (!bot.enabled) throw new ActionError('Start the bot first, then run it.');
    const r = await runBotNow(env, userId, bot);
    if (r.status === 'waiting') return { ok: true, id: bot.id, message: `Not triggered. ${r.message}` };
    return { ok: r.ok, id: bot.id, message: r.message };
  }

  throw new ActionError('Send {"action":"create"|"update"|"delete"|"toggle"|"run", ...}', 400);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function evaluateTrigger(bot: BotStatus, price: number, change24hPct: number | null): { triggered: boolean; detail: string } {
  switch (bot.trigger) {
    case 'price_below': {
      const t = Number(bot.trigger_price);
      return { triggered: price <= t, detail: `price ${price} vs trigger ${t}` };
    }
    case 'price_above': {
      const t = Number(bot.trigger_price);
      return { triggered: price >= t, detail: `price ${price} vs trigger ${t}` };
    }
    case 'drop_24h': {
      const p = Number(bot.trigger_pct);
      if (change24hPct === null) return { triggered: false, detail: '24h change is not available' };
      return { triggered: change24hPct <= -p, detail: `24h change ${change24hPct}% vs -${p}%` };
    }
    case 'rise_24h': {
      const p = Number(bot.trigger_pct);
      if (change24hPct === null) return { triggered: false, detail: '24h change is not available' };
      return { triggered: change24hPct >= p, detail: `24h change ${change24hPct}% vs +${p}%` };
    }
  }
}

export interface BotRunResult {
  ok: boolean;
  status: 'triggered' | 'waiting' | 'skipped' | 'error';
  message: string;
  tradeId?: number;
}

/**
 * Check one bot once. When the rule fires, try to open the trade through the normal
 * trade desk. Cooldown (from the last triggered attempt) stops repeat trades; `force`
 * skips the cooldown for a manual "Run now".
 */
export async function runBot(env: Env, userId: string, bot: BotStatus, ctx: PriceContext, nowMs: number, opts: { force?: boolean } = {}): Promise<BotRunResult> {
  const nowIso = new Date(nowMs).toISOString();
  // Save a waiting/error note only when it changes, so a quiet bot stays cheap in D1 writes.
  const saveNote = async (status: BotStatus['last_status'], note: string): Promise<void> => {
    if (bot.last_status === status && bot.last_note === note) return;
    await env.DB.prepare(`UPDATE bots SET last_status = ?, last_note = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(status, note, nowIso, bot.id, userId).run();
  };
  try {
    // A live perpetual desk (Bybit) watches the venue's own market, the same market the live
    // order will use. Paper and Kraken live watch Kraken public prices.
    let live = false;
    try {
      if (userId === OWNER_ID) {
        live = (await loadSettings(env)).mode === 'live';
      } else {
        const row = await env.DB.prepare(`SELECT settings FROM members WHERE user_id = ? AND status = 'active'`).bind(userId).first<{ settings: string }>();
        const stored = row ? safeJson<{ mode?: string; live_confirmed_trade_only?: boolean; live_enabled_at?: string | null }>(row.settings, {}) : {};
        live = stored.mode === 'live' && stored.live_confirmed_trade_only === true && !!stored.live_enabled_at && (await hasUserExchange(env, userId));
      }
    } catch {
      live = false;
    }
    const livePerp = live && isPerpVenue(env);
    const feedName = livePerp ? venueLabel(env) : 'Kraken';
    const ref = livePerp ? await ctx.resolvePerp(bot.coin) : await ctx.resolve(bot.coin);
    if (!ref) {
      const message = `No ${feedName} market found for ${bot.coin}.`;
      await saveNote('error', message);
      return { ok: false, status: 'error', message };
    }
    const price = await ctx.price(ref);
    if (price === null || !(price > 0)) {
      const message = `Price for ${bot.coin} is not available right now.`;
      await saveNote('error', message);
      return { ok: false, status: 'error', message };
    }
    let change24hPct: number | null = null;
    if (bot.trigger === 'drop_24h' || bot.trigger === 'rise_24h') {
      const hourly = await ctx.hourly(ref, 30);
      change24hPct = summarizeMarket(hourly, price)?.change24hPct ?? null;
    }
    const lastAttempt = bot.last_attempt_at ? Date.parse(bot.last_attempt_at) : NaN;
    const cooldownMs = bot.cooldown_minutes * 60_000;
    if (!opts.force && Number.isFinite(lastAttempt) && nowMs - lastAttempt < cooldownMs) {
      const until = new Date(lastAttempt + cooldownMs).toISOString();
      return { ok: true, status: 'waiting', message: `Cooldown until ${until}.` };
    }
    const ev = evaluateTrigger(bot, price, change24hPct);
    if (!ev.triggered) {
      const stable = `Waiting: ${describeBotTrigger(bot)}.`;
      await saveNote('waiting', stable);
      return { ok: true, status: 'waiting', message: `Waiting: ${describeBotTrigger(bot)} (${ev.detail}).` };
    }

    // One attempt at a time: claim the bot only when its last attempt is at least 10 seconds old
    // (or never). A double click on Run now or a run that overlaps the background sync cannot trade twice.
    const claimBefore = new Date(nowMs - 10_000).toISOString();
    const claim = await env.DB.prepare(`UPDATE bots SET last_attempt_at = ? WHERE id = ? AND user_id = ? AND (last_attempt_at IS NULL OR last_attempt_at < ?)`)
      .bind(nowIso, bot.id, userId, claimBefore)
      .run();
    if (Number(claim.meta?.changes ?? 0) !== 1) return { ok: false, status: 'skipped', message: 'This bot is running now. Try again in a moment.' };

    // The rule fired: build the ticket from the current price. The ticket runs its own checks
    // (cash, stop side, leverage cap, live mode and keys), so a bad setup never trades.
    const long = bot.side === 'long';
    const stop = round(price * (1 + (long ? -1 : 1) * (bot.stop_pct / 100)), 8);
    const tp = round(price * (1 + (long ? 1 : -1) * (bot.tp_pct / 100)), 8);
    const body: Record<string, unknown> = { coin: bot.coin, side: long ? 'buy' : 'sell', order_type: 'market', stop_loss: stop, take_profits: [tp] };
    if (bot.amount !== null) body.amount = bot.amount;
    if (bot.leverage > 0) body.leverage = bot.leverage;

    let ok = false;
    let status: BotRunResult['status'] = 'error';
    let tradeId: number | null = null;
    let message: string;
    try {
      const res = await openManualTrade(env, userId, body);
      ok = true;
      status = 'triggered';
      tradeId = res.id;
      message = `Triggered: ${ev.detail}. Trade #${res.id}: ${res.message}`.slice(0, 300);
    } catch (e) {
      status = e instanceof ActionError ? 'skipped' : 'error';
      const reason = e instanceof Error ? e.message : String(e);
      message = `Triggered: ${ev.detail}. No trade: ${reason}`.slice(0, 300);
    }

    const disable = ok && bot.one_shot;
    await env.DB.prepare(
      `UPDATE bots SET last_status = ?, last_note = ?, last_attempt_at = ?, last_trade_at = ?, trades_count = trades_count + ?, enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
    )
      .bind(status, message, nowIso, ok ? nowIso : bot.last_trade_at, ok ? 1 : 0, disable ? 0 : bot.enabled ? 1 : 0, nowIso, bot.id, userId)
      .run();
    await env.DB.prepare(`INSERT INTO bot_runs (bot_id, user_id, at, ok, message, trade_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(bot.id, userId, nowIso, ok ? 1 : 0, message, tradeId)
      .run();
    if (ok && userId === OWNER_ID) {
      await notifyTools(env, 'bot_trade', { bot_id: bot.id, bot: bot.name, coin: bot.coin, side: bot.side, trade_id: tradeId, message }, `Bot "${bot.name}" ${bot.side} ${bot.coin}: ${message}`);
    }
    return { ok, status, message, tradeId: tradeId ?? undefined };
  } catch (e) {
    const message = `Bot check failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
    await saveNote('error', message).catch(() => undefined);
    return { ok: false, status: 'error', message };
  }
}

/**
 * Run every enabled bot of the owner desk and of active members.
 * Called by the background sync after position checks and price alerts.
 */
export async function runBots(env: Env): Promise<{ checked: number; triggered: number; errors: string[] }> {
  const rows =
    (
      await env.DB.prepare(
        `SELECT b.* FROM bots b WHERE b.enabled = 1
         AND (b.user_id = ? OR EXISTS (SELECT 1 FROM members m WHERE m.user_id = b.user_id AND m.status = 'active'))
         ORDER BY COALESCE(b.last_attempt_at, '') ASC, b.id ASC LIMIT 100`,
      )
        .bind(OWNER_ID)
        .all<Record<string, unknown>>()
    ).results ?? [];
  if (rows.length === 0) return { checked: 0, triggered: 0, errors: [] };
  const ctx = makePriceContext(env);
  const now = Date.now();
  let triggered = 0;
  const errors: string[] = [];
  for (const row of rows) {
    const bot = mapBot(row);
    const userId = String(row.user_id ?? '');
    if (!userId) continue;
    try {
      const r = await runBot(env, userId, bot, ctx, now);
      if (r.status === 'triggered') triggered++;
      // Trade attempts that fail are worth showing; a repeated price lookup error is not.
      else if (r.message.startsWith('Triggered')) errors.push(`#${bot.id} ${bot.name}: ${r.message}`);
    } catch (e) {
      errors.push(`#${bot.id} ${bot.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { checked: rows.length, triggered, errors };
}

/** Manual "Run now": check the trigger and trade now, without the cooldown. */
export async function runBotNow(env: Env, userId: string, bot: BotStatus): Promise<BotRunResult> {
  return runBot(env, userId, bot, makePriceContext(env), Date.now(), { force: true });
}
