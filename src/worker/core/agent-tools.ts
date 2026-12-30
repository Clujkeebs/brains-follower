// Tools the desk agent uses to read a desk and (when allowed) change it.
//
// Safety rules:
//  - Every tool is scoped to one desk: the owner (OWNER_ID) or one member. Nothing else is reachable.
//  - Read tools use the same rows the dashboard shows for that desk. Change tools call the same
//    functions the buttons call, so every limit and check of the normal routes still applies.
//  - Change tools run when the run allows changes (agent chat, or an automation with
//    allow_changes). In live mode they send real orders on the desk's own Kraken account.
//  - A failed tool returns { ok: false, detail } with a plain message; the agent loop passes it back
//    to the AI so it can adjust or tell the person what went wrong.

import { PRESETS } from '../../config/presets';
import { round } from '../../lib/engine';
import type { AppState, PositionRow, SignalRow } from '../../lib/types';
import type { Env } from '../env';
import { mapPosition } from '../db';
import { makePriceContext, summarizeMarket } from '../prices';
import { MAX_ALERTS, OWNER_ID, loadAlerts, updateAlerts } from './alerts';
import { ActionError } from './common';
import { createAutomation, deleteAutomation, getAutomation, listAutomations, scheduleText, updateAutomation } from './automations';
import { approveSignal, closePositionManual, editPositionManual, ignoreSignal } from './positions';
import { loadCalibration, setPaperBalance, updateSettings } from './state';
import { agentOn, loadMember, type Member } from './people';
import { memberCancelOrder, memberClose, memberEdit, memberFollow, memberIgnore, setMemberBalance, updateMemberSettings } from './members';
import { cancelPendingManual, openManualTrade } from './trade';

export interface AgentScope {
  userId: string;
  role: 'owner' | 'member';
  /** Fresh member row. Reloaded before each member action. */
  member?: Member;
}

export interface AgentToolSpec {
  name: string;
  kind: 'read' | 'change';
  args: string;
  help: string;
}

