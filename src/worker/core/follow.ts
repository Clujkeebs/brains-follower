// Following: decide whether one parsed signal becomes a position, size it, and let the AI make the call.
//
// Entry rule: every entry is a market order at the current Kraken price. Paper positions fill
// at once at that price; live positions send a Kraken market buy for the free cash.
//
// AI trade call (core/exec.ts): for every clean LONG signal the AI locks a call (execute / skip)
// and then re-checks that call with fresh Kraken market facts. The desk applies the final call:
//   execute -> open the position at market; skip -> no trade (signal status ai_skipped).
//   No AI answer on either pass -> no trade (signal status ai_unavailable).
// Manual approval by the owner (Approve & follow, manual = true) is the owner's own call and
// skips the AI trade call and the desk rules.
// Desk rules (Settings → Desk rules, all optional): max open positions, max new trades per UTC
// day and minimum reward:risk are checked before the AI call (status skipped_invalid with an
// 'Owner rule:' note); the minimum AI confidence is checked on the final re-check call
// (status ai_skipped); the custom rules text goes into both AI prompts.
// If a live market buy fails, the AI fill rescue (core/rescue.ts) decides: retry or cancel.
//
// Kraken cash account rules (owner rules):
//  - Buys only: short signals are skipped.
//  - Cash only: max leverage is 1x (the account cannot borrow). Default position size is 100%
//    of free cash, so every clean LONG uses all free cash minus the fee.
//  - The AI never changes the stop loss, the take profits or the size.

import { allocateTakeProfits, round, sizePosition } from '../../lib/engine';
import type { Direction, PositionRow, Settings, SignalRow, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, mapPosition } from '../db';
import { getExchange } from '../exchange/registry';
import type { QuoteCurrency } from '../exchange/types';
import { loadKrakenCash, paperCash, pickCash } from './cash';
import { aiCallShort, aiCallSummary, runEntryCall, saveAiCall } from './exec';
import { executeLiveEntry } from './live';
import { rescueLiveBuyFailure } from './rescue';
import type { KrakenQuote, PriceContext } from '../prices';

