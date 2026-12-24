// Following: decide whether one parsed signal becomes a position, and size it.
//
// Kraken cash account rules (owner rules):
//  - Buys only: short signals are skipped.
//  - Cash only: max leverage is 1x (the account cannot borrow). Default position size is 100%
//    of free cash, so every clean LONG uses all free cash minus the fee.
//  - AI verdict is information only: it never blocks or triggers a trade.

import { allocateTakeProfits, round, sizePosition } from '../../lib/engine';
import { plannedEntry } from '../../lib/parser';
import type { Direction, PositionRow, Settings, SignalRow, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, mapPosition } from '../db';
import { getExchange } from '../exchange/registry';
import type { QuoteCurrency } from '../exchange/types';
import { loadKrakenCash, paperCash, pickCash } from './cash';
import { executeLiveEntry } from './live';
import type { KrakenQuote, PriceContext } from '../prices';

export async function followSignal(env: Env, settings: Settings, sig: SignalRow, ctx: PriceContext, manual = false): Promise<void> {
  const setStatus = async (status: string, note: string | null) => {
    await env.DB.prepare(`UPDATE signals SET follow_status = ?, follow_note = ? WHERE id = ?`).bind(status, note, sig.id).run();
  };
  if (sig.kind !== 'signal') {
    await setStatus(sig.kind === 'management' ? 'notice' : 'ignored', sig.kind === 'management' ? 'Management post. Not applied automatically.' : null);
    return;
  }
  const hardInvalid = sig.pair === null || sig.direction === null || sig.stop_loss === null || sig.take_profits.length === 0;
  if (hardInvalid || (sig.needs_review && !manual)) {
    await setStatus('needs_review', sig.issues.join('; ') || 'Low confidence parse');
    return;
  }
  if (sig.entry_type === null && sig.entry === null) {
    // Manual approval still needs a known entry (market or price).
    await setStatus('needs_review', 'Entry is missing (no price and no CMP/market keyword)');
    return;
  }
  if (!manual && !settings.follow_new) {
    await setStatus('not_followed', 'Auto-follow is off in settings. Use Approve & follow to take it manually.');
    return;
  }
  const pair = sig.pair as string;
  const direction = sig.direction as Direction;
  const stopLoss = sig.stop_loss as number;
  // Kraken cash account rule: only buys. A cash account cannot borrow coins to open a short.
  if (direction !== 'long') {
    await setStatus('skipped_spot_short', 'Kraken cash account can only buy. Short signals are not followed.');
    return;
  }
  const mode = settings.mode;
  let liveCash: { quote: QuoteCurrency; amount: number } | null = null;
  if (mode === 'live') {
    const ex = getExchange(env);
    if (!ex || !settings.live_confirmed_trade_only || !settings.live_enabled_at) {
      await setStatus('not_followed', 'Live mode is not ready (Kraken keys or confirmation missing)');
      return;
    }
    const read = await loadKrakenCash(env, 10_000);
    if (!read.ok) {
      await setStatus('needs_review', `Kraken cash balance could not be read: ${read.error}. No trade was taken.`);
      return;
    }
    liveCash = pickCash(read.cash);
    if (!liveCash) {
      await setStatus('skipped_no_cash', 'No USD, USDT or USDC cash in the Kraken account. No trade was taken.');
      return;
    }
    // Owner rule: the AI verdict is information only. Every clean long signal goes to live execution.
  }
  const dup = await env.DB.prepare(
    `SELECT id, status FROM positions WHERE pair = ? AND direction = ? AND ABS(stop_loss - ?) < 0.000000000001 AND status IN ('open', 'pending') AND mode = ?`,
  )
    .bind(pair, direction, stopLoss, mode)
    .first<{ id: number; status: string }>();
  if (dup) {
    await setStatus('skipped_duplicate', `Same trade already has an active ${mode} position #${dup.id}`);
    return;
  }

  const ref = await ctx.resolve(pair, liveCash?.quote as KrakenQuote | undefined);
  if (!ref) {
    await setStatus('skipped_no_price', `No Kraken ${liveCash?.quote ?? 'USD/USDT/USDC'} market found for ${pair}. No trade was taken.`);
    return;
  }
  const price = await ctx.price(ref);
  if (price === null || !(price > 0)) {
    await setStatus('skipped_no_price', `Kraken price unavailable for ${ref.symbol} right now. Try again with Sync now.`);
    return;
  }

  const plan = plannedEntry({ entryType: sig.entry_type, entry: sig.entry, entryLow: sig.entry_low, entryHigh: sig.entry_high, direction });
  let immediate: boolean;
  let entryForSize: number;
  if (mode === 'live' || sig.entry_type === 'market' || plan === null) {
    // Live orders are market buys paid from the cash balance, so they fill now.
    immediate = true;
    entryForSize = price;
  } else {
    entryForSize = plan;
    immediate = price <= plan;
  }

  const cash = mode === 'live' && liveCash ? liveCash.amount : await paperCash(env, settings);
  if (!(cash > 0)) {
    await setStatus(
      'skipped_no_cash',
      mode === 'live' ? 'No cash is free in the Kraken account. Close a position or add cash first.' : 'No free paper cash. Close or cancel a position first.',
    );
    return;
  }
  const size = sizePosition({
    cash,
    entryPrice: entryForSize,
    stopLoss,
    direction,
    feePct: settings.fee_pct,
    positionSizePct: settings.position_size_pct,
    riskCapPct: settings.risk_cap_pct,
  });
  if (!size.ok) {
    await setStatus('skipped_invalid', size.reason || 'Sizing failed');
    return;
  }
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) {
    await setStatus(
      'skipped_invalid',
      `Order ${round(size.notional, 2)} ${ref.quote} is below the Kraken minimum for ${ref.symbol} (${ref.costmin} ${ref.quote} or ${ref.ordermin} ${ref.base}). No trade was taken.`,
    );
    return;
  }

  // Keep only targets on the correct side of the entry that will be used.
  const validTpPrices = sig.take_profits.filter((tp) => (direction === 'long' ? tp > entryForSize : tp < entryForSize));
  const dropped = sig.take_profits.length - validTpPrices.length;
  if (validTpPrices.length === 0) {
    await setStatus('skipped_invalid', 'All take profits are on the wrong side of the entry');
    return;
  }
  const allocations = allocateTakeProfits(validTpPrices.length, settings.tp_weights);
  const tps: TakeProfit[] = validTpPrices.map((tp, i) => ({ price: tp, allocation: allocations[i], hitAt: null, hitPrice: null }));

  const now = new Date().toISOString();
  const status = immediate ? 'open' : 'pending';
  const entryPrice = immediate ? price : null;
  const entryFee = immediate ? size.entryFee : 0;
  const realized = immediate ? round(-entryFee, 8) : 0;
  const res = await env.DB.prepare(
    `INSERT INTO positions (mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, planned_entry, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, filled_at, last_checked_at, ai_provider, ai_model, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      mode,
      sig.id,
      sig.message_id,
      sig.channel,
      pair,
      ref.symbol,
      ref.source,
      direction,
      status,
      sig.entry_type ?? 'market',
      entryPrice,
      immediate ? null : plan,
      stopLoss,
      stopLoss,
      JSON.stringify(tps),
      1,
      size.leverageUsed,
      size.qty,
      size.qty,
      immediate ? size.notional : null,
      immediate ? size.margin : null,
      immediate ? round(size.qty * Math.abs(entryForSize - stopLoss), 8) : size.qty * Math.abs(entryForSize - stopLoss),
      realized,
      entryFee,
      immediate ? price : null,
      immediate ? now : null,
      immediate ? now : null,
      sig.ai_review?.provider ?? null,
      sig.ai_review?.model ?? null,
      dropped > 0 ? `${dropped} take profit(s) on the wrong side of entry were dropped` : null,
      now,
      now,
    )
    .run();
  const posId = Number(res.meta?.last_row_id ?? 0);
  const cashLabel = settings.position_size_pct >= 100 ? 'all free cash' : `${settings.position_size_pct}% of free cash`;
  const riskNote = settings.risk_cap_pct < 100 ? `, risk cap ${settings.risk_cap_pct}%` : '';
  if (immediate) {
    await addEvent(env, posId, 'opened', {
      ts: now,
      price,
      qty: size.qty,
      pnl: realized,
      message: `${manual ? 'Manually approved. ' : ''}Entered long ${pair} at ${price} with ${round(size.notional, 2)} ${mode === 'live' ? ref.quote : 'USD'} (${cashLabel}${riskNote}, max leverage 1x, no borrowing).`,
    });
  } else {
    await addEvent(env, posId, 'pending', {
      ts: now,
      price: plan,
      qty: size.qty,
      message: `${manual ? 'Manually approved. ' : ''}Waiting for a buy fill at ${plan}. Cash reserved: ${round(size.notional, 2)} USD.`,
    });
  }
  await setStatus('followed', `${mode === 'live' ? 'Live' : 'Paper'} position #${posId}`);

  if (mode === 'live') {
    const raw = await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(posId).first<Record<string, unknown>>();
    if (raw) await executeLiveEntry(env, mapPosition(raw) as PositionRow, ref);
  }
}
