// Member desks: private paper accounts for people who signed up.
//
// Members share the owner's public Telegram channels, their parsed signals and one AI decision
// per signal. Everything else is their own. Every query here is scoped by user_id, which comes
// from the verified sign-in and never from the request. Nothing here can place a real order.

import { allocateTakeProfits, round, sizePosition } from '../../lib/engine';
import type { AppState, Direction, PositionRow, Settings, SignalRow, TradeEvent } from '../../lib/types';
import type { D1PreparedStatement, Env } from '../env';
import { getAiStatus, loadCustomModels } from '../ai';
import { cronKeyConfigured } from '../auth';
import { getJsonMeta, getMeta, loadSettings, mapPosition, mapPostChange, mapSignal, safeJson } from '../db';
import { makePriceContext, type MarketRef, type PriceContext } from '../prices';
import { loadAlerts } from './alerts';
import { loadBoard } from './board';
import { loadChannels } from './channels';
import { ActionError } from './common';
import { aiCallShort, aiCallSummary, runEntryCall } from './exec';
import { agentOn, mapMember, type Member } from './people';
import { evaluatePosition, planClose, planEdit, type LogEntry } from './positions';
import { buildLedger, keylessAiProblems, parsePracticeBalance, patchSettings, signalWithPost, SIGNAL_POST_COLUMNS } from './state';
import { pollIntervalMs } from './sync';

/** Terminal feeds are the owner's own connections. Members only see public Telegram channels. */
const PUBLIC_ONLY = `s.channel NOT LIKE 'terminal:%'`;
/** An unchanged member trade is saved this often. Kraken keeps 12 hours of 1-minute candles, so none are missed. */
export const MEMBER_SAVE_MS = 6 * 60 * 60_000;
const MAX_LOG = 20;
const BATCH = 40;

/** Settings a member may change. Everything else in a request is ignored. */
const MEMBER_FIELDS = [
  'follow_new',
  'tp_weights',
  'starting_equity',
  'fee_pct',
  'position_size_pct',
  'risk_cap_pct',
  'min_ai_confidence_pct',
  'min_reward_risk',
  'max_open_positions',
  'max_trades_per_day',
] as const;

async function runBatches(env: Env, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += BATCH) await env.DB.batch(statements.slice(i, i + BATCH));
}

const addLog = (raw: unknown, entries: LogEntry[]) => JSON.stringify([...safeJson<LogEntry[]>(raw as string, []), ...entries].slice(-MAX_LOG));