/** The tool list shown to the AI. Change tools are listed only when the run may change things. */
export const AGENT_TOOL_SPECS: AgentToolSpec[] = [
  { name: 'get_desk', kind: 'read', args: '{}', help: 'Account, settings, open trades, alerts and counts for this desk.' },
  { name: 'list_trades', kind: 'read', args: '{"status":"all|open|pending|closed|cancelled","coin":"BTC","limit":25,"offset":0}', help: 'Every trade on this desk, newest first. The reply shows total and has_more; page with offset to read more.' },
  { name: 'performance', kind: 'read', args: '{}', help: 'Results from all finished trades: win rate, profit factor, best and worst trade, results by coin and by channel. On the owner desk it also returns the shadow book: what clean signals the desk skipped would have done on paper.' },
  { name: 'list_signals', kind: 'read', args: '{"status":"all|waiting|followed|skipped","coin":"BTC","limit":12}', help: 'Recent channel signals with what happened to each one and why.' },
  { name: 'market_price', kind: 'read', args: '{"coin":"BTC"}', help: 'Price now (Kraken public prices, or Bybit perpetuals on a live Bybit site) with 1 hour and 24 hour change.' },
  { name: 'list_alerts', kind: 'read', args: '{}', help: 'Price alerts on this desk.' },
  { name: 'list_automations', kind: 'read', args: '{}', help: 'Automations on this desk with schedule, on/off state and last result.' },
  { name: 'close_trade', kind: 'change', args: '{"trade_id":<id from list_trades>,"percent":100}', help: 'Close an open trade fully (percent 100) or partly (1 to 99).' },
  { name: 'move_stop', kind: 'change', args: '{"trade_id":<id from list_trades>,"price":95.5}', help: 'Move the stop loss of an open trade. For a long it stays at or below the entry; for a short at or above the entry.' },
  {
    name: 'open_trade',
    kind: 'change',
    args: '{"coin":"BTC","side":"buy|sell","order_type":"market|limit","limit_price":60000,"stop_loss":58000,"take_profits":[65000],"amount":100,"percent":100,"leverage":10}',
    help: 'Open a trade by hand at market (or as a limit order). side buy = long, sell = short (Kraken shorts need spot margin; Bybit perpetuals allow 1x shorts). The stop loss is required. Leverage defaults to the most the venue allows for the coin and the stop, up to the desk max; give a lower whole number to override. amount is the USD margin to use (else percent of free cash, else all free cash). No take_profits = one target at 2x risk. In live mode this is a real order on the venue (Kraken or Bybit).',
  },
  {
    name: 'place_limit_order',
    kind: 'change',
    args: '{"coin":"BTC","side":"buy|sell","limit_price":60000,"stop_loss":58000,"take_profits":[65000],"amount":100,"leverage":10}',
    help: 'Place a limit order that waits for the price (buy limit fills at or below the limit, sell limit at or above). It is cancelled after 24 hours. Same fields as open_trade. In live mode the order rests on the venue (Kraken or Bybit).',
  },
  { name: 'cancel_order', kind: 'change', args: '{"trade_id":<id from list_trades with status pending>}', help: 'Cancel a pending limit order (on the venue too when live).' },
  { name: 'follow_signal', kind: 'change', args: '{"signal_id":<id from list_signals>}', help: 'Open a trade from a signal, long or short, with the desk settings, the maximum leverage and the desk limits. A live desk sends the order to its own exchange account (Kraken or Bybit, whichever the site uses).' },
  { name: 'ignore_signal', kind: 'change', args: '{"signal_id":<id from list_signals>}', help: 'Mark a signal as ignored (no trade).' },
  {
    name: 'update_settings',
    kind: 'change',
    args: '{"preset":"Careful|Balanced|All in"} or {"follow_new":true,"position_size_pct":35,"risk_cap_pct":2.5,"max_leverage":20,"max_open_positions":3,"max_trades_per_day":5,"min_ai_confidence_pct":60,"min_reward_risk":1}',
    help: 'Change trading settings. Include only what should change. "Safer" or "more careful" means the Careful preset. max_leverage is a whole number 1 to 20 (upper limit; trades use the most the venue allows up to it). max_open_positions and max_trades_per_day of 0 mean no limit.',
  },
  { name: 'set_practice_balance', kind: 'change', args: '{"amount":2500}', help: 'Set the practice balance again ($10 to $100,000,000). This clears all practice trades first, so use it only when asked to start over.' },
  { name: 'add_price_alert', kind: 'change', args: '{"coin":"BTC","price":70000}', help: 'Add a price alert. Up to 10 alerts on a desk.' },
  { name: 'remove_price_alert', kind: 'change', args: '{"alert_id":<id from list_alerts>}', help: 'Remove a price alert.' },
  { name: 'create_automation', kind: 'change', args: '{"name":"Morning briefing","instruction":"What to do each run","every_minutes":60,"allow_changes":false}', help: 'Create an automation. Use every_minutes (15 to 10080) or daily_at "HH:MM" in UTC with optional weekdays_only. allow_changes lets it trade or change things (real orders too when live mode is on).' },
  { name: 'update_automation', kind: 'change', args: '{"id":<id from list_automations>,"enabled":false}', help: 'Change an automation: enabled (on/off), name, instruction, schedule, or allow_changes. Include only what should change.' },
  { name: 'delete_automation', kind: 'change', args: '{"id":<id from list_automations>}', help: 'Delete an automation.' },
];

export const CHANGE_TOOL_NAMES = new Set(AGENT_TOOL_SPECS.filter((t) => t.kind === 'change').map((t) => t.name));

export interface ToolOutcome {
  ok: boolean;
  label: string;
  detail: string;
  /** Facts for the AI to read. Kept small: it goes back into the prompt on the next step. */
  data?: unknown;
  changed?: boolean;
}

export async function scopeFor(env: Env, userId: string): Promise<AgentScope> {
  if (userId === OWNER_ID) return { userId: OWNER_ID, role: 'owner' };
  const member = await loadMember(env, userId);
  if (!member) throw new ActionError('Your desk was not found', 404);
  return { userId: member.user_id, role: 'member', member };
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

const coinOf = (v: unknown): string => (typeof v === 'string' ? v.trim().toUpperCase().replace(/^\$/, '').slice(0, 15) : '');

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ---------------------------------------------------------------------------
// Trade reads
// ---------------------------------------------------------------------------

/** All trades of one desk, newest activity first. */
async function allTrades(env: Env, scope: AgentScope): Promise<PositionRow[]> {
  if (scope.role === 'owner') {
    const rows = (await env.DB.prepare(`SELECT * FROM positions ORDER BY id DESC`).all<Record<string, unknown>>()).results;
    return rows.map(mapPosition);
  }
  const rows = (await env.DB.prepare(`SELECT * FROM member_positions WHERE user_id = ? ORDER BY id DESC`).bind(scope.userId).all<Record<string, unknown>>()).results;
  return rows.map(mapPosition);
}

async function oneTrade(env: Env, scope: AgentScope, id: number): Promise<PositionRow | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const row =
    scope.role === 'owner'
      ? await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(id).first<Record<string, unknown>>()
      : await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(id, scope.userId).first<Record<string, unknown>>();
  return row ? mapPosition(row) : null;
}

