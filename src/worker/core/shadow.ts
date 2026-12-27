// Shadow book: clean signals the desk did NOT trade (AI skip, owner desk rule, or no AI answer)
// are followed on paper from the price at the skip. The owner sees what each skip saved or cost.
//
// Always paper and owner desk only: no exchange order, key, cash or live path reads this table.
// Recording and checking are best effort: a shadow problem never changes a trade decision and
// never fails a position check.

import { allocateTakeProfits, feeFor, pnlForQty, round, type SizeResult } from '../../lib/engine';
import { evaluateShadow, SHADOW_KEEP_CLOSED, SHADOW_MAX_AGE_DAYS, SHADOW_MAX_OPEN, shadowCategory, type ShadowCategory } from '../../lib/shadow';
import type { Direction, Settings, ShadowGroup, ShadowReason, ShadowSummary, ShadowTrade } from '../../lib/types';
import type { Env } from '../env';
import { mapShadowTrade } from '../db';
import type { MarketRef, PriceContext } from '../prices';

/** An unchanged shadow trade is saved at most this often, so D1 writes stay low. */
const SHADOW_QUIET_SAVE_MS = 5 * 60_000;
/** Rows returned to the dashboard (the table itself keeps fewer). */
const SHADOW_STATE_LIMIT = 120;

export interface ShadowInput {
  signalId: number;
  channel: string | null;
  pair: string;
  /** Market the desk resolved for the signal; its symbol and source are read again at check time. */
  ref: Pick<MarketRef, 'symbol' | 'source'>;
  direction: Direction;
  reason: ShadowReason;
  /** The desk's own words for the skip (the signal's follow note). */
  note: string | null;
  /** Market price when the desk skipped the signal. */
  price: number;
  stopLoss: number;
  /** Take-profit prices already filtered to the correct side of the entry price. */
  takeProfits: number[];
  leverage: number;
  size: SizeResult;
  settings: Pick<Settings, 'tp_weights' | 'fee_pct'>;
  now?: number;
}

/**
 * Record one skipped signal in the shadow book. Never throws: returns true when a new row was
 * added, false when it was skipped (cap reached, duplicate signal, bad input, database error).
 */
export async function openShadow(env: Env, input: ShadowInput): Promise<boolean> {
  try {
    if (input.signalId <= 0) return false;
    if (!(input.price > 0) || !(input.stopLoss > 0) || !(input.size.qty > 0) || input.takeProfits.length === 0) return false;
    const openRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM shadow_trades WHERE status = 'open'`).first<{ n: number }>();
    if (Number(openRow?.n ?? 0) >= SHADOW_MAX_OPEN) return false;
    const nowIso = new Date(input.now ?? Date.now()).toISOString();
    const allocations = allocateTakeProfits(input.takeProfits.length, input.settings.tp_weights);
    const tps = input.takeProfits.map((price, i) => ({ price, allocation: allocations[i], hitAt: null, hitPrice: null }));
    const entryFee = round(feeFor(input.size.notional, input.settings.fee_pct), 8);
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO shadow_trades (signal_id, channel, pair, symbol, price_source, direction, reason, reason_note, status, entry_price, stop_loss, take_profits, leverage, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, opened_at, last_checked_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        input.signalId,
        input.channel,
        input.pair,
        input.ref.symbol,
        input.ref.source,
        input.direction,
        input.reason,
        input.note ? input.note.slice(0, 400) : null,
        input.price,
        input.stopLoss,
        JSON.stringify(tps),
        Math.max(1, Math.round(input.leverage)),
        input.size.qty,
        input.size.qty,
        round(input.size.notional, 8),
        round(input.size.margin, 8),
        round(input.size.qty * Math.abs(input.price - input.stopLoss), 8),
        round(-entryFee, 8),
        entryFee,
        input.price,
        nowIso,
        nowIso,
        nowIso,
      )
      .run();
    if (Number(res.meta?.changes ?? 0) === 0) return false;
    await pruneShadows(env);
    return true;
  } catch (e) {
    console.error('shadow book: could not record a skipped signal', e instanceof Error ? e.message : e);
    return false;
  }
}

/** Keep the newest SHADOW_KEEP_CLOSED closed shadow trades. */
async function pruneShadows(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM shadow_trades WHERE status = 'closed' AND id NOT IN (SELECT id FROM shadow_trades WHERE status = 'closed' ORDER BY id DESC LIMIT ?)`,
  )
    .bind(SHADOW_KEEP_CLOSED)
    .run();
}

async function refForShadow(env: Env, row: ShadowTrade, ctx: PriceContext): Promise<MarketRef | null> {
  const source: 'kraken' | 'bybit' = row.price_source === 'bybit' ? 'bybit' : 'kraken';
  if (row.symbol) {
    const known = await ctx.bySymbol(row.symbol, source);
    if (known) return { ...known, pair: row.pair };
  }
  const ref = source === 'bybit' ? await ctx.resolvePerp(row.pair) : await ctx.resolve(row.pair);
  if (ref) await env.DB.prepare(`UPDATE shadow_trades SET symbol = ?, price_source = ? WHERE id = ?`).bind(ref.symbol, ref.source, row.id).run();
  return ref;
}

export interface ShadowCheckResult {
  /** Shadow trades looked at (any status update or quiet skip). */
  checked: number;
  errors: string[];
}