function outcomeStatement(env: Env, userId: string, signalId: number, status: string, note: string | null): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO member_signals (user_id, signal_id, status, note) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, signal_id) DO UPDATE SET status = excluded.status, note = excluded.note`,
  ).bind(userId, signalId, status, note);
}

// ---------------------------------------------------------------------------
// Opening trades
// ---------------------------------------------------------------------------

type EntryPlan = { ok: true; statement: D1PreparedStatement } | { ok: false; status: string; note: string };

function planEntry(env: Env, userId: string, settings: Settings, sig: SignalRow, ref: MarketRef, price: number, cash: number, how: { ai?: { provider: string; model: string | null; note: string } }): EntryPlan {
  const no = (status: string, note: string): EntryPlan => ({ ok: false, status, note });
  const stopLoss = sig.stop_loss as number;
  if (!(cash > 0)) return no('skipped_no_cash', 'No free practice cash. Close a trade first.');
  const size = sizePosition({ cash, entryPrice: price, stopLoss, direction: 'long', feePct: settings.fee_pct, positionSizePct: settings.position_size_pct, riskCapPct: settings.risk_cap_pct });
  if (!size.ok) return no('skipped_invalid', size.reason || 'The trade size could not be worked out');
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) return no('skipped_invalid', `The trade would be smaller than Kraken allows for ${sig.pair}.`);
  const targets = sig.take_profits.filter((tp) => tp > price);
  if (targets.length === 0) return no('skipped_invalid', 'The price is already past every target.');
  if (how.ai && (settings.min_reward_risk ?? 0) > 0 && (targets[0] - price) / (price - stopLoss) < (settings.min_reward_risk ?? 0))
    return no('skipped_invalid', `Your rule: the reward is below ${settings.min_reward_risk} times the risk.`);

  const now = new Date().toISOString();
  const allocations = allocateTakeProfits(targets.length, settings.tp_weights);
  const tps = targets.map((tp, i) => ({ price: tp, allocation: allocations[i], hitAt: null, hitPrice: null }));
  const fee = round(-size.entryFee, 8);
  const log: LogEntry[] = [
    { ts: now, type: 'opened', price, qty: size.qty, pnl: fee, message: `${how.ai ? '' : 'You approved this trade. '}Bought ${sig.pair} at ${price} with $${round(size.notional, 2)} of practice money.` },
  ];
  // The NOT EXISTS part stops a double click from opening the same trade twice.
  const statement = env.DB.prepare(
    `INSERT INTO member_positions (user_id, log, mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, filled_at, last_checked_at, ai_provider, ai_model, note, created_at, updated_at)
     SELECT ?, ?, 'paper', ?, ?, ?, ?, ?, ?, 'long', 'open', 'market', ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM member_positions WHERE user_id = ? AND signal_id = ? AND status = 'open')`,
  ).bind(
    userId, JSON.stringify(log), sig.id, sig.message_id, sig.channel, sig.pair, ref.symbol, ref.source,
    price, stopLoss, stopLoss, JSON.stringify(tps), size.qty, size.qty, size.notional, size.margin,
    round(size.qty * (price - stopLoss), 8), fee, size.entryFee, price, now, now,
    how.ai?.provider ?? null, how.ai?.model ?? null, how.ai?.note ?? null, now, now,
    userId, sig.id,
  );
  return { ok: true, statement };
}

const tradable = (sig: SignalRow) => sig.kind === 'signal' && sig.pair !== null && sig.stop_loss !== null && sig.take_profits.length > 0 && (sig.entry_type !== null || sig.entry !== null);

/** SQL for one member's free practice cash and open trades. */
const ACCOUNT_COLUMNS = `
  (SELECT COALESCE(SUM(realized_pnl), 0) FROM member_positions p WHERE p.user_id = m.user_id AND p.status IN ('open', 'closed')) AS pnl,
  (SELECT COALESCE(SUM(entry_price * qty), 0) FROM member_positions p WHERE p.user_id = m.user_id AND p.status = 'open') AS tied`;

const freeCash = (settings: Settings, row: Record<string, unknown>) => Math.max(0, round(settings.starting_equity + Number(row.pnl ?? 0) - Number(row.tied ?? 0), 8));

/**
 * One new clean signal, for every member who trades automatically. The AI is asked once, with
 * neutral facts and none of the owner's trades or rules, and each member's own limits decide the rest.
 */
export async function followForMembers(env: Env, sig: SignalRow, post: { text: string; postedAt: string }, ctx: PriceContext): Promise<void> {
  if (!tradable(sig) || sig.needs_review || sig.direction !== 'long' || sig.channel.startsWith('terminal:')) return;
  if (await env.DB.prepare(`SELECT signal_id FROM shared_calls WHERE signal_id = ?`).bind(sig.id).first()) return;
  const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const rows = (
    await env.DB.prepare(
      `SELECT m.*, ${ACCOUNT_COLUMNS},
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.status = 'open') AS open_n,
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.created_at >= ?) AS day_n,
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.status = 'open' AND p.pair = ? AND ABS(p.stop_loss - ?) < 0.000000000001) AS dup_n
       FROM members m
       WHERE m.status = 'active' AND m.joined_at <= ?
         AND NOT EXISTS (SELECT 1 FROM member_signals ms WHERE ms.user_id = m.user_id AND ms.signal_id = ?)`,
    )
      .bind(dayStart, sig.pair, sig.stop_loss, post.postedAt, sig.id)
      .all<Record<string, unknown>>()
  ).results;
  const members = rows.map((row) => ({ row, ...mapMember(env, row) })).filter((m) => m.settings.follow_new);
  if (members.length === 0) return;

  const share = (status: string, note: string | null, call: unknown = null) =>
    env.DB.prepare(`INSERT OR REPLACE INTO shared_calls (signal_id, status, note, ai_call) VALUES (?, ?, ?, ?)`).bind(sig.id, status, note, call ? JSON.stringify(call) : null);

  const ref = await ctx.resolve(sig.pair as string);
  const first = ref ? await ctx.price(ref) : null;
  if (!ref || first === null) return void (await share('skipped_no_price', `No Kraken price for ${sig.pair}. No trade was opened.`).run());
  const stopLoss = sig.stop_loss as number;
  const targets = sig.take_profits.filter((tp) => tp > first);
  if (stopLoss >= first || targets.length === 0) return void (await share('skipped_invalid', 'The price is already past the stop or every target.').run());

  const neutral = members[0].settings;
  const call = await runEntryCall(env, {
    sig,
    postText: post.text,
    mode: 'paper',
    settings: { ...neutral, position_size_pct: 35 },
    ref,
    price: first,
    stopLoss,
    takeProfits: targets,
    droppedTakeProfits: sig.take_profits.length - targets.length,
    freeCash: 1000,
    notional: 350,
    qty: 350 / first,
    openPositions: [],
    ownerRules: null,
  });
  if (call.final !== 'execute') return void (await share(call.lock === null ? 'ai_unavailable' : 'ai_skipped', aiCallSummary(call), call).run());
  const price = call.recheck_price;
  if (price === null || !(price > stopLoss)) return void (await share('skipped_invalid', 'The price moved past the stop during the check.', call).run());

  const pass = call.recheck ?? call.lock;
  const sure = Math.round((pass?.confidence ?? 0) * 100);
  const statements: D1PreparedStatement[] = [share('not_followed', 'The AI said buy.', call)];
  for (const m of members) {
    const s = m.settings;
    const skip = (status: string, note: string) => statements.push(outcomeStatement(env, m.user_id, sig.id, status, note));
    if (Number(m.row.dup_n) > 0) skip('skipped_duplicate', 'You already have this trade open.');
    else if (s.max_open_positions && Number(m.row.open_n) >= s.max_open_positions) skip('skipped_invalid', `Your rule: at most ${s.max_open_positions} trades open at once.`);
    else if (s.max_trades_per_day && Number(m.row.day_n) >= s.max_trades_per_day) skip('skipped_invalid', `Your rule: at most ${s.max_trades_per_day} new trades a day.`);
    else if (s.min_ai_confidence_pct && sure < s.min_ai_confidence_pct) skip('ai_skipped', `Your rule: the AI was ${sure}% sure and you ask for ${s.min_ai_confidence_pct}%.`);
    else {
      const plan = planEntry(env, m.user_id, s, sig, ref, price, freeCash(s, m.row), { ai: { provider: pass?.provider ?? 'kilo', model: pass?.model ?? null, note: aiCallShort(call) } });
      if (plan.ok) statements.push(plan.statement, outcomeStatement(env, m.user_id, sig.id, 'followed', null));
      else skip(plan.status, plan.note);
    }
  }
  await runBatches(env, statements);
}

// ---------------------------------------------------------------------------
// Checking open trades
// ---------------------------------------------------------------------------

const UPDATE_AFTER_CHECK = `UPDATE member_positions SET take_profits = ?, qty = ?, realized_pnl = ?, fees = ?, current_price = ?, last_checked_at = ?, updated_at = ?, status = ?, closed_at = ?, close_reason = ?, log = ?
  WHERE id = ? AND status = 'open' AND updated_at = ?`;

/** Check stops and targets of every member trade. Reads each coin's candles once and saves only hits and an hourly mark. */
export async function checkMemberPositions(env: Env): Promise<{ checked: number; error: string }> {
  const rows = (
    await env.DB.prepare(`SELECT p.*, m.settings AS member_settings FROM member_positions p JOIN members m ON m.user_id = p.user_id WHERE p.status = 'open' AND m.status = 'active'`).all<Record<string, unknown>>()
  ).results;
  if (rows.length === 0) return { checked: 0, error: '' };
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const ctx = makePriceContext(env);
  const since = (p: PositionRow) => {
    const filled = Date.parse(p.filled_at ?? p.created_at);
    const last = p.last_checked_at ? Date.parse(p.last_checked_at) : NaN;
    return Math.max(filled, Number.isFinite(last) ? last - 90_000 : 0);
  };
  const bySymbol = new Map<string, Array<{ row: Record<string, unknown>; pos: PositionRow }>>();
  for (const row of rows) {
    const pos = mapPosition(row);
    const key = pos.symbol ?? '';
    bySymbol.set(key, [...(bySymbol.get(key) ?? []), { row, pos }]);
  }
  const statements: D1PreparedStatement[] = [];
  const failed: string[] = [];
  let checked = 0;
  await Promise.all(
    [...bySymbol].map(async ([symbol, list]) => {
      const oldest = Math.min(...list.map((x) => since(x.pos)));
      const ref = await ctx.bySymbol(symbol);
      const candles = ref ? await ctx.klines({ ...ref, pair: list[0].pos.pair }, Math.max(5, Math.ceil((now - oldest) / 60_000) + 5)) : [];
      if (candles.length === 0) return void failed.push(list[0].pos.pair);
      for (const { row, pos } of list) {
        checked++;
        const fee = Number(safeJson<Partial<Settings>>(row.member_settings as string, {}).fee_pct ?? 0.26);
        const r = evaluatePosition(pos, candles, since(pos), fee, now);
        const saved = pos.last_checked_at ? Date.parse(pos.last_checked_at) : 0;
        if (!r.hit && now - saved < MEMBER_SAVE_MS) continue;
        statements.push(
          env.DB.prepare(UPDATE_AFTER_CHECK).bind(
            JSON.stringify(r.state.takeProfits), r.state.qty, round(r.state.realizedPnl, 8), round(r.state.fees, 8), r.currentPrice, nowIso, nowIso,
            r.closed ? 'closed' : 'open', r.closedAt, r.closeReason, addLog(row.log, r.events), pos.id, pos.updated_at,
          ),
        );
      }
    }),
  );
  await runBatches(env, statements);
  return { checked, error: failed.length > 0 ? `No Kraken prices for ${failed.join(', ')} (member trades)` : '' };
}

// ---------------------------------------------------------------------------
// What a member can do
// ---------------------------------------------------------------------------

export async function updateMemberSettings(env: Env, member: Member, body: Record<string, unknown>): Promise<Settings> {
  const patch: Record<string, unknown> = {};
  for (const key of MEMBER_FIELDS) if (body[key] !== undefined) patch[key] = body[key];
  const next = patchSettings(member.settings, patch);
  const stored: Partial<Settings> = { updated_at: new Date().toISOString() };
  for (const key of MEMBER_FIELDS) Object.assign(stored, { [key]: next[key] });
  await env.DB.prepare(`UPDATE members SET settings = ? WHERE user_id = ?`).bind(JSON.stringify(stored), member.user_id).run();
  return next;
}

async function memberSignal(env: Env, id: number): Promise<Record<string, unknown>> {
  const raw = await env.DB.prepare(`SELECT s.*, p.reply_to_message_id AS reply_to FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.id = ? AND ${PUBLIC_ONLY}`).bind(id).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Signal not found', 404);
  return raw;
}

async function memberPosition(env: Env, member: Member, id: number): Promise<{ pos: PositionRow; log: unknown }> {
  const raw = await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(id, member.user_id).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Trade not found', 404);
  const pos = mapPosition(raw);
  if (pos.status !== 'open' || pos.entry_price === null) throw new ActionError('This trade is already closed');
  return { pos, log: raw.log };
}

const mustChange = (res: { meta?: { changes?: number } }) => {
  if (Number(res.meta?.changes ?? 0) === 0) throw new ActionError('This trade changed a moment ago. Look at it again and retry.', 409);
};

const openFor = (env: Env, member: Member, signalId: number) => env.DB.prepare(`SELECT id FROM member_positions WHERE user_id = ? AND signal_id = ? AND status = 'open'`).bind(member.user_id, signalId).first();

export async function memberFollow(env: Env, member: Member, signalId: number): Promise<void> {
  const sig = mapSignal(await memberSignal(env, signalId));
  if (!tradable(sig)) throw new ActionError('This signal has missing parts, so it cannot be traded.');
  if ((sig.direction as Direction) !== 'long') throw new ActionError('Only buy signals can be traded.');
  if (await openFor(env, member, signalId)) throw new ActionError('You already have this trade open.');
  const ctx = makePriceContext(env);
  const ref = await ctx.resolve(sig.pair as string);
  const price = ref ? await ctx.price(ref) : null;
  if (!ref || price === null) throw new ActionError(`No Kraken price for ${sig.pair} right now.`);
  const account = await env.DB.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM members m WHERE m.user_id = ?`).bind(member.user_id).first<Record<string, unknown>>();
  const plan = planEntry(env, member.user_id, member.settings, sig, ref, price, freeCash(member.settings, account ?? {}), {});
  if (!plan.ok) throw new ActionError(plan.note);
  await env.DB.batch([plan.statement, outcomeStatement(env, member.user_id, sig.id, 'followed', null)]);
}

