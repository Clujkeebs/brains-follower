// Member desks: private accounts for people who signed up.
//
// Members share the owner's public Telegram channels, their parsed signals, one AI trade call
// per signal and one copy-trading strategy: when the shared call says execute, every member desk
// with automatic trading on opens the same trade in its own mode, with its own limits.
//   - Paper (default): simulated with the member's practice money.
//   - Live (copy trading, opt-in): the member brings their own exchange API key for the site's
//     venue (Kraken on a Kraken site, Bybit on a Bybit site) in Settings → My keys. The same
//     trade is sent to THAT member's account only, with that member's own free cash, the
//     leverage rules of the venue (Kraken spot margin, or Bybit perpetuals 1-20x long and short),
//     and their own stop and targets. Exits are mirrored with the member's own keys. On Bybit,
//     funding is booked to the member's live positions from their own transaction log. The
//     owner's keys and the owner's orders are never reachable from member code.
// Every query is scoped by user_id, which comes from the verified sign-in and never from the request.

import { allocateTakeProfits, feeFor, maxLeverageForStop, round, sizePosition } from '../../lib/engine';
import { worseFill } from '../../lib/fees';
import type { AppState, Direction, PositionRow, Settings, SignalRow, TakeProfit, TradeEvent } from '../../lib/types';
import type { D1PreparedStatement, Env } from '../env';
import { cronKeyConfigured } from '../auth';
import { cleanSettings, getJsonMeta, getMeta, loadSettings, mapPosition, mapPostChange, mapSignal, safeJson } from '../db';
import { getExchangeInfo, isPerpVenue, venueLabel } from '../exchange/registry';
import { floorToStep } from '../exchange/bybit';
import type { ExchangeAdapter } from '../exchange/types';
import { makePriceContext, type MarketRef, type PriceContext } from '../prices';
import { loadAlerts } from './alerts';
import { loadBotRuns, loadBots } from './bots';
import { loadBoard } from './board';
import { loadChannels } from './channels';
import { pickCash } from './cash';
import { ActionError } from './common';
import { aiCallShort, aiCallSummary, runEntryCall } from './exec';
import { hasUserExchange, userKeysStatus } from './keys';
import { executeLiveEntry, loadMemberLiveCash, memberExchange, memberOpenLive, processMemberLiveExits, queueLiveExit, rejectLivePosition } from './live';
import { syncMemberFunding } from './funding';
import { agentOn, mapMember, type Member } from './people';
import { evaluatePosition, planClose, planEdit, type LogEntry } from './positions';
import { cancelLiveStop, syncLiveStop } from './protect';
import { reconcileMemberLive } from './reconcile';
import { loadCalibration, buildLedger, parsePracticeBalance, patchSettings, signalWithPost, SIGNAL_POST_COLUMNS } from './state';
import { pollIntervalMs } from './sync';
import { cancelPendingManual, checkManualPending } from './trade';

/** Terminal feeds are the owner's own connections. Members only see public Telegram channels. */
const PUBLIC_ONLY = `s.channel NOT LIKE 'terminal:%'`;
/** An unchanged member trade is saved this often. Kraken keeps 12 hours of 1-minute candles, so none are missed. */
export const MEMBER_SAVE_MS = 6 * 60 * 60_000;
const MAX_LOG = 20;
const BATCH = 40;
/** How many live member orders one signal may send on the same shared call. Keeps one cron run short. */
const MAX_LIVE_COPIES_PER_SIGNAL = 25;