/** Total result of a trade after fees. */
const netResult = (p: PositionRow) => p.realized_pnl - p.fees;

function tradeView(p: PositionRow) {
  return {
    trade_id: p.id,
    coin: p.pair,
    status: p.status,
    direction: p.direction,
    mode: p.mode,
    entry_type: p.entry_type,
    leverage: p.leverage_used ?? p.leverage,
    margin_usd: p.margin !== null ? round(p.margin, 2) : undefined,
    planned_entry: p.planned_entry ?? undefined,
    opened: p.filled_at ?? p.created_at,
    closed: p.closed_at,
    entry_price: p.entry_price,
    stop_loss: p.stop_loss,
    targets: p.take_profits.map((t) => ({ price: t.price, reached: !!t.hitAt })),
    qty_left: p.qty,
    result_usd: round(netResult(p), 2),
    fees_usd: round(p.fees, 2),
    price_now: p.current_price,
    ended_by: p.close_reason,
    channel: p.channel ?? 'unknown',
    note: (p.note ?? '').slice(0, 160) || undefined,
  };
}

function listTrades(rows: PositionRow[], args: Record<string, unknown>) {
  const statusRaw = String(args.status ?? 'all').toLowerCase();
  const status = ['all', 'open', 'pending', 'closed', 'cancelled', 'rejected'].includes(statusRaw) ? statusRaw : 'all';
  const coin = coinOf(args.coin ?? args.pair ?? '');
  const limit = Math.max(1, Math.min(100, Math.trunc(num(args.limit) ?? 25)));
  const offset = Math.max(0, Math.trunc(num(args.offset) ?? 0));
  const filtered = rows.filter((p) => (status === 'all' || p.status === status) && (!coin || p.pair.toUpperCase() === coin || p.pair.toUpperCase().startsWith(`${coin}/`)));
  const page = filtered.slice(offset, offset + limit);
  return {
    total: filtered.length,
    offset,
    limit,
    has_more: offset + page.length < filtered.length,
    trades: page.map(tradeView),
  };
}

function performance(rows: PositionRow[]) {
  const closed = rows.filter((p) => p.status === 'closed');
  const wins = closed.filter((p) => netResult(p) > 0);
  const losses = closed.filter((p) => netResult(p) < 0);
  const sum = (list: PositionRow[], f: (p: PositionRow) => number) => list.reduce((s, p) => s + f(p), 0);
  const grossWin = sum(wins, netResult);
  const grossLoss = -sum(losses, netResult);
  const by = (pick: (p: PositionRow) => string, max: number) => {
    const groups = new Map<string, { trades: number; wins: number; result: number }>();
    for (const p of closed) {
      const key = pick(p) || 'unknown';
      const g = groups.get(key) ?? { trades: 0, wins: 0, result: 0 };
      g.trades += 1;
      if (netResult(p) > 0) g.wins += 1;
      g.result += netResult(p);
      groups.set(key, g);
    }
    return [...groups.entries()]
      .map(([k, g]) => ({ name: k, trades: g.trades, wins: g.wins, result_usd: round(g.result, 2) }))
      .sort((a, b) => Math.abs(b.result_usd) - Math.abs(a.result_usd) || b.trades - a.trades)
      .slice(0, max);
  };
  const sorted = [...closed].sort((a, b) => netResult(b) - netResult(a));
  const brief = (p: PositionRow) => ({ trade_id: p.id, coin: p.pair, result_usd: round(netResult(p), 2), ended_by: p.close_reason, closed: p.closed_at });
  return {
    finished_trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    win_rate_pct: closed.length ? round((wins.length / closed.length) * 100, 1) : 0,
    result_usd: round(sum(closed, netResult), 2),
    fees_usd: round(sum(closed, (p) => p.fees), 2),
    avg_win_usd: wins.length ? round(grossWin / wins.length, 2) : 0,
    avg_loss_usd: losses.length ? round(-grossLoss / losses.length, 2) : 0,
    profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
    open_trades: rows.filter((p) => p.status === 'open' || p.status === 'pending').length,
    cancelled_or_rejected: rows.filter((p) => p.status !== 'closed' && p.status !== 'open' && p.status !== 'pending').length,
    best_trade: sorted.length ? brief(sorted[0]) : null,
    worst_trade: sorted.length ? brief(sorted[sorted.length - 1]) : null,
    by_coin: by((p) => p.pair, 12).map((g) => ({ coin: g.name, trades: g.trades, wins: g.wins, result_usd: g.result_usd })),
    by_channel: by((p) => p.channel ?? 'unknown', 8).map((g) => ({ channel: g.name, trades: g.trades, wins: g.wins, result_usd: g.result_usd })),
    by_caller: by((p) => (p.ai_provider === 'heuristic' ? 'rule fallback' : p.ai_provider ? 'AI call' : 'manual or bot'), 3).map((g) => ({ caller: g.name, trades: g.trades, wins: g.wins, result_usd: g.result_usd })),
    note: 'result_usd is after fees. profit_factor is total wins divided by total losses; null when there are no losses. ai_calibration compares the AI confidence with the real win rate of those calls.',
  };
}