export async function memberIgnore(env: Env, member: Member, signalId: number): Promise<void> {
  await memberSignal(env, signalId);
  if (await openFor(env, member, signalId)) throw new ActionError('You already have this trade open.');
  await outcomeStatement(env, member.user_id, signalId, 'ignored_manual', null).run();
}

export async function memberClose(env: Env, member: Member, id: number, percent: unknown, reason: 'manual' | 'management_notice' = 'manual'): Promise<void> {
  const { pos, log } = await memberPosition(env, member, id);
  const pct = Math.min(100, Math.max(1, Number(percent) || 100));
  const ctx = makePriceContext(env);
  const ref = pos.symbol ? await ctx.bySymbol(pos.symbol) : null;
  const price = ref ? await ctx.price({ ...ref, pair: pos.pair }) : null;
  if (price === null) throw new ActionError('Kraken did not send a price. Try again in a moment.', 503);
  const { closeQty, pnl, fee, remaining, fully } = planClose(pos, pct, price, member.settings.fee_pct);
  const now = new Date().toISOString();
  const entry: LogEntry = { ts: now, type: fully ? 'manual_close' : 'partial_close', price, qty: closeQty, pnl, message: `You closed ${fully ? 'the trade' : `${pct}%`} at ${price}. Result ${round(pnl, 4)}.` };
  mustChange(
    await env.DB.prepare(
      `UPDATE member_positions SET qty = ?, realized_pnl = ?, fees = ?, current_price = ?, status = ?, closed_at = ?, close_reason = ?, log = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'open' AND updated_at = ?`,
    )
      .bind(fully ? 0 : remaining, round(pos.realized_pnl + pnl, 8), round(pos.fees + fee, 8), price, fully ? 'closed' : 'open', fully ? now : null, fully ? reason : null, addLog(log, [entry]), now, id, member.user_id, pos.updated_at)
      .run(),
  );
}