/**
 * Check every open shadow trade once. Writes only when a shadow trade hits its stop or target,
 * ends its window, or 5 minutes passed since its last save, so a dashboard left open or many
 * open shadow trades do not use up the D1 write limit.
 */
export async function checkShadows(env: Env, settings: Pick<Settings, 'fee_pct'>, ctx: PriceContext, now: number): Promise<ShadowCheckResult> {
  const rows = (await env.DB.prepare(`SELECT * FROM shadow_trades WHERE status = 'open' ORDER BY id`).all<Record<string, unknown>>()).results.map(mapShadowTrade);
  const errors: string[] = [];
  let checked = 0;
  for (const row of rows) {
    try {
      await checkShadow(env, row, settings, ctx, now);
      checked++;
    } catch (e) {
      errors.push(`#${row.id} ${row.pair}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { checked, errors };
}

async function checkShadow(env: Env, row: ShadowTrade, settings: Pick<Settings, 'fee_pct'>, ctx: PriceContext, now: number): Promise<void> {
  if (!(row.entry_price > 0) || !(row.initial_qty > 0)) return;
  const ref = await refForShadow(env, row, ctx);
  if (!ref) throw new Error('price feed not found');
  const openedMs = Date.parse(row.opened_at);
  const lastMs = row.last_checked_at ? Date.parse(row.last_checked_at) : NaN;
  // Overlap by 90s so a candle that started before the last check is not missed.
  const sinceMs = Math.max(Number.isFinite(openedMs) ? openedMs : 0, Number.isFinite(lastMs) ? lastMs - 90_000 : 0);
  let candles = await ctx.klines(ref, Math.max(200, Math.ceil((now - sinceMs) / 60_000) + 5));
  if (candles.length === 0) {
    const price = await ctx.price(ref);
    if (price === null) throw new Error('price unavailable');
    candles = [{ time: now, open: price, high: price, low: price, close: price }];
  }
  const r = evaluateShadow(row, candles, sinceMs, settings.fee_pct, now);
  if (!r.touched && !r.closed && Number.isFinite(lastMs) && now - lastMs < SHADOW_QUIET_SAVE_MS) return;
  const nowIso = new Date(now).toISOString();
  await env.DB.prepare(
    `UPDATE shadow_trades SET qty = ?, realized_pnl = ?, fees = ?, current_price = ?, take_profits = ?, last_checked_at = ?, updated_at = ?, status = ?, closed_at = ?, close_reason = ? WHERE id = ? AND status = 'open'`,
  )
    .bind(
      round(r.state.qty, 12),
      round(r.state.realizedPnl, 8),
      round(r.state.fees, 8),
      r.currentPrice,
      // Saved so a target hit in one check is never sold again by the overlapping candle.
      JSON.stringify(r.state.takeProfits),
      nowIso,
      nowIso,
      r.closed ? 'closed' : 'open',
      r.closedAt,
      r.closeReason,
      row.id,
    )
    .run();
}

function emptyGroup(): ShadowGroup {
  return { count: 0, closed: 0, pnl: 0, wins: 0, losses: 0 };
}

/** Shadow book for the dashboard: rows newest first, closed results, and open marks. */
export async function loadShadowBook(env: Env, settings: Pick<Settings, 'fee_pct'>): Promise<ShadowSummary> {
  const rows: ShadowTrade[] = (
    await env.DB.prepare(`SELECT * FROM shadow_trades ORDER BY id DESC LIMIT ?`).bind(SHADOW_STATE_LIMIT).all<Record<string, unknown>>()
  ).results.map((raw) => {
    const row = mapShadowTrade(raw);
    // Open rows show the result if the shadow closed now (sales so far plus the rest at the last price, exit fee included).
    const mark =
      row.status === 'closed'
        ? row.realized_pnl
        : row.current_price !== null && row.current_price > 0
          ? row.realized_pnl + pnlForQty(row.direction, row.entry_price, row.current_price, row.qty) - feeFor(row.current_price * row.qty, settings.fee_pct)
          : row.realized_pnl;
    return { ...row, mark_pnl: round(mark, 4) };
  });
  const groups: Record<ShadowCategory, ShadowGroup> = { ai: emptyGroup(), rules: emptyGroup(), no_ai: emptyGroup() };
  let open = 0;
  let closed = 0;
  let pnl = 0;
  let openPnl = 0;
  let wins = 0;
  let losses = 0;
  for (const r of rows) {
    const g = groups[shadowCategory(r.reason)] ?? groups.rules;
    g.count++;
    if (r.status === 'closed') {
      closed++;
      pnl += r.realized_pnl;
      g.closed++;
      g.pnl += r.realized_pnl;
      if (r.realized_pnl > 0) {
        wins++;
        g.wins++;
      } else if (r.realized_pnl < 0) {
        losses++;
        g.losses++;
      }
    } else {
      open++;
      openPnl += r.mark_pnl;
    }
  }
  for (const g of Object.values(groups)) g.pnl = round(g.pnl, 4);
  return {
    rows,
    open,
    closed,
    pnl: round(pnl, 4),
    open_pnl: round(openPnl, 4),
    wins,
    losses,
    groups,
    max_age_days: SHADOW_MAX_AGE_DAYS,
  };
}