// ---------------------------------------------------------------------------
// Signal reads
// ---------------------------------------------------------------------------

const signalBucket = (s: SignalRow): 'waiting' | 'followed' | 'skipped' => {
  if (s.follow_status === 'followed') return 'followed';
  if (s.follow_status === 'needs_review' || s.follow_status === 'not_followed' || s.follow_status === 'backfill') return 'waiting';
  return 'skipped';
};

function listSignals(state: AppState, args: Record<string, unknown>) {
  const statusRaw = String(args.status ?? 'all').toLowerCase();
  const status = ['all', 'waiting', 'followed', 'skipped'].includes(statusRaw) ? statusRaw : 'all';
  const coin = coinOf(args.coin ?? args.pair ?? '');
  const limit = Math.max(1, Math.min(40, Math.trunc(num(args.limit) ?? 12)));
  const all = state.signals.filter((s) => s.kind === 'signal');
  const filtered = all.filter((s) => (status === 'all' || signalBucket(s) === status) && (!coin || (s.pair ?? '').toUpperCase() === coin));
  const aiReason = (s: SignalRow) => ((s.ai_call?.recheck ?? s.ai_call?.lock)?.reason ?? s.ai_review?.summary ?? '').toString().slice(0, 180);
  return {
    total_on_desk: all.length,
    matching: filtered.length,
    signals: filtered.slice(0, limit).map((s) => ({
      signal_id: s.id,
      coin: s.pair,
      direction: s.direction,
      entry_type: s.entry_type,
      entry: s.entry,
      stop_loss: s.stop_loss,
      targets: s.take_profits.slice(0, 5),
      posted_at: s.post?.posted_at ?? s.parsed_at,
      channel: s.channel ? `@${s.channel}` : undefined,
      what_happened: s.follow_status,
      why: (s.follow_note ?? '').slice(0, 160) || undefined,
      ai_reason: aiReason(s) || undefined,
      can_manage: s.stop_loss !== null && s.take_profits.length > 0,
    })),
  };
}

// ---------------------------------------------------------------------------
// Tool executor
// ---------------------------------------------------------------------------

export async function executeAgentTool(
  env: Env,
  scope: AgentScope,
  state: AppState,
  nameRaw: string,
  argsRaw: Record<string, unknown>,
  opts: { allowChanges: boolean },
): Promise<ToolOutcome> {
  const name = String(nameRaw || '').trim().toLowerCase();
  const spec = AGENT_TOOL_SPECS.find((t) => t.name === name);
  if (!spec) return { ok: false, label: `Tool ${name || '(none)'}`, detail: `There is no tool called "${name}". Use only the tools in the list.` };
  const args = argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw) ? argsRaw : {};
  if (spec.kind === 'change') {
    if (!opts.allowChanges) {
      return { ok: false, label: spec.name, detail: 'Changes are not allowed in this run. Only read tools can be used.' };
    }
    if (scope.role === 'member') {
      // Reload first: the member's settings or status may have changed since the run started.
      try {
        const fresh = await loadMember(env, scope.userId);
        if (!fresh) throw new ActionError('Your desk was not found', 404);
        scope.member = fresh;
      } catch (e) {
        return { ok: false, label: spec.name, detail: e instanceof ActionError ? e.message : 'This desk is not active.' };
      }
    }
  }
  try {
    return await runTool(env, scope, state, name, args);
  } catch (e) {
    if (e instanceof ActionError) return { ok: false, label: toolLabel(name, args), detail: e.message };
    return { ok: false, label: toolLabel(name, args), detail: 'That tool did not work. Try again or tell the person it failed.' };
  }
}