export async function memberEdit(env: Env, member: Member, id: number, patch: { stopLoss?: unknown; takeProfits?: unknown }): Promise<void> {
  const { pos, log } = await memberPosition(env, member, id);
  const { stopLoss, takeProfits } = planEdit(pos, patch, member.settings.tp_weights);
  const now = new Date().toISOString();
  const entry: LogEntry = { ts: now, type: 'edited', price: null, qty: null, pnl: null, message: `You changed the levels. Stop ${stopLoss}. Targets ${takeProfits.map((t) => t.price).join(', ')}.` };
  mustChange(
    await env.DB.prepare(`UPDATE member_positions SET stop_loss = ?, take_profits = ?, last_checked_at = ?, log = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'open' AND updated_at = ?`)
      .bind(stopLoss, JSON.stringify(takeProfits), now, addLog(log, [entry]), now, id, member.user_id, pos.updated_at)
      .run(),
  );
}

/** Use a channel's follow-up post ("close 50%") on the member's own trade. */
export async function memberApply(env: Env, member: Member, signalId: number, action: string, percent: unknown): Promise<void> {
  const raw = await memberSignal(env, signalId);
  const target = await env.DB.prepare(`SELECT id, entry_price FROM member_positions WHERE user_id = ? AND message_id = ? AND channel = ? AND status = 'open' ORDER BY id DESC LIMIT 1`)
    .bind(member.user_id, raw.reply_to ?? -1, raw.channel)
    .first<{ id: number; entry_price: number }>();
  if (!target) throw new ActionError('You have no open trade linked to this update.', 404);
  if (action === 'close_all') await memberClose(env, member, target.id, 100, 'management_notice');
  else if (action === 'close_partial') await memberClose(env, member, target.id, Math.min(99, Math.max(1, Number(percent) || 50)), 'management_notice');
  else if (action === 'break_even') await memberEdit(env, member, target.id, { stopLoss: target.entry_price });
  else throw new ActionError('Unknown action');
}