/** Settings a member may change. Everything else in a request is ignored (live is its own endpoint). */
const MEMBER_FIELDS = [
  'follow_new',
  'tp_weights',
  'starting_equity',
  'fee_pct',
  'maker_fee_pct',
  'slippage_bps',
  'position_size_pct',
  'risk_cap_pct',
  'max_leverage',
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

/** Reward:risk to the first target, for a long or a short. */
function rrFor(direction: Direction, entry: number, stop: number, target: number): number {
  return direction === 'long' ? (entry > stop ? (target - entry) / (entry - stop) : 0) : stop > entry ? (entry - target) / (stop - entry) : 0;
}

// ---------------------------------------------------------------------------
// Opening trades
// ---------------------------------------------------------------------------

type EntryHow = {
  direction: Direction;
  leverage: number;
  /** Member's own Kraken adapter when the desk is live. Null/undefined = paper. */
  liveEx?: ExchangeAdapter | null;
  ai?: { provider: string; model: string | null; note: string };
};
type EntryPlan =
  | { ok: true; statement: D1PreparedStatement; direction: Direction; leverage: number; live: boolean }
  | { ok: false; status: string; note: string };

function planEntry(env: Env, userId: string, settings: Settings, sig: SignalRow, ref: MarketRef, price: number, cash: number, how: EntryHow): EntryPlan {
  const no = (status: string, note: string): EntryPlan => ({ ok: false, status, note });
  const stopLoss = sig.stop_loss as number;
  const { direction, leverage } = how;
  const live = !!how.liveEx;
  const perp = isPerpVenue(env);
  const label = venueLabel(env);
  const venueName = live ? label : 'Kraken';
  const mode = live ? 'live' : 'paper';
  if (!(cash > 0)) return no('skipped_no_cash', live ? `No free cash in your ${venueName} account. Close a trade or add cash first.` : 'No free practice cash. Close a trade first.');
  // Paper market entries fill a little worse than the shown price when slippage is set. Keep the
  // shown price if the stop or every target would end up on the wrong side of the fill.
  const slipBps = live ? 0 : Math.max(0, Math.min(500, Number(settings.slippage_bps) || 0));
  let entry = price;
  if (slipBps > 0) {
    const slipped = worseFill(price, direction, slipBps, 'entry');
    const stopOk = direction === 'long' ? stopLoss < slipped : stopLoss > slipped;
    const tpOk = sig.take_profits.some((tp) => (direction === 'long' ? tp > slipped : tp < slipped));
    if (stopOk && tpOk) entry = slipped;
  }
  let size = sizePosition({
    cash,
    entryPrice: entry,
    stopLoss,
    direction,
    feePct: settings.fee_pct,
    positionSizePct: settings.position_size_pct,
    riskCapPct: settings.risk_cap_pct,
    leverage,
  });
  if (!size.ok) return no('skipped_invalid', size.reason || 'The trade size could not be worked out');
  // Live perpetuals trade in whole lot steps: round the quantity down to the venue step and
  // recompute notional, margin and fee from the quantity that will really be sent.
  if (live && perp && ref.qtyStep) {
    const stepQty = floorToStep(size.qty, ref.qtyStep);
    if (!(stepQty > 0)) return no('skipped_invalid', `The trade would be smaller than ${venueName} allows for ${sig.pair}.`);
    const notional = round(stepQty * entry, 8);
    size = {
      ...size,
      qty: stepQty,
      notional,
      margin: round(notional / leverage, 8),
      riskAmount: round(stepQty * Math.abs(entry - stopLoss), 8),
      entryFee: feeFor(notional, settings.fee_pct),
    };
  }
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) return no('skipped_invalid', `The trade would be smaller than ${venueName} allows for ${sig.pair}.`);
  const targets = sig.take_profits.filter((tp) => (direction === 'long' ? tp > entry : tp < entry));
  if (targets.length === 0) return no('skipped_invalid', 'The price is already past every target.');
  if (how.ai && (settings.min_reward_risk ?? 0) > 0 && rrFor(direction, entry, stopLoss, targets[0]) < (settings.min_reward_risk ?? 0))
    return no('skipped_invalid', `Your rule: the reward is below ${settings.min_reward_risk} times the risk.`);

  const now = new Date().toISOString();
  const allocations = allocateTakeProfits(targets.length, settings.tp_weights);
  const tps = targets.map((tp, i) => ({ price: tp, allocation: allocations[i], hitAt: null, hitPrice: null }));
  const fee = round(-size.entryFee, 8);
  const levText =
    leverage > 1
      ? `${leverage}x ${direction === 'short' ? 'short' : 'long'}${live ? (perp ? ` (${label} perpetual)` : ' (spot margin)') : ''}`
      : live && perp
        ? `1x ${direction === 'short' ? 'short' : 'long'} (${label} perpetual)`
        : 'cash, 1x';
  const slipNote = entry !== price ? ` Entry fill includes ${slipBps} bps slippage.` : '';
  const message = how.ai
    ? `Copied signal: ${direction === 'long' ? 'bought' : 'shorted'} ${sig.pair} at ${entry} with $${round(size.notional, 2)} ${live ? `on your ${venueName} account` : 'of practice money'} (${levText}).${slipNote}`
    : `${live ? 'You sent a live order:' : 'You approved this trade.'} ${direction === 'long' ? 'Long' : 'Short'} ${sig.pair} at ${entry} with $${round(size.notional, 2)} ${live ? `on your ${venueName} account` : 'of practice money'} (${levText}).${slipNote}`;
  const log: LogEntry[] = [{ ts: now, type: 'opened', price: entry, qty: size.qty, pnl: fee, message }];
  // The NOT EXISTS part stops a double click from opening the same trade twice.
  const statement = env.DB.prepare(
    `INSERT INTO member_positions (user_id, log, mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, filled_at, last_checked_at, ai_provider, ai_model, note, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'market', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM member_positions WHERE user_id = ? AND signal_id = ? AND status IN ('open', 'pending'))`,
  ).bind(
    userId, JSON.stringify(log), mode, sig.id, sig.message_id, sig.channel, sig.pair, ref.symbol, ref.source, direction,
    entry, stopLoss, stopLoss, JSON.stringify(tps), leverage, size.leverageUsed, size.qty, size.qty, size.notional, size.margin,
    round(size.qty * Math.abs(entry - stopLoss), 8), fee, size.entryFee, entry, now, now,
    how.ai?.provider ?? null, how.ai?.model ?? null, how.ai?.note ?? null, now, now,
    userId, sig.id,
  );
  return { ok: true, statement, direction, leverage, live };
}

/** Send the exchange order for a member's own live copy trade, right after its row was saved. */
async function sendMemberLiveEntry(env: Env, userId: string, sigId: number, posId: number, ref: MarketRef, ex: ExchangeAdapter): Promise<{ ok: true; posId: number } | { ok: false; error: string }> {
  const raw = await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<Record<string, unknown>>();
  if (!raw) return { ok: false, error: 'The trade row was not saved' };
  const pos = mapPosition(raw);
  const label = venueLabel(env);
  const sent = await executeLiveEntry(env, pos, ref, ex, userId);
  if (sent.ok) return { ok: true, posId };
  if (sent.rejected) {
    await rejectLivePosition(env, pos, `${label} rejected the order: ${sent.error}`, userId);
    await outcomeStatement(env, userId, sigId, 'live_failed', `${label} rejected your order: ${sent.error}`.slice(0, 280)).run();
    return { ok: false, error: sent.error };
  }
  // Network error, timeout or a bad HTTP answer: the exchange may have accepted the order. Never send a second one.
  const unknown = `${label} order failed: ${sent.error}. ${label} did not clearly reject it (network or HTTP error), so the order state is unknown and no second order was sent. Check ${label} open orders and trades before trading ${pos.pair} again.`;
  await rejectLivePosition(env, pos, unknown, userId);
  await outcomeStatement(env, userId, sigId, 'live_failed', `${label} did not confirm your order: the order state is unknown. Check ${label} open orders and trades.`).run();
  return { ok: false, error: unknown };
}