/** A short label for a failed change, when the target could not be read. */
function toolLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'close_trade':
      return `Close trade #${Number(args.trade_id) || '?'}`;
    case 'move_stop':
      return `Move stop on trade #${Number(args.trade_id) || '?'}`;
    case 'open_trade':
    case 'place_limit_order':
      return `${name === 'place_limit_order' ? 'Place limit order' : 'Open trade'} on ${coinOf(args.coin || args.pair) || 'coin'}`;
    case 'cancel_order':
      return `Cancel order #${Number(args.trade_id ?? args.id) || '?'}`;
    case 'follow_signal':
      return `Follow signal #${Number(args.signal_id) || '?'}`;
    case 'ignore_signal':
      return `Ignore signal #${Number(args.signal_id) || '?'}`;
    case 'update_settings':
      return 'Change settings';
    case 'set_practice_balance':
      return 'Set practice balance';
    case 'add_price_alert':
      return `Add alert for ${coinOf(args.coin || args.pair) || 'coin'}`;
    case 'remove_price_alert':
      return `Remove alert #${Number(args.alert_id ?? args.id) || '?'}`;
    case 'create_automation':
      return 'Create automation';
    case 'update_automation':
      return `Change automation #${Number(args.id) || '?'}`;
    case 'delete_automation':
      return `Delete automation #${Number(args.id) || '?'}`;
    default:
      return name;
  }
}