export async function memberReset(env: Env, member: Member): Promise<void> {
  await env.DB.batch(['member_positions', 'member_signals'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(member.user_id)));
}

/** Set a member's practice balance. With `reset`, their practice trades are cleared first. */
export async function setMemberBalance(env: Env, member: Member, amountRaw: unknown, opts: { reset?: boolean } = {}): Promise<Settings> {
  const amount = parsePracticeBalance(amountRaw);
  const next = await updateMemberSettings(env, member, { starting_equity: amount });
  if (opts.reset) await memberReset(env, member);
  return next;
}

// ---------------------------------------------------------------------------
// Member dashboard
// ---------------------------------------------------------------------------

/** Latest price per Kraken symbol, kept for a few seconds so many open dashboards make few requests. */
const priceCache = new Map<string, { at: number; price: number }>();
const PRICE_TTL_MS = 12_000;

async function livePrice(ctx: PriceContext, pos: PositionRow): Promise<number | null> {
  if (!pos.symbol) return pos.current_price;
  const hit = priceCache.get(pos.symbol);
  if (hit && Date.now() - hit.at < PRICE_TTL_MS) return hit.price;
  const ref = await ctx.bySymbol(pos.symbol);
  const price = ref ? await ctx.price({ ...ref, pair: pos.pair }) : null;
  if (price === null) return pos.current_price;
  priceCache.set(pos.symbol, { at: Date.now(), price });
  return price;
}