const tradable = (sig: SignalRow) => sig.kind === 'signal' && sig.pair !== null && sig.stop_loss !== null && sig.take_profits.length > 0 && (sig.entry_type !== null || sig.entry !== null);

/** SQL for one member's free practice cash and open trades. */
const ACCOUNT_COLUMNS = `
  (SELECT COALESCE(SUM(realized_pnl), 0) FROM member_positions p WHERE p.user_id = m.user_id AND p.status IN ('open', 'closed')) AS pnl,
  (SELECT COALESCE(SUM(COALESCE(margin, COALESCE(entry_price, planned_entry, 0) * qty)), 0) FROM member_positions p WHERE p.user_id = m.user_id AND p.status IN ('open', 'pending')) AS tied`;

const freeCash = (settings: Settings, row: Record<string, unknown>) => Math.max(0, round(settings.starting_equity + Number(row.pnl ?? 0) - Number(row.tied ?? 0), 8));

/**
 * One new clean signal, for every member who trades automatically (copy trading). The AI is asked
 * once, with neutral facts and none of the owner's trades or rules, and each member's own limits,
 * cash and mode decide the rest. Live members get the same trade sent to their own Kraken account.
 */
export async function followForMembers(env: Env, sig: SignalRow, post: { text: string; postedAt: string }, ctx: PriceContext): Promise<void> {
  if (!tradable(sig) || sig.needs_review || sig.channel.startsWith('terminal:')) return;
  if (await env.DB.prepare(`SELECT signal_id FROM shared_calls WHERE signal_id = ?`).bind(sig.id).first()) return;
  const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const rows = (
    await env.DB.prepare(
      `SELECT m.*, ${ACCOUNT_COLUMNS},
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.status = 'open') AS open_n,
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.created_at >= ?) AS day_n,
         (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.status IN ('open', 'pending') AND p.pair = ? AND ABS(p.stop_loss - ?) < 0.000000000001) AS dup_n
       FROM members m
       WHERE m.status = 'active' AND m.joined_at <= ?
         AND NOT EXISTS (SELECT 1 FROM member_signals ms WHERE ms.user_id = m.user_id AND ms.signal_id = ?)`,
    )
      .bind(dayStart, sig.pair, sig.stop_loss, post.postedAt, sig.id)
      .all<Record<string, unknown>>()
  ).results;
  // Live copy trading needs the member's own saved keys for the site's venue; mapMember keeps everyone else on paper.
  const members = (
    await Promise.all(rows.map(async (row) => ({ row, ...mapMember(env, row, await hasUserExchange(env, String(row.user_id))) })))
  ).filter((m) => m.settings.follow_new && m.settings.mode === 'live' ? m.hasKeys === true : m.settings.follow_new);
  if (members.length === 0) return;

  const share = (status: string, note: string | null, call: unknown = null) =>
    env.DB.prepare(`INSERT OR REPLACE INTO shared_calls (signal_id, status, note, ai_call) VALUES (?, ?, ?, ?)`).bind(sig.id, status, note, call ? JSON.stringify(call) : null);

  const direction = sig.direction as Direction;
  const perpVenue = isPerpVenue(env);
  const liveName = venueLabel(env);
  // A Bybit site with live members may copy a market that Kraken does not list: the shared call
  // then uses Bybit market data. Paper members always trade on Kraken data.
  const hasLivePerp = perpVenue && members.some((m) => m.settings.mode === 'live');
  let ref = await ctx.resolve(sig.pair as string);
  if (!ref && hasLivePerp) ref = await ctx.resolvePerp(sig.pair as string);
  const first = ref ? await ctx.price(ref) : null;
  if (!ref || first === null) {
    const feedName = ref?.source === 'bybit' || (!ref && hasLivePerp) ? liveName : 'Kraken';
    return void (await share('skipped_no_price', `No ${feedName} price for ${sig.pair}. No trade was opened.`).run());
  }
  const stopLoss = sig.stop_loss as number;
  const pairMax = Math.max(1, Math.floor(Number(direction === 'long' ? ref.maxLeverageLong ?? 1 : ref.maxLeverageShort ?? 1) || 1));
  if (direction === 'short' && pairMax < 2 && !hasLivePerp) {
    return void (await share('skipped_spot_short', 'Kraken spot margin is not available for this pair on the short side. Short signals need a margin-enabled pair.').run());
  }
  const stopSide = (price: number) => (direction === 'long' ? stopLoss < price : stopLoss > price);
  const targets = sig.take_profits.filter((tp) => (direction === 'long' ? tp > first : tp < first));
  if (!stopSide(first) || targets.length === 0) return void (await share('skipped_invalid', 'The price is already past the stop or every target.').run());

  const neutral = members[0].settings;
  const sharedLeverage = maxLeverageForStop(pairMax, neutral.max_leverage, first, stopLoss);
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
    direction,
    leverage: sharedLeverage,
    openPositions: [],
    ownerRules: null,
  });
  if (call.final !== 'execute') return void (await share(call.lock === null ? 'ai_unavailable' : 'ai_skipped', aiCallSummary(call), call).run());
  const price = call.recheck_price;
  if (price === null || !stopSide(price)) return void (await share('skipped_invalid', 'The price moved past the stop during the check.', call).run());

  const pass = call.recheck ?? call.lock;
  const sure = Math.round((pass?.confidence ?? 0) * 100);
  const statements: D1PreparedStatement[] = [share('not_followed', 'The AI said take the trade.', call)];
  const liveJobs: Array<{ userId: string; statement: D1PreparedStatement; ref: MarketRef; ex: ExchangeAdapter }> = [];
  for (const m of members) {
    const s = m.settings;
    const skip = (status: string, note: string) => statements.push(outcomeStatement(env, m.user_id, sig.id, status, note));
    if (Number(m.row.dup_n) > 0) {
      skip('skipped_duplicate', 'You already have this trade open.');
      continue;
    }
    if (s.max_open_positions && Number(m.row.open_n) >= s.max_open_positions) {
      skip('skipped_invalid', `Your rule: at most ${s.max_open_positions} trades open at once.`);
      continue;
    }
    if (s.max_trades_per_day && Number(m.row.day_n) >= s.max_trades_per_day) {
      skip('skipped_invalid', `Your rule: at most ${s.max_trades_per_day} new trades a day.`);
      continue;
    }
    if (s.min_ai_confidence_pct && sure < s.min_ai_confidence_pct) {
      skip('ai_skipped', `Your rule: the AI was ${sure}% sure and you ask for ${s.min_ai_confidence_pct}%.`);
      continue;
    }
    const ai = { provider: pass?.provider ?? 'kilo', model: pass?.model ?? null, note: aiCallShort(call) };
    if (s.mode === 'live') {
      // Copy trading into the member's own live account, with the member's own keys and cash.
      if (liveJobs.length >= MAX_LIVE_COPIES_PER_SIGNAL) {
        skip('not_followed', 'Too many live copies on this signal in one pass. It will be tried again on the next check.');
        continue;
      }
      const ex = await memberExchange(env, m.user_id);
      if (!ex) {
        skip('skipped_no_cash', `Add your own ${liveName} API key in Settings → My keys to copy live.`);
        continue;
      }
      const read = await loadMemberLiveCash(env, m.user_id, 0);
      if (!read.ok) {
        skip('needs_review', `Your ${liveName} cash could not be read: ${read.error}. No trade was taken.`);
        continue;
      }
      const picked = pickCash(read.cash);
      if (!picked) {
        skip('skipped_no_cash', `No USD, USDT or USDC cash in your ${liveName} account. No trade was taken.`);
        continue;
      }
      // Live perpetuals (Bybit) use the venue's own market and price; Kraken live uses the Kraken pair.
      const mref = perpVenue
        ? await ctx.resolvePerp(sig.pair as string)
        : picked.quote === ref.quote && ref.source === 'kraken'
          ? ref
          : await ctx.resolve(sig.pair as string, picked.quote);
      const mprice = mref ? (mref.source === ref.source && mref.symbol === ref.symbol ? price : await ctx.price(mref)) : null;
      if (!mref || mprice === null || !stopSide(mprice)) {
        skip('skipped_no_price', `No ${liveName} ${perpVenue ? 'USDT' : picked.quote} market for ${sig.pair} right now. No trade was taken.`);
        continue;
      }
      // The member's own pair may differ (USDT cash on a USD-quote signal): use that pair's margin limits.
      const mPairMax = Math.max(1, Math.floor(Number(direction === 'long' ? mref.maxLeverageLong ?? 1 : mref.maxLeverageShort ?? 1) || 1));
      if (direction === 'short' && mPairMax < 2 && !perpVenue) {
        skip('skipped_spot_short', 'Kraken spot margin is not available for this pair on the short side. Short signals need a margin-enabled pair.');
        continue;
      }
      const mLev = maxLeverageForStop(mPairMax, s.max_leverage, mprice, stopLoss);
      if (direction === 'short' && mLev < 2 && !perpVenue) {
        skip('skipped_invalid', 'Stop loss is too far for a live short at 2x or more leverage. No trade was taken.');
        continue;
      }
      const plan = planEntry(env, m.user_id, s, sig, mref, mprice, picked.amount, { direction, leverage: mLev, liveEx: ex, ai });
      if (plan.ok) liveJobs.push({ userId: m.user_id, statement: plan.statement, ref: mref, ex });
      else skip(plan.status, plan.note);
      continue;
    }
    // Paper members always trade on Kraken public prices with the paper perp-style engine.
    if (ref.source === 'bybit') {
      skip('skipped_no_price', `No Kraken market found for ${sig.pair}. No trade was taken.`);
      continue;
    }
    if (direction === 'short' && pairMax < 2) {
      skip('skipped_spot_short', 'Kraken spot margin is not available for this pair on the short side. Short signals need a margin-enabled pair.');
      continue;
    }
    const lev = maxLeverageForStop(pairMax, s.max_leverage, price, stopLoss);
    const plan = planEntry(env, m.user_id, s, sig, ref, price, freeCash(s, m.row), { direction, leverage: lev, ai });
    if (plan.ok) statements.push(plan.statement, outcomeStatement(env, m.user_id, sig.id, 'followed', null));
    else skip(plan.status, plan.note);
  }
  await runBatches(env, statements);
  for (const job of liveJobs) {
    const res = await job.statement.run();
    const posId = Number(res.meta?.last_row_id ?? 0);
    if (!(posId > 0)) continue; // NOT EXISTS guard: already open from a double click
    const sent = await sendMemberLiveEntry(env, job.userId, sig.id, posId, job.ref, job.ex);
    if (sent.ok) await outcomeStatement(env, job.userId, sig.id, 'followed', `Live position #${posId}`).run();
  }
}