async function runTool(env: Env, scope: AgentScope, state: AppState, name: string, a: Record<string, unknown>): Promise<ToolOutcome> {
  switch (name) {
    case 'get_desk': {
      // The snapshot in the prompt already holds these facts; this gives the same view on demand.
      const s = state.settings;
      const data = {
        money: s.mode === 'live' ? `REAL MONEY on ${state.exchange.name}` : 'practice money only',
        account: {
          balance_usd: round(state.stats.equity, 2),
          result_usd: round(state.stats.totalPnl, 2),
          started_with_usd: state.stats.startingEquity,
          free_cash_usd: s.mode === 'live' ? state.exchange.cash?.total ?? null : round(state.account.freePaperCash, 2),
          finished_trades: state.stats.closedTrades,
          wins: state.stats.wins,
          losses: state.stats.losses,
          fees_usd: round(state.stats.feesPaid, 2),
        },
        settings: {
          trades_automatically: s.follow_new,
          percent_of_cash_per_trade: s.position_size_pct,
          max_loss_percent_per_trade: s.risk_cap_pct,
          max_leverage: s.max_leverage,
          ai_must_be_percent_sure: s.min_ai_confidence_pct ?? 0,
          min_reward_to_risk: s.min_reward_risk ?? 0,
          max_open_trades: s.max_open_positions || 'no limit',
          max_new_trades_a_day: s.max_trades_per_day || 'no limit',
        },
        open_trades: state.positions.filter((p) => p.status === 'open' || p.status === 'pending').slice(0, 12).map(tradeView),
        alerts_waiting: state.alerts.filter((x) => !x.hit_at).length,
        signals_on_desk: state.signals.filter((x) => x.kind === 'signal').length,
      };
      return { ok: true, label: 'Read the desk', detail: `Balance ${money(round(state.stats.equity, 2))}, ${data.open_trades.length} open trade${data.open_trades.length === 1 ? '' : 's'}.`, data };
    }
    case 'list_trades': {
      const rows = await allTrades(env, scope);
      const data = listTrades(rows, a);
      const statusText = String(a.status ?? 'all');
      return {
        ok: true,
        label: `List ${statusText === 'all' ? 'all' : statusText} trades`,
        detail: `Showing ${data.trades.length} of ${data.total} trade${data.total === 1 ? '' : 's'}${data.has_more ? ' (more exist; use offset)' : ''}.`,
        data,
      };
    }
    case 'performance': {
      const rows = await allTrades(env, scope);
      const data = performance(rows);
      // Confidence calibration: how often each confidence bucket actually won.
      const calibration = await loadCalibration(env, scope.role === 'member' ? scope.userId : undefined);
      const shadow = state.shadow;
      const groupBrief = (g: { count: number; closed: number; pnl: number }) => ({ tracked: g.count, closed: g.closed, result_usd: round(g.pnl, 2) });
      const full = shadow
        ? {
            ...data,
            shadow_book: {
              skipped_signals: shadow.rows.length,
              closed: shadow.closed,
              open: shadow.open,
              result_usd: round(shadow.pnl, 2),
              saved_usd: shadow.pnl < 0 ? round(-shadow.pnl, 2) : 0,
              cost_usd: shadow.pnl > 0 ? round(shadow.pnl, 2) : 0,
              by_reason: { ai_skip: groupBrief(shadow.groups.ai), desk_rules: groupBrief(shadow.groups.rules), no_ai_answer: groupBrief(shadow.groups.no_ai) },
              note: `Paper results of clean signals the desk skipped, at the desk's own size. Negative result_usd means the skips avoided a loss. Each shadow trade runs for up to ${shadow.max_age_days} days.`,
            },
          }
        : data;
      return {
        ok: true,
        label: 'Read trade results',
        detail: `${data.finished_trades} finished trade${data.finished_trades === 1 ? '' : 's'}, result ${money(data.result_usd)}.`,
        data: full,
      };
    }
    case 'list_signals': {
      const data = listSignals(state, a);
      return { ok: true, label: 'List signals', detail: `Showing ${data.signals.length} of ${data.matching} matching signals.`, data };
    }
    case 'market_price': {
      const coin = coinOf(a.coin ?? a.pair ?? a.symbol);
      if (!coin) throw new ActionError('Name a coin, for example BTC');
      const livePerp = state.settings.mode === 'live' && state.exchange.kind === 'perp';
      const feedName = livePerp ? state.exchange.name : 'Kraken';
      const ctx = makePriceContext(env);
      const ref = livePerp ? await ctx.resolvePerp(coin).catch(() => null) : await ctx.resolve(coin).catch(() => null);
      const price = ref ? await ctx.price(ref).catch(() => null) : null;
      const summary = ref ? summarizeMarket(await ctx.hourly(ref, 30).catch(() => []), price) : null;
      if (!summary) {
        const data = { coin, note: `No ${feedName} price for this coin right now` };
        return { ok: true, label: `Check ${coin} price`, detail: data.note, data };
      }
      const data = { coin, price: summary.price, change_1h_pct: summary.change1hPct, change_24h_pct: summary.change24hPct, high_24h: summary.high24h, low_24h: summary.low24h };
      return { ok: true, label: `Check ${coin} price`, detail: `${coin} is at ${money(summary.price)} on ${feedName}.`, data };
    }
    case 'list_alerts': {
      const alerts = await loadAlerts(env, scope.userId);
      const data = { max: MAX_ALERTS, alerts: alerts.map((x) => ({ alert_id: x.id, coin: x.pair, direction: x.direction, price: x.price, reached: !!x.hit_at, hit_price: x.hit_price })) };
      return { ok: true, label: 'List price alerts', detail: `${alerts.filter((x) => !x.hit_at).length} waiting alert${alerts.length === 1 ? '' : 's'}.`, data };
    }
    case 'list_automations': {
      const autos = await listAutomations(env, scope.userId);
      const data = { automations: autos.map((x) => ({ id: x.id, name: x.name, instruction: x.instruction.slice(0, 200), when: scheduleText(x), enabled: x.enabled, allow_changes: x.allow_changes, next_run_at: x.next_run_at, last_status: x.last_status })) };
      return { ok: true, label: 'List automations', detail: `${autos.length} automation${autos.length === 1 ? '' : 's'} on this desk.`, data };
    }
    case 'close_trade': {
      const id = Math.trunc(num(a.trade_id ?? a.id) ?? 0);
      const pctRaw = num(a.percent);
      const percent = pctRaw === null ? 100 : pctRaw;
      if (percent < 1 || percent > 100) throw new ActionError('Percent must be between 1 and 100');
      const before = await oneTrade(env, scope, id);
      if (!before) throw new ActionError('Trade not found on this desk', 404);
      const label = percent >= 100 ? `Close ${before.pair} trade` : `Close ${Math.round(percent)}% of ${before.pair} trade`;
      if (scope.role === 'owner') await closePositionManual(env, id, percent);
      else await memberClose(env, scope.member as Member, id, percent);
      const after = await oneTrade(env, scope, id);
      const result = after ? round(netResult(after), 2) : 0;
      const detail = after && after.status === 'closed' ? `${before.pair} trade #${id} closed. Result after fees: ${money(result)}.` : `${before.pair} trade #${id} partly closed. Result so far: ${money(result)}.`;
      return { ok: true, label, detail, data: after ? tradeView(after) : undefined, changed: true };
    }
    case 'move_stop': {
      const id = Math.trunc(num(a.trade_id ?? a.id) ?? 0);
      const price = num(a.price ?? a.stop_loss);
      if (price === null || price <= 0) throw new ActionError('Give a stop price above 0');
      const before = await oneTrade(env, scope, id);
      if (!before) throw new ActionError('Trade not found on this desk', 404);
      const label = `Move ${before.pair} stop to ${price}`;
      const after = scope.role === 'owner' ? await editPositionManual(env, id, { stopLoss: price }) : (await memberEdit(env, scope.member as Member, id, { stopLoss: price }), await oneTrade(env, scope, id));
      const stop = after?.stop_loss ?? price;
      return { ok: true, label, detail: `Stop for ${before.pair} trade #${id} is now ${stop}.`, data: after ? tradeView(after) : undefined, changed: true };
    }
    case 'open_trade':
    case 'place_limit_order': {
      const isLimit = name === 'place_limit_order' || String(a.order_type ?? '').toLowerCase() === 'limit';
      const coin = coinOf(a.coin ?? a.pair);
      if (!coin) throw new ActionError('Name a coin, for example BTC');
      const side = String(a.side ?? a.direction ?? 'buy').toLowerCase();
      const label = `${isLimit ? 'Place limit order' : 'Open trade'}: ${side === 'sell' || side === 'short' ? 'short' : 'long'} ${coin}`;
      const res = await openManualTrade(env, scope.userId, {
        coin,
        side,
        order_type: isLimit ? 'limit' : 'market',
        limit_price: a.limit_price ?? a.price ?? a.entry,
        stop_loss: a.stop_loss ?? a.stop,
        take_profits: a.take_profits ?? a.targets,
        amount: a.amount,
        percent: a.percent,
        leverage: a.leverage,
      });
      const after = await oneTrade(env, scope, res.id);
      return { ok: true, label, detail: `${res.message} Trade #${res.id}.`, data: after ? tradeView(after) : { trade_id: res.id, message: res.message }, changed: true };
    }
    case 'cancel_order': {
      const id = Math.trunc(num(a.trade_id ?? a.id) ?? 0);
      const before = await oneTrade(env, scope, id);
      if (!before) throw new ActionError('Order not found on this desk', 404);
      if (before.status !== 'pending') throw new ActionError('Only pending limit orders can be cancelled');
      const label = `Cancel ${before.pair} limit order #${id}`;
      if (scope.role === 'owner') await cancelPendingManual(env, before, scope.userId);
      else await memberCancelOrder(env, scope.member as Member, id);
      const after = await oneTrade(env, scope, id);
      return { ok: true, label, detail: `${before.pair} order #${id} cancelled.`, data: after ? tradeView(after) : undefined, changed: true };
    }
    case 'follow_signal': {
      const id = Math.trunc(num(a.signal_id ?? a.id) ?? 0);
      if (id <= 0) throw new ActionError('Give a signal_id from list_signals');
      const label = `Follow signal #${id}`;
      let row: Record<string, unknown> | null = null;
      if (scope.role === 'owner') {
        await approveSignal(env, id);
        row = await env.DB.prepare(`SELECT * FROM positions WHERE signal_id = ? ORDER BY id DESC LIMIT 1`).bind(id).first<Record<string, unknown>>();
      } else {
        await memberFollow(env, scope.member as Member, id);
        row = await env.DB.prepare(`SELECT * FROM member_positions WHERE user_id = ? AND signal_id = ? ORDER BY id DESC LIMIT 1`).bind(scope.userId, id).first<Record<string, unknown>>();
      }
      if (!row) return { ok: true, label, detail: `Signal #${id} was followed.`, changed: true };
      const pos = mapPosition(row);
      const detail =
        pos.status === 'pending'
          ? `Order placed for ${pos.pair} (trade #${pos.id}); it fills when price reaches ${pos.planned_entry}.`
          : `${pos.pair} trade #${pos.id} (${pos.direction}${pos.mode === 'live' ? `, live on ${state.exchange.name}` : ''}) opened at ${pos.entry_price}${(pos.leverage_used ?? pos.leverage) > 1 ? ` at ${pos.leverage_used ?? pos.leverage}x` : ''}.`;
      return { ok: true, label, detail, data: tradeView(pos), changed: true };
    }
    case 'ignore_signal': {
      const id = Math.trunc(num(a.signal_id ?? a.id) ?? 0);
      if (id <= 0) throw new ActionError('Give a signal_id from list_signals');
      const label = `Ignore signal #${id}`;
      if (scope.role === 'owner') await ignoreSignal(env, id);
      else await memberIgnore(env, scope.member as Member, id);
      return { ok: true, label, detail: `Signal #${id} is marked as ignored.`, changed: true };
    }
    case 'update_settings': {
      const patch: Record<string, unknown> = {};
      const changed: string[] = [];
      if (a.preset !== undefined) {
        const preset = PRESETS.find((p) => p.name.toLowerCase() === String(a.preset).trim().toLowerCase());
        if (!preset) throw new ActionError('Unknown preset. Use Careful, Balanced or All in.');
        for (const [k, v] of Object.entries(preset.values)) patch[k] = Number(v);
        changed.push(`risk preset ${preset.name}`);
      }
      for (const key of ['follow_new', 'position_size_pct', 'risk_cap_pct', 'max_leverage', 'max_open_positions', 'max_trades_per_day', 'min_ai_confidence_pct', 'min_reward_risk']) {
        if (a[key] !== undefined) {
          patch[key] = a[key];
          changed.push(key);
        }
      }
      if (changed.length === 0) throw new ActionError('Nothing to change. Give a preset or at least one setting.');
      if (scope.role === 'owner') await updateSettings(env, patch);
      else await updateMemberSettings(env, scope.member as Member, patch);
      return { ok: true, label: 'Change trading settings', detail: `Settings updated: ${changed.join(', ')}.`, data: { updated: changed }, changed: true };
    }
    case 'set_practice_balance': {
      const amount = num(a.amount);
      if (amount === null) throw new ActionError('Give a dollar amount, for example 2500');
      const label = `Set practice balance to ${money(amount)}`;
      const next = scope.role === 'owner' ? await setPaperBalance(env, amount, { reset: true }) : await setMemberBalance(env, scope.member as Member, amount, { reset: true });
      return { ok: true, label, detail: `Practice balance is now ${money(next.starting_equity)}. All practice trades were cleared.`, data: { practice_balance_usd: next.starting_equity }, changed: true };
    }
    case 'add_price_alert': {
      const coin = coinOf(a.coin ?? a.pair);
      const price = num(a.price);
      const label = `Add alert for ${coin || 'coin'}${price !== null ? ` at ${price}` : ''}`;
      await updateAlerts(env, scope.userId, { action: 'add', pair: coin, price });
      const saved = (await loadAlerts(env, scope.userId)).find((x) => x.pair === coin && x.price === price) ?? null;
      return { ok: true, label, detail: `Alert added: tell you when ${coin} is ${saved?.direction ?? 'near'} ${price}.`, data: saved ? { alert_id: saved.id, coin, price, direction: saved.direction } : undefined, changed: true };
    }
    case 'remove_price_alert': {
      const id = Math.trunc(num(a.alert_id ?? a.id) ?? 0);
      const existing = (await loadAlerts(env, scope.userId)).find((x) => x.id === id);
      if (!existing) throw new ActionError('Alert not found on this desk', 404);
      const label = `Remove alert for ${existing.pair} at ${existing.price}`;
      await updateAlerts(env, scope.userId, { action: 'remove', id });
      return { ok: true, label, detail: `Alert for ${existing.pair} at ${existing.price} removed.`, changed: true };
    }
    case 'create_automation': {
      const draft = {
        name: a.name,
        instruction: a.instruction,
        every_minutes: a.every_minutes ?? 0,
        daily_at: a.daily_at ?? '',
        weekdays_only: a.weekdays_only === true,
        allow_changes: a.allow_changes === true,
        enabled: a.enabled !== false,
      };
      const saved = await createAutomation(env, scope.userId, draft);
      return {
        ok: true,
        label: `Create automation "${saved.name}"`,
        detail: `Automation "${saved.name}" created: ${scheduleText(saved)}${saved.allow_changes ? ', can make changes' : ', read only'}.`,
        data: { automation_id: saved.id, name: saved.name, when: scheduleText(saved), allow_changes: saved.allow_changes, enabled: saved.enabled },
        changed: true,
      };
    }
    case 'update_automation': {
      const id = Math.trunc(num(a.id ?? a.automation_id) ?? 0);
      const existing = await getAutomation(env, scope.userId, id);
      if (!existing) throw new ActionError('Automation not found on this desk', 404);
      const patch: Record<string, unknown> = {};
      for (const key of ['name', 'instruction', 'every_minutes', 'daily_at', 'weekdays_only', 'allow_changes', 'enabled']) {
        if (a[key] !== undefined) patch[key] = a[key];
      }
      if (Object.keys(patch).length === 0) throw new ActionError('Nothing to change. Give at least one field.');
      const saved = await updateAutomation(env, scope.userId, id, patch);
      return {
        ok: true,
        label: `Change automation "${saved.name}"`,
        detail: `Automation "${saved.name}" is now ${saved.enabled ? 'on' : 'off'}, ${scheduleText(saved)}${saved.allow_changes ? ', can make changes' : ', read only'}.`,
        data: { automation_id: saved.id, name: saved.name, when: scheduleText(saved), allow_changes: saved.allow_changes, enabled: saved.enabled },
        changed: true,
      };
    }
    case 'delete_automation': {
      const id = Math.trunc(num(a.id ?? a.automation_id) ?? 0);
      const existing = await getAutomation(env, scope.userId, id);
      if (!existing) throw new ActionError('Automation not found on this desk', 404);
      await deleteAutomation(env, scope.userId, id);
      return { ok: true, label: `Delete automation "${existing.name}"`, detail: `Automation "${existing.name}" deleted.`, changed: true };
    }
    default:
      return { ok: false, label: name, detail: `There is no tool called "${name}".` };
  }
}

/** Which tools the AI may see in this run. */
export function toolsFor(allowChanges: boolean): AgentToolSpec[] {
  return allowChanges ? AGENT_TOOL_SPECS : AGENT_TOOL_SPECS.filter((t) => t.kind === 'read');
}