async function postTextFor(env: Env, sig: SignalRow): Promise<string> {
  const channel = sig.channel || 'brainssignals';
  const row = await env.DB.prepare(`SELECT text FROM posts WHERE uid = ?`).bind(`${channel}:${sig.message_id}`).first<{ text: string }>();
  return row?.text ?? '';
}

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
    // Live mode: every clean long signal goes to the AI trade call below, then to Kraken on execute.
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
  const firstPrice = await ctx.price(ref);
  if (firstPrice === null || !(firstPrice > 0)) {
    await setStatus('skipped_no_price', `Kraken price unavailable for ${ref.symbol} right now. Try again with Sync now.`);
    return;
  }
  let price: number = firstPrice;

  // Every entry is a market order at the current Kraken price: limit and range signals fill now too.
  const cash = mode === 'live' && liveCash ? liveCash.amount : await paperCash(env, settings);
  if (!(cash > 0)) {
    await setStatus(
      'skipped_no_cash',
      mode === 'live' ? 'No cash is free in the Kraken account. Close a position or add cash first.' : 'No free paper cash. Close or cancel a position first.',
    );
    return;
  }
  let size = sizePosition({
    cash,
    entryPrice: price,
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

  // Keep only targets on the correct side of the market entry.
  let validTpPrices = sig.take_profits.filter((tp) => (direction === 'long' ? tp > price : tp < price));
  let dropped = sig.take_profits.length - validTpPrices.length;
  if (validTpPrices.length === 0) {
    await setStatus('skipped_invalid', 'All take profits are at or below the market entry');
    return;
  }

  const now = new Date().toISOString();

  // Owner desk rules (numeric): checked on automatic follows only, before any AI call.
  const minConfPct = Math.max(0, Math.min(100, Number(settings.min_ai_confidence_pct ?? 0) || 0));
  const minRr = Math.max(0, Number(settings.min_reward_risk ?? 0) || 0);
  const maxOpen = Math.max(0, Math.round(Number(settings.max_open_positions ?? 0) || 0));
  const maxPerDay = Math.max(0, Math.round(Number(settings.max_trades_per_day ?? 0) || 0));
  const customRules = (settings.custom_rules ?? '').trim().slice(0, 1000) || null;
  if (!manual) {
    if (maxOpen > 0) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND status = 'open'`).bind(mode).first<{ n: number }>();
      const openCount = Number(row?.n ?? 0);
      if (openCount >= maxOpen) {
        await setStatus('skipped_invalid', `Owner rule: ${openCount} open position(s) in ${mode} mode and the limit is ${maxOpen}. No trade was taken.`);
        return;
      }
    }
    if (maxPerDay > 0) {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND created_at >= ?`).bind(mode, dayStart.toISOString()).first<{ n: number }>();
      const dayCount = Number(row?.n ?? 0);
      if (dayCount >= maxPerDay) {
        await setStatus('skipped_invalid', `Owner rule: ${dayCount} new trade(s) in ${mode} mode today (UTC) and the limit is ${maxPerDay}. No trade was taken.`);
        return;
      }
    }
    if (minRr > 0) {
      const firstTp = validTpPrices[0];
      const rr = price > stopLoss ? (firstTp - price) / (price - stopLoss) : 0;
      if (!(rr >= minRr)) {
        await setStatus('skipped_invalid', `Owner rule: reward:risk ${round(rr, 2)} to the first target is below the minimum ${minRr}. No trade was taken.`);
        return;
      }
    }
  }

  // AI trade call (automatic follow): pass 1 locks execute/skip, pass 2 re-checks it with fresh facts.
  // Manual approval by the owner skips the AI call: the owner's press is the call.
  let call = null;
  if (!manual) {
    const openRows = (
      await env.DB.prepare(`SELECT pair, entry_price, current_price FROM positions WHERE mode = ? AND status = 'open' ORDER BY id`).bind(mode).all<Record<string, unknown>>()
    ).results;
    const openPositions = (openRows ?? []).slice(0, 6).map((r) => {
      const e = Number(r.entry_price);
      const c = Number(r.current_price);
      const pnlPct = Number.isFinite(e) && e > 0 && Number.isFinite(c) && c > 0 ? round(((c - e) / e) * 100, 2) : null;
      return { pair: String(r.pair), pnlPct };
    });
    call = await runEntryCall(env, {
      sig,
      postText: await postTextFor(env, sig),
      mode,
      settings,
      ref,
      price,
      stopLoss,
      takeProfits: validTpPrices,
      droppedTakeProfits: dropped,
      freeCash: cash,
      notional: size.notional,
      qty: size.qty,
      openPositions,
      ownerRules: customRules,
    });
    await saveAiCall(env, sig.id, call);
    if (call.final !== 'execute') {
      await setStatus(call.lock === null ? 'ai_unavailable' : 'ai_skipped', aiCallSummary(call));
      return;
    }
    if (minConfPct > 0) {
      const confPct = Math.round((call.recheck?.confidence ?? 0) * 100);
      if (confPct < minConfPct) {
        await setStatus('ai_skipped', `Owner rule: AI re-check confidence ${confPct}% is below the minimum ${minConfPct}%. No trade was taken.`);
        return;
      }
    }
    // The re-check answered EXECUTE at the fresh price it saw. Execute at that price, not the
    // pre-AI price: run every code check again at it, and take no trade if any check fails.
    const execPrice = call.recheck_price;
    if (execPrice === null || !(execPrice > 0)) {
      await setStatus('skipped_invalid', 'AI call EXECUTE, but the fresh price for the re-check was missing. No trade was taken.');
      return;
    }
    if (!(stopLoss < execPrice)) {
      await setStatus(
        'skipped_invalid',
        `AI call EXECUTE, but the price moved to ${execPrice} during the call and the stop loss ${stopLoss} is no longer below the market entry. No trade was taken.`,
      );
      return;
    }
    const movedTps = sig.take_profits.filter((tp) => tp > execPrice);
    if (movedTps.length === 0) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but the price moved to ${execPrice} during the call and no take profit is above it. No trade was taken.`);
      return;
    }
    const execSize = sizePosition({
      cash,
      entryPrice: execPrice,
      stopLoss,
      direction,
      feePct: settings.fee_pct,
      positionSizePct: settings.position_size_pct,
      riskCapPct: settings.risk_cap_pct,
    });
    if (!execSize.ok) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but sizing failed at the new price ${execPrice}: ${execSize.reason || 'sizing failed'}. No trade was taken.`);
      return;
    }
    if ((ref.costmin > 0 && execSize.notional < ref.costmin) || (ref.ordermin > 0 && execSize.qty < ref.ordermin)) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but at the new price ${execPrice} the order is below the Kraken minimum. No trade was taken.`);
      return;
    }
    // The owner's reward:risk rule is checked again at the price the trade will really pay.
    if (minRr > 0) {
      const movedRr = execPrice > stopLoss ? (movedTps[0] - execPrice) / (execPrice - stopLoss) : 0;
      if (!(movedRr >= minRr)) {
        await setStatus('skipped_invalid', `Owner rule: reward:risk ${round(movedRr, 2)} at the new price ${execPrice} is below the minimum ${minRr}. No trade was taken.`);
        return;
      }
    }
    price = execPrice;
    size = execSize;
    validTpPrices = movedTps;
    dropped = sig.take_profits.length - movedTps.length;
  }

  const noteParts: string[] = [];
  if (dropped > 0) noteParts.push(`${dropped} take profit(s) at or below the market entry were dropped`);
  if (sig.entry_type && sig.entry_type !== 'market') noteParts.push(`Signal gave a ${sig.entry_type} entry; filled as a market order`);
  if (call) noteParts.push(aiCallShort(call));

  const allocations = allocateTakeProfits(validTpPrices.length, settings.tp_weights);
  const tps: TakeProfit[] = validTpPrices.map((tp, i) => ({ price: tp, allocation: allocations[i], hitAt: null, hitPrice: null }));
  const entryFee = size.entryFee;
  const realized = round(-entryFee, 8);
  const aiPass = call ? (call.recheck ?? call.lock) : null;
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
      'open',
      'market',
      price,
      null,
      stopLoss,
      stopLoss,
      JSON.stringify(tps),
      1,
      size.leverageUsed,
      size.qty,
      size.qty,
      size.notional,
      size.margin,
      round(size.qty * Math.abs(price - stopLoss), 8),
      realized,
      entryFee,
      price,
      now,
      now,
      aiPass?.provider ?? sig.ai_review?.provider ?? null,
      aiPass?.model ?? sig.ai_review?.model ?? null,
      noteParts.length > 0 ? noteParts.join('. ') : null,
      now,
      now,
    )
    .run();
  const posId = Number(res.meta?.last_row_id ?? 0);
  const cashLabel = settings.position_size_pct >= 100 ? 'all free cash' : `${settings.position_size_pct}% of free cash`;
  const riskNote = settings.risk_cap_pct < 100 ? `, risk cap ${settings.risk_cap_pct}%` : '';
  const callLine =
    call && call.lock && call.recheck
      ? ` Trader AI: ${call.final === 'execute' ? 'EXECUTE' : 'SKIP'}${call.reversed ? ` (re-check reversed the locked ${call.lock.call})` : `, re-check confirmed (${Math.round(call.recheck.confidence * 100)}%)`}.`
      : '';
  await addEvent(env, posId, 'opened', {
    ts: now,
    price,
    qty: size.qty,
    pnl: realized,
    message: `${manual ? 'Manually approved. ' : ''}Entered long ${pair} at market ${price} with ${round(size.notional, 2)} ${mode === 'live' ? ref.quote : 'USD'} (${cashLabel}${riskNote}, max leverage 1x, no borrowing).${callLine}`,
  });
  await setStatus('followed', `${mode === 'live' ? 'Live' : 'Paper'} position #${posId}`);

  if (mode === 'live') {
    const raw = await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(posId).first<Record<string, unknown>>();
    if (raw) {
      const pos = mapPosition(raw) as PositionRow;
      const res = await executeLiveEntry(env, pos, ref);
      if (!res.ok) await rescueLiveBuyFailure(env, settings, pos, ref, ctx, res.error, new Date().toISOString(), res.rejected);
    }
  }
}