// ---------------------------------------------------------------------------
// Checking open trades and pending limit orders
// ---------------------------------------------------------------------------

const UPDATE_AFTER_CHECK = `UPDATE member_positions SET stop_loss = ?, take_profits = ?, qty = ?, realized_pnl = ?, fees = ?, current_price = ?, last_checked_at = ?, updated_at = ?, status = ?, closed_at = ?, close_reason = ?, log = ?
  WHERE id = ? AND status = 'open' AND updated_at = ?`;

/**
 * Check stops and targets of every member trade, and the member limit orders. Reads each coin's
 * candles once and saves only hits and an hourly mark. Live exits go to each member's own queue.
 */
export async function checkMemberPositions(env: Env): Promise<{ checked: number; error: string }> {
  // Funding runs first, so it also covers recently closed live Bybit positions when no trade is open.
  try {
    await syncMemberFunding(env);
  } catch {
    /* funding sync is best effort and must never break the position check */
  }
  // Live Bybit: reconcile real entry fills and positions that Bybit closed itself, with each
  // member's own keys. Best effort.
  try {
    await reconcileMemberLive(env);
  } catch {
    /* reconciliation is best effort and must never break the position check */
  }
  const rows = (
    await env.DB.prepare(`SELECT p.*, m.settings AS member_settings FROM member_positions p JOIN members m ON m.user_id = p.user_id WHERE p.status IN ('open', 'pending') AND m.status = 'active'`).all<Record<string, unknown>>()
  ).results;
  if (rows.length === 0) {
    await processMemberLiveExits(env);
    return { checked: 0, error: '' };
  }
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const ctx = makePriceContext(env);
  const failed: string[] = [];
  let checked = 0;
  const perpVenue = isPerpVenue(env);

  // Limit orders placed by hand: price cross (paper) or venue order poll (live), 24h TTL.
  const pending = rows.map((row) => ({ row, pos: mapPosition(row) })).filter((x) => x.pos.status === 'pending');
  const open = rows.map((row) => ({ row, pos: mapPosition(row) })).filter((x) => x.pos.status === 'open');
  for (const { row, pos } of pending) {
    try {
      const settings = cleanSettings(env, safeJson<Partial<Settings>>(row.member_settings as string, {}));
      const ref = pos.symbol
        ? await ctx.bySymbol(pos.symbol, pos.price_source === 'bybit' ? 'bybit' : 'kraken')
        : pos.mode === 'live' && perpVenue
          ? await ctx.resolvePerp(pos.pair)
          : await ctx.resolve(pos.pair);
      if (!ref) throw new Error('price feed not found');
      await checkManualPending(env, pos, { ...ref, pair: pos.pair }, ctx, now, settings, String(row.user_id));
      checked++;
    } catch (e) {
      failed.push(`${pos.pair}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (open.length === 0) {
    await processMemberLiveExits(env);
    return { checked, error: failed.length > 0 ? `Member orders: ${failed.join('; ')}` : '' };
  }

  const since = (p: PositionRow) => {
    const filled = Date.parse(p.filled_at ?? p.created_at);
    const last = p.last_checked_at ? Date.parse(p.last_checked_at) : NaN;
    return Math.max(filled, Number.isFinite(last) ? last - 90_000 : 0);
  };
  const bySymbol = new Map<string, Array<{ row: Record<string, unknown>; pos: PositionRow }>>();
  for (const item of open) {
    // Group by price feed and symbol: the same symbol can exist on Kraken (paper) and Bybit (live).
    const key = `${item.pos.price_source === 'bybit' ? 'bybit' : 'kraken'}:${item.pos.symbol ?? ''}`;
    bySymbol.set(key, [...(bySymbol.get(key) ?? []), item]);
  }
  const statements: D1PreparedStatement[] = [];
  const exitJobs: Array<{ userId: string; pos: PositionRow; ref: MarketRef; qty: number; reason: string }> = [];
  // A trailing stop that moved on a live position also moves the member's exchange-side stop.
  const trailJobs: Array<{ userId: string; pos: PositionRow; stopLoss: number; qty: number }> = [];
  await Promise.all(
    [...bySymbol].map(async ([groupKey, list]) => {
      const oldest = Math.min(...list.map((x) => since(x.pos)));
      const source: 'kraken' | 'bybit' = groupKey.startsWith('bybit:') ? 'bybit' : 'kraken';
      const symbol = groupKey.slice(source.length + 1);
      const ref = symbol ? await ctx.bySymbol(symbol, source) : null;
      const candles = ref ? await ctx.klines({ ...ref, pair: list[0].pos.pair }, Math.max(5, Math.ceil((now - oldest) / 60_000) + 5)) : [];
      if (candles.length === 0) return void failed.push(list[0].pos.pair);
      for (const { row, pos } of list) {
        checked++;
        const fee = Number(safeJson<Partial<Settings>>(row.member_settings as string, {}).fee_pct ?? 0.26);
        const r = evaluatePosition(pos, candles, since(pos), fee, now, Date.parse(pos.filled_at ?? pos.created_at));
        const saved = pos.last_checked_at ? Date.parse(pos.last_checked_at) : 0;
        if (!r.hit && !r.trailed && now - saved < MEMBER_SAVE_MS) continue;
        statements.push(
          env.DB.prepare(UPDATE_AFTER_CHECK).bind(
            r.state.stopLoss, JSON.stringify(r.state.takeProfits), r.state.qty, round(r.state.realizedPnl, 8), round(r.state.fees, 8), r.currentPrice, nowIso, nowIso,
            r.closed ? 'closed' : 'open', r.closedAt, r.closeReason, addLog(row.log, r.events), pos.id, pos.updated_at,
          ),
        );
        if (pos.mode === 'live' && r.exits.length > 0 && ref) {
          for (const x of r.exits) exitJobs.push({ userId: String(row.user_id), pos, ref: { ...ref, pair: pos.pair }, qty: x.qty, reason: x.reason });
        }
        if (pos.mode === 'live' && r.trailed && !r.closed) {
          trailJobs.push({ userId: String(row.user_id), pos, stopLoss: r.state.stopLoss, qty: r.state.qty });
        }
      }
    }),
  );
  await runBatches(env, statements);
  for (const job of trailJobs) {
    try {
      await syncLiveStop(env, job.userId, { ...job.pos, stop_loss: job.stopLoss, qty: job.qty });
    } catch {
      /* best effort: the member's desk still tracks the new stop */
    }
  }
  // Mirrored exits: an opposite-side market order on the member's own live account.
  for (const job of exitJobs) {
    try {
      await queueLiveExit(
        env,
        {
          posId: job.pos.id,
          pair: job.pos.pair,
          symbol: job.ref.symbol,
          base: job.ref.base,
          baseAsset: job.ref.baseAsset,
          qty: job.qty,
          lotDecimals: job.ref.lotDecimals,
          qtyStep: job.ref.qtyStep,
          priceTick: job.ref.priceTick,
          reason: job.reason,
          at: nowIso,
          side: job.pos.direction === 'short' ? 'BUY' : 'SELL',
          leverage: Math.max(1, Math.floor(Number(job.pos.leverage_used ?? job.pos.leverage ?? 1) || 1)),
        },
        job.userId,
      );
    } catch (e) {
      failed.push(`${job.pos.pair}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await processMemberLiveExits(env);
  return { checked, error: failed.length > 0 ? `No ${perpVenue ? 'Bybit' : 'Kraken'} prices for ${[...new Set(failed)].join(', ')} (member trades)` : '' };
}

// ---------------------------------------------------------------------------
// What a member can do
// ---------------------------------------------------------------------------

export async function updateMemberSettings(env: Env, member: Member, body: Record<string, unknown>): Promise<Settings> {
  const patch: Record<string, unknown> = {};
  for (const key of MEMBER_FIELDS) if (body[key] !== undefined) patch[key] = body[key];
  const next = patchSettings(member.settings, patch);
  // Keep the live fields already stored (mode, confirmations) and replace only the editable ones.
  const row = await env.DB.prepare(`SELECT settings FROM members WHERE user_id = ?`).bind(member.user_id).first<{ settings: string }>();
  const stored = safeJson<Record<string, unknown>>(row?.settings ?? null, {});
  stored.updated_at = new Date().toISOString();
  for (const key of MEMBER_FIELDS) stored[key] = next[key];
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

const openFor = (env: Env, member: Member, signalId: number) => env.DB.prepare(`SELECT id FROM member_positions WHERE user_id = ? AND signal_id = ? AND status IN ('open', 'pending')`).bind(member.user_id, signalId).first();

export async function memberFollow(env: Env, member: Member, signalId: number): Promise<void> {
  const sig = mapSignal(await memberSignal(env, signalId));
  if (!tradable(sig)) throw new ActionError('This signal has missing parts, so it cannot be traded.');
  const direction = sig.direction as Direction;
  if (await openFor(env, member, signalId)) throw new ActionError('You already have this trade open.');
  const live = member.settings.mode === 'live';
  const perpVenue = isPerpVenue(env);
  const livePerp = live && perpVenue;
  const label = venueLabel(env);
  const ctx = makePriceContext(env);
  let ex: ExchangeAdapter | null = null;
  let quote: 'USD' | 'USDT' | 'USDC' | undefined;
  let cash: number;
  if (live) {
    ex = await memberExchange(env, member.user_id);
    if (!ex) throw new ActionError(`Add your own ${label} API key and secret in Settings → My keys first.`);
    const read = await loadMemberLiveCash(env, member.user_id, 0);
    if (!read.ok) throw new ActionError(`${label} balance could not be read: ${read.error}. No trade was taken.`, 502);
    const picked = pickCash(read.cash);
    if (!picked) throw new ActionError(`No USD, USDT or USDC cash in the ${label} account.`);
    quote = picked.quote;
    cash = picked.amount;
  } else {
    const account = await env.DB.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM members m WHERE m.user_id = ?`).bind(member.user_id).first<Record<string, unknown>>();
    cash = freeCash(member.settings, account ?? {});
  }
  // Live perpetuals (Bybit) use the venue's own market; paper and Kraken live use Kraken public data.
  const ref = livePerp ? await ctx.resolvePerp(sig.pair as string) : await ctx.resolve(sig.pair as string, quote);
  const price = ref ? await ctx.price(ref) : null;
  if (!ref || price === null) throw new ActionError(`No ${live ? label : 'Kraken'} price for ${sig.pair} right now.`);
  const stopLoss = sig.stop_loss as number;
  if (direction === 'long' ? stopLoss >= price : stopLoss <= price) throw new ActionError('The price is already past the stop loss.');
  const pairMax = Math.max(1, Math.floor(Number(direction === 'long' ? ref.maxLeverageLong ?? 1 : ref.maxLeverageShort ?? 1) || 1));
  if (direction === 'short' && pairMax < 2 && !livePerp) throw new ActionError('Kraken spot margin is not available for this pair on the short side.');
  const leverage = maxLeverageForStop(pairMax, member.settings.max_leverage, price, stopLoss);
  if (live && !livePerp && direction === 'short' && leverage < 2) throw new ActionError('Stop loss is too far for a live short at 2x or more leverage.');
  const plan = planEntry(env, member.user_id, member.settings, sig, ref, price, cash, { direction, leverage, liveEx: ex });
  if (!plan.ok) throw new ActionError(plan.note);
  if (live && ex) {
    const res = await plan.statement.run();
    const posId = Number(res.meta?.last_row_id ?? 0);
    if (!(posId > 0)) throw new ActionError('You already have this trade open.');
    const sent = await sendMemberLiveEntry(env, member.user_id, sig.id, posId, ref, ex);
    if (!sent.ok) throw new ActionError(`${label} rejected the order: ${sent.error}`, 502);
    await outcomeStatement(env, member.user_id, sig.id, 'followed', `Live position #${posId}`).run();
    return;
  }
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
  const label = venueLabel(env);
  const perpVenue = isPerpVenue(env);
  const liveName = pos.mode === 'live' ? label : 'Kraken';
  const ctx = makePriceContext(env);
  const ref = pos.symbol
    ? await ctx.bySymbol(pos.symbol, pos.price_source === 'bybit' ? 'bybit' : 'kraken')
    : pos.mode === 'live' && perpVenue
      ? await ctx.resolvePerp(pos.pair)
      : null;
  const marketPrice = ref ? await ctx.price({ ...ref, pair: pos.pair }) : null;
  if (marketPrice === null) throw new ActionError(`${liveName} did not send a price. Try again in a moment.`, 503);
  // Paper manual closes fill a little worse than the shown price when slippage is set.
  const price = pos.mode === 'live' ? marketPrice : worseFill(marketPrice, pos.direction, member.settings.slippage_bps, 'exit');
  // True when the exchange clearly has no position on this market (closed or liquidated on the
  // venue): the desk then closes its own trade at the market price instead of failing.
  let exchangeGone = false;
  if (pos.mode === 'live') {
    const ex = await memberExchange(env, member.user_id);
    if (!ex) throw new ActionError(`Add your own ${label} API key and secret in Settings → My keys first.`);
    if (!ref) throw new ActionError(`No ${label} market is known for this trade`);
    const closeQty = pct >= 100 ? pos.qty : (pos.qty * pct) / 100;
    const side: 'BUY' | 'SELL' = pos.direction === 'short' ? 'BUY' : 'SELL';
    const leverage = Math.max(1, Math.min(20, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1)));
    const r = await ex.closePosition({
      symbol: ref.symbol,
      base: ref.base,
      baseAsset: ref.baseAsset,
      qty: closeQty,
      side,
      lotDecimals: ref.lotDecimals,
      leverage,
      qtyStep: ref.qtyStep,
      priceTick: ref.priceTick,
    });
    exchangeGone = !r.ok && perpVenue && r.rejected === true && /no open .* position/i.test(String(r.error));
    if (!r.ok && !exchangeGone) throw new ActionError(`${label} ${side === 'BUY' ? 'buy (short close)' : 'sell'} failed: ${r.error}`, 502);
    // Keep the exchange-side stop in step: cancel it on a full close, resize it on a partial one.
    if (perpVenue) {
      try {
        if (pct >= 100 || exchangeGone) await cancelLiveStop(env, member.user_id, pos.id);
        else await syncLiveStop(env, member.user_id, { ...pos, qty: Math.max(0, round(pos.qty - closeQty, 12)) });
      } catch {
        /* best effort: the desk still tracks the exit */
      }
    }
  }
  const livePrefix = pos.mode === 'live' ? (exchangeGone ? `${label} shows no open position; desk trade closed. ` : `${label} order sent. `) : '';
  const { closeQty, pnl, fee, remaining, fully } = planClose(pos, pct, price, member.settings.fee_pct);
  const now = new Date().toISOString();
  const closeReason = exchangeGone ? 'closed_on_exchange' : reason;
  const entry: LogEntry = { ts: now, type: fully ? 'manual_close' : 'partial_close', price, qty: closeQty, pnl, message: `${livePrefix}You closed ${fully ? 'the trade' : `${pct}%`} at ${price}. Result ${round(pnl, 4)}.` };
  mustChange(
    await env.DB.prepare(
      `UPDATE member_positions SET qty = ?, realized_pnl = ?, fees = ?, current_price = ?, status = ?, closed_at = ?, close_reason = ?, log = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'open' AND updated_at = ?`,
    )
      .bind(fully ? 0 : remaining, round(pos.realized_pnl + pnl, 8), round(pos.fees + fee, 8), price, fully ? 'closed' : 'open', fully ? now : null, fully ? closeReason : null, addLog(log, [entry]), now, id, member.user_id, pos.updated_at)
      .run(),
  );
}

/** Cancel a member's pending limit order (on Kraken too when it is a live order). */
export async function memberCancelOrder(env: Env, member: Member, id: number): Promise<void> {
  const raw = await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(id, member.user_id).first<Record<string, unknown>>();
  if (!raw) throw new ActionError('Order not found', 404);
  const pos = mapPosition(raw);
  if (pos.status !== 'pending') throw new ActionError(pos.status === 'open' ? 'This order already filled. Close the trade instead.' : 'This order is no longer pending');
  await cancelPendingManual(env, pos, member.user_id);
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
  // A live Bybit position moves its exchange-side protective stop to the new stop loss.
  if (pos.mode === 'live' && pos.price_source === 'bybit') {
    try {
      await syncLiveStop(env, member.user_id, { ...pos, stop_loss: stopLoss, take_profits: takeProfits });
    } catch {
      /* best effort: the desk still tracks the new stop itself */
    }
  }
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

/** Practice-only actions must never strand real-money positions or live limit orders on Kraken. */
async function assertPracticeChange(env: Env, member: Member): Promise<void> {
  if (member.settings.mode === 'live') throw new ActionError('Switch your desk back to paper before you reset or change your practice balance.');
  if ((await memberOpenLive(env, member.user_id)) > 0) {
    throw new ActionError('You still have live positions or live limit orders open. Close or cancel them before you reset or change your practice balance.');
  }
}

/** Clear a member's practice trades. Live positions are never touched. */
export async function memberReset(env: Env, member: Member): Promise<void> {
  await assertPracticeChange(env, member);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM member_positions WHERE user_id = ? AND mode = 'paper'`).bind(member.user_id),
    env.DB.prepare(`DELETE FROM member_signals WHERE user_id = ?`).bind(member.user_id),
  ]);
}

/** Set a member's practice balance. With `reset`, their practice trades are cleared first. */
export async function setMemberBalance(env: Env, member: Member, amountRaw: unknown, opts: { reset?: boolean } = {}): Promise<Settings> {
  await assertPracticeChange(env, member);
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
  const source: 'kraken' | 'bybit' = pos.price_source === 'bybit' ? 'bybit' : 'kraken';
  const key = `${source}:${pos.symbol}`;
  const hit = priceCache.get(key);
  if (hit && Date.now() - hit.at < PRICE_TTL_MS) return hit.price;
  const ref = await ctx.bySymbol(pos.symbol, source);
  const price = ref ? await ctx.price({ ...ref, pair: pos.pair }) : null;
  if (price === null) return pos.current_price;
  priceCache.set(key, { at: Date.now(), price });
  return price;
}

/** What a member sees for one post: their own outcome, else the shared decision, else what the post is. */
function memberOutcome(r: Record<string, unknown>, sig: SignalRow, member: Member): [string, string | null] {
  if (r.member_status) return [String(r.member_status), (r.member_note as string | null) ?? null];
  if (sig.kind === 'management') return ['notice', null];
  if (sig.kind === 'noise') return ['ignored', null];
  if ((sig.post?.posted_at ?? '') < member.joined_at) return ['backfill', 'Posted before you joined.'];
  if (r.shared_status) return [String(r.shared_status), (r.shared_note as string | null) ?? null];
  if (sig.needs_review || !tradable(sig)) return ['needs_review', null];
  return ['not_followed', null];
}

export async function buildMemberState(env: Env, member: Member): Promise<AppState> {
  const now = new Date().toISOString();
  const { settings } = member;
  const id = member.user_id;
  const [signalRes, posRes, changeRes, owner, poll, cron, keys, hasKeys] = await Promise.all([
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
    userKeysStatus(env, id),
    hasUserExchange(env, id),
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
  // Paper cash tied = margin of open positions and pending limit orders (notional / leverage).
  const tied = openPositions.reduce((sum, p) => sum + (p.margin ?? (p.entry_price ?? p.planned_entry ?? 0) * p.qty), 0);
  const banked = positions.reduce((sum, p) => sum + p.realized_pnl, 0);

  const counts = new Map<string, number>();
  for (const s of signals) counts.set(s.channel, (counts.get(s.channel) ?? 0) + 1);
  const channels = (await loadChannels(env, owner)).filter((c) => c.enabled);
  const at = (ms?: number) => (ms ? new Date(ms).toISOString() : null);
  // Private error texts can name the owner's feeds, so members only learn that a read failed.
  const pollOk = poll?.channels ? channels.every((c) => poll.channels?.[c.handle]?.ok !== false) : null;

  // The member's own account: their key status and their live cash when they brought keys for the site's venue.
  const info = getExchangeInfo(env);
  let exchange: AppState['exchange'];
  if (hasKeys && keys.exchange) {
    const read = await loadMemberLiveCash(env, id, 20_000);
    exchange = {
      name: info.name,
      venue: info.venue,
      kind: info.kind,
      ownerKeyEnv: info.ownerKeyEnv,
      configured: true,
      apiKeyHint: keys.exchange.hint,
      missing: [],
      canTrade: info.canTrade,
      note: `Your own ${info.name} account. Live orders, limit orders and copy trades use only your keys and your cash.`,
      cash: read.ok ? { ...read.cash, total: round(read.cash.USD + read.cash.USDT + read.cash.USDC, 4), at: read.at } : null,
      cashError: read.ok ? null : read.error,
    };
  } else {
    exchange = {
      name: info.name,
      venue: info.venue,
      kind: info.kind,
      ownerKeyEnv: info.ownerKeyEnv,
      configured: false,
      apiKeyHint: null,
      missing: [`your ${info.name} API key and secret`],
      canTrade: false,
      note: `Add your own ${info.name} API key and secret in Settings → My keys to copy trades live. Paper mode works without keys.`,
      cash: null,
      cashError: null,
    };
  }
  const ai: AppState['ai'] = keys.ai
    ? { provider: 'openai-compatible', model: keys.ai.model, vision: false, ready: true, note: 'Your agent and automations use your own AI key.', models: [] }
    : { provider: 'openai-compatible', model: '', vision: false, ready: false, note: 'Add your own AI key in Settings → My keys to use your agent and automations.', models: [] };

  return {
    now,
    viewer: { role: 'member', name: member.name },
    people: null,
    locked: false,
    needsToken: false,
    liveAvailable: hasKeys,
    settings,
    account: { equity: stats.equity, startingEquity: settings.starting_equity, freePaperCash: Math.max(0, round(settings.starting_equity + banked - tied, 4)) },
    stats,
    equityCurve,
    signals,
    positions: openPositions,
    trades,
    events,
    exchange,
    ai,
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
    tools: [],
    bots: await loadBots(env, id),
    botRuns: await loadBotRuns(env, id),
    analytics: { today: now.slice(0, 10), timezone: 'UTC', days: [], totals: {} as AppState['analytics']['totals'], note: '' },
    backups: { available: false, last_at: null, last_key: null, last_bytes: null, last_source: null, last_error: null, count: 0, keep: 0, note: '' },
    changes: changeRes.results.map(mapPostChange),
    liveLog: [],
    alerts: await loadAlerts(env, id),
    board: await loadBoard(env, id),
    // The shadow book follows the owner desk's AI and rules only.
    shadow: null,
    calibration: await loadCalibration(env, member.user_id),
    agent: await agentOn(env, id),
    asked_agent: (await env.DB.prepare(`SELECT user_id FROM agent_chats WHERE user_id = ?`).bind(id).first()) !== null,
    keys,
  };
}