/** What a member sees for one post: their own outcome, else the shared decision, else what the post is. */
function memberOutcome(r: Record<string, unknown>, sig: SignalRow, member: Member): [string, string | null] {
  if (r.member_status) return [String(r.member_status), (r.member_note as string | null) ?? null];
  if (sig.kind === 'management') return ['notice', null];
  if (sig.kind === 'noise') return ['ignored', null];
  if ((sig.post?.posted_at ?? '') < member.joined_at) return ['backfill', 'Posted before you joined.'];
  if (r.shared_status) return [String(r.shared_status), (r.shared_note as string | null) ?? null];
  if (sig.direction === 'short') return ['skipped_spot_short', 'Only buy signals are traded here.'];
  if (sig.needs_review || !tradable(sig)) return ['needs_review', null];
  return ['not_followed', null];
}

export async function buildMemberState(env: Env, member: Member): Promise<AppState> {
  const now = new Date().toISOString();
  const { settings } = member;
  const id = member.user_id;
  const [signalRes, posRes, changeRes, owner, poll, cron] = await Promise.all([
    env.DB.prepare(
      `SELECT ${SIGNAL_POST_COLUMNS}, ms.status AS member_status, ms.note AS member_note, sc.status AS shared_status, sc.note AS shared_note, sc.ai_call AS shared_call
       FROM signals s JOIN posts p ON p.uid = s.uid
       LEFT JOIN member_signals ms ON ms.signal_id = s.id AND ms.user_id = ?
       LEFT JOIN shared_calls sc ON sc.signal_id = s.id
       WHERE ${PUBLIC_ONLY} ORDER BY p.posted_at DESC, s.id DESC LIMIT 80`,
    )
      .bind(id)
      .all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC LIMIT 1000`).bind(id).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT * FROM post_changes s WHERE ${PUBLIC_ONLY} ORDER BY id DESC LIMIT 40`).all<Record<string, unknown>>(),
    loadSettings(env),
    getJsonMeta<{ at: number; channels?: Record<string, { at: number; ok: boolean }> }>(env, 'last_poll_result'),
    getJsonMeta<{ at: number; ok: boolean }>(env, 'last_cron'),
  ]);

  const signals = signalRes.results.map((r) => {
    const sig = signalWithPost(r);
    [sig.follow_status, sig.follow_note] = memberOutcome(r, sig, member);
    // The signal row holds the owner's own AI call, which can mention the owner's trades. Never send it.
    sig.ai_call = safeJson(r.shared_call as string | null, null);
    return sig;
  });

  const ctx = makePriceContext(env);
  const positions = await Promise.all(
    posRes.results.map(async (r) => {
      const pos = mapPosition(r);
      return pos.status === 'open' ? { ...pos, current_price: await livePrice(ctx, pos) } : pos;
    }),
  );
  const { openPositions, trades, stats, equityCurve } = buildLedger(positions, settings);
  const events: Record<number, TradeEvent[]> = {};
  for (const r of posRes.results.slice(0, 150)) events[Number(r.id)] = safeJson<LogEntry[]>(r.log as string, []).map((e, i) => ({ ...e, id: i, position_id: Number(r.id) }));
  const tied = openPositions.reduce((sum, p) => sum + (p.entry_price ?? 0) * p.qty, 0);
  const banked = positions.reduce((sum, p) => sum + p.realized_pnl, 0);

  const counts = new Map<string, number>();
  for (const s of signals) counts.set(s.channel, (counts.get(s.channel) ?? 0) + 1);
  const channels = (await loadChannels(env, owner)).filter((c) => c.enabled);
  const ai = getAiStatus(env, await keylessAiProblems(env), await loadCustomModels(env));
  const at = (ms?: number) => (ms ? new Date(ms).toISOString() : null);
  // Private error texts can name the owner's feeds, so members only learn that a read failed.
  const pollOk = poll?.channels ? channels.every((c) => poll.channels?.[c.handle]?.ok !== false) : null;

  return {
    now,
    viewer: { role: 'member', name: member.name },
    people: null,
    locked: false,
    needsToken: false,
    liveAvailable: false,
    settings,
    account: { equity: stats.equity, startingEquity: settings.starting_equity, freePaperCash: Math.max(0, round(settings.starting_equity + banked - tied, 4)) },
    stats,
    equityCurve,
    signals,
    positions: openPositions,
    trades,
    events,
    exchange: { name: 'Kraken', configured: false, apiKeyHint: null, missing: [], canTrade: false, note: '', cash: null, cashError: null },
    ai: { provider: ai.provider, model: '', vision: false, ready: ai.ready, note: '', models: [] },
    sync: {
      last_poll_at: at(poll?.at),
      last_poll_ok: pollOk,
      last_poll_error: pollOk === false ? 'Last read failed. It tries again by itself.' : null,
      last_poll_new_posts: null,
      last_position_check_at: at(cron?.at),
      last_position_check_error: null,
      poll_interval_sec: Math.round(pollIntervalMs(env, owner) / 1000),
      price_source: 'Kraken',
      channel: channels[0]?.handle ?? '',
      bootstrapped_at: await getMeta(env, 'bootstrapped_at'),
      background: { configured: cronKeyConfigured([env.CRON_KEY, env.CRON_KEY_2]), last_ping_at: at(cron?.at), last_ok: cron ? !!cron.ok : null, last_new_posts: null, last_error: cron && !cron.ok ? 'The last check had a problem' : null },
    },
    channels: channels.map((c) => ({
      handle: c.handle,
      name: c.name,
      enabled: true,
      last_poll_at: at(poll?.channels?.[c.handle]?.at),
      last_poll_ok: poll?.channels?.[c.handle]?.ok ?? null,
      last_poll_error: null,
      last_poll_new_posts: null,
      bootstrapped_at: null,
      signal_count: counts.get(c.handle) ?? 0,
      deleted_count: 0,
      edited_count: 0,
      last_poll_deleted: null,
      last_watch_error: null,
    })),
    terminals: [],
    analytics: { today: now.slice(0, 10), timezone: 'UTC', days: [], totals: {} as AppState['analytics']['totals'], note: '' },
    backups: { available: false, last_at: null, last_key: null, last_bytes: null, last_source: null, last_error: null, count: 0, keep: 0, note: '' },
    changes: changeRes.results.map(mapPostChange),
    liveLog: [],
    alerts: await loadAlerts(env, id),
    board: await loadBoard(env, id),
    agent: await agentOn(env, id),
    asked_agent: (await env.DB.prepare(`SELECT user_id FROM agent_chats WHERE user_id = ?`).bind(id).first()) !== null,
  };
}
