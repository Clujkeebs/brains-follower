// Manual trades and limit orders, for the owner and for every member (paper and live).
//
// One ticket for everything the desk can do by hand:
//   - buy / long or sell / short, on the site's live venue: Kraken spot pairs with optional spot
//     margin (EXCHANGE=kraken, default) or Bybit USDT linear perpetuals (EXCHANGE=bybit: every
//     listed coin is long or short from 1x to 20x)
//   - market orders (fill at the current market price) and limit orders (rest until the price
//     reaches the limit, or 24 hours pass)
//   - the most leverage the venue allows for the pair, up to Settings → Trading → max leverage
//     (the default), or a lower whole number if the person asks for one
//   - the stop loss and the take profits from the person (no targets = one target at 2x risk)
//
// Paper orders never touch an exchange and always use Kraken public prices (perp-style engine).
// Live orders go to the person's own account on the configured venue: the owner's env keys for
// the owner desk, the member's own encrypted keys for a member desk. Paper limit orders fill when
// the Kraken price reaches the limit. Live limit orders are polled with the venue order status
// call. A limit order that is not filled in 24 hours is cancelled on the venue too.

import { allocateTakeProfits, feeFor, maxLeverageForStop, round, sizePosition } from '../../lib/engine';
import { worseFill } from '../../lib/fees';
import type { Direction, Mode, PositionRow, Settings, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, loadSettings, mapPosition, safeJson } from '../db';
import { getExchange, isPerpVenue, venueLabel } from '../exchange/registry';
import { floorToStep } from '../exchange/bybit';
import type { ExchangeAdapter } from '../exchange/types';
import { makePriceContext, type MarketRef, type PriceContext } from '../prices';
import { OWNER_ID } from './alerts';
import { loadLiveCash, paperCash, pickCash, type CashRead } from './cash';
import { ActionError, PENDING_TTL_MS } from './common';
import { hasUserExchange } from './keys';
import { executeLiveEntry, loadMemberLiveCash, memberExchange, rejectLivePosition } from './live';
import { mapMember } from './people';
import type { LogEntry } from './positions';
import { syncLiveStop } from './protect';
import { notifyTools } from './tools';

/** Live limit orders are polled at most this often between checks; a fill is noticed on the next check. */
export const LIMIT_TTL_MS = PENDING_TTL_MS;
const MAX_LOG = 20;

function parseDirection(raw: unknown): Direction {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'buy' || s === 'long') return 'long';
  if (s === 'sell' || s === 'short') return 'short';
  throw new ActionError('Side must be buy (long) or sell (short)');
}

function parseOrderType(raw: unknown): 'market' | 'limit' {
  const s = String(raw ?? 'market').trim().toLowerCase();
  if (s === 'market') return 'market';
  if (s === 'limit') return 'limit';
  throw new ActionError('Order type must be market or limit');
}

async function memberFreePaperCash(env: Env, userId: string, settings: Settings): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COALESCE(SUM(realized_pnl), 0) FROM member_positions WHERE user_id = ? AND status IN ('open', 'closed')) AS pnl,
       (SELECT COALESCE(SUM(COALESCE(margin, COALESCE(entry_price, planned_entry, 0) * qty)), 0) FROM member_positions WHERE user_id = ? AND status IN ('open', 'pending')) AS tied`,
  )
    .bind(userId, userId)
    .first<{ pnl: number; tied: number }>();
  return Math.max(0, round(settings.starting_equity + Number(row?.pnl ?? 0) - Number(row?.tied ?? 0), 8));
}

async function appendLog(env: Env, userId: string, posId: number, entry: LogEntry): Promise<void> {
  const raw = await env.DB.prepare(`SELECT log FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<{ log: string }>();
  if (!raw) return;
  const list = [...safeJson<LogEntry[]>(raw.log, []), entry].slice(-MAX_LOG);
  await env.DB.prepare(`UPDATE member_positions SET log = ? WHERE id = ? AND user_id = ?`).bind(JSON.stringify(list), posId, userId).run();
}

export interface ManualTradeResult {
  id: number;
  mode: Mode;
  message: string;
}

/**
 * Open a manual trade (market or limit) for the owner or a member.
 * `body`: { coin, side: 'buy'|'sell'|'long'|'short', order_type?: 'market'|'limit', limit_price?,
 *           amount?, percent?, leverage?, stop_loss, take_profits?: number[] }
 */
export async function openManualTrade(env: Env, userId: string, body: Record<string, unknown>): Promise<ManualTradeResult> {
  const owner = userId === OWNER_ID;
  const memberRow = owner ? null : await env.DB.prepare(`SELECT * FROM members WHERE user_id = ?`).bind(userId).first<Record<string, unknown>>();
  if (!owner && !memberRow) throw new ActionError('Join the desk first', 403);
  if (memberRow && memberRow.status !== 'active') throw new ActionError('The owner of this site has paused your account.', 403);
  const member = memberRow ? mapMember(env, memberRow, await hasUserExchange(env, userId)) : null;
  const settings: Settings = owner ? await loadSettings(env) : (member as NonNullable<typeof member>).settings;
  const mode: Mode = settings.mode;
  const live = mode === 'live';
  const perpVenue = isPerpVenue(env);
  const perpLive = live && perpVenue;
  const label = venueLabel(env);
  const marketLabel = live ? label : 'Kraken';
  if (live) {
    if (owner && (!settings.live_confirmed_trade_only || !settings.live_enabled_at)) throw new ActionError('Live mode is not ready. Turn it on in Settings → Live trading first.');
    if (!owner) {
      const exCheck = await memberExchange(env, userId);
      if (!exCheck) throw new ActionError(`Add your own ${label} API key and secret in Settings → My keys first.`);
      if (!settings.live_confirmed_trade_only || !settings.live_enabled_at) throw new ActionError('Turn on live trading in Settings → Live trading first.');
    }
  }

  const coinRaw = String(body.coin ?? '').trim().toUpperCase();
  if (!coinRaw) throw new ActionError('Choose a coin');
  const direction = parseDirection(body.side);
  const orderType = parseOrderType(body.order_type);
  const limitRaw = body.limit_price;
  let limitPrice: number | null = null;
  if (orderType === 'limit') {
    limitPrice = Number(limitRaw);
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) throw new ActionError('Enter a limit price above zero');
  }
  const stopLoss = Number(body.stop_loss);
  if (!Number.isFinite(stopLoss) || stopLoss <= 0) throw new ActionError('Enter a stop loss above zero');

  // Account, adapter and free cash.
  let ex: ExchangeAdapter | null = null;
  let cashRead: CashRead | null = null;
  let freeCash: number;
  if (live) {
    if (owner) {
      ex = getExchange(env);
      if (!ex) throw new ActionError(`Live mode is on but ${label} API keys are missing`);
      cashRead = await loadLiveCash(env, 0);
    } else {
      ex = await memberExchange(env, userId);
      if (!ex) throw new ActionError(`Add your own ${label} API key and secret in Settings → My keys first.`);
      cashRead = await loadMemberLiveCash(env, userId, 0);
    }
    if (!cashRead.ok) throw new ActionError(`${label} balance could not be read: ${cashRead.error}. No order was sent.`, 502);
    const picked = pickCash(cashRead.cash);
    if (!picked) throw new ActionError(`No USD, USDT or USDC cash in the ${label} account.`);
    freeCash = picked.amount;
  } else {
    freeCash = owner ? await paperCash(env, settings) : await memberFreePaperCash(env, userId, settings);
  }
  if (!(freeCash > 0)) throw new ActionError(live ? `No free cash in the ${label} account.` : 'No free practice cash.');

  const ctx = makePriceContext(env);
  const quote = live && cashRead && cashRead.ok ? pickCash(cashRead.cash)?.quote : undefined;
  // Live on a perpetual venue uses that venue's market, price and leverage rules. Paper and Kraken
  // live use Kraken public market data.
  const ref = perpLive ? await ctx.resolvePerp(coinRaw) : await ctx.resolve(coinRaw, quote);
  if (!ref) throw new ActionError(`No ${marketLabel} market found for ${coinRaw}.`);
  const marketPrice = await ctx.price(ref);
  if (marketPrice === null || !(marketPrice > 0)) throw new ActionError(`${marketLabel} price unavailable for ${ref.symbol} right now.`);

  // Paper market orders fill a little worse than the shown Kraken price when slippage is set.
  const paperSlip = !live && orderType === 'market' ? Math.max(0, Math.min(500, Number(settings.slippage_bps) || 0)) : 0;
  const entryRef = orderType === 'limit' ? (limitPrice as number) : paperSlip > 0 ? worseFill(marketPrice, direction, paperSlip, 'entry') : marketPrice;
  const levelsOk = direction === 'long' ? stopLoss < entryRef : stopLoss > entryRef;
  if (!levelsOk) {
    throw new ActionError(direction === 'long' ? `Stop loss must be below the entry price (${entryRef}) for a long trade` : `Stop loss must be above the entry price (${entryRef}) for a short trade`);
  }

  // Leverage: default = the most the pair allows for this side, capped by Settings and by the stop
  // distance. A lower whole number is allowed. Paper mode is a perp-style engine: leverage and
  // shorts work on every paper coin. A live perpetual venue (Bybit) is perp-style too: 1-20x long
  // and short on every listed market. Kraken live keeps its spot-margin rules.
  const venueMax = Math.max(1, Math.floor(Number(direction === 'long' ? ref.maxLeverageLong ?? 1 : ref.maxLeverageShort ?? 1) || 1));
  const pairMax = live ? venueMax : Math.max(2, venueMax);
  if (live && !perpVenue && direction === 'short' && pairMax < 2) throw new ActionError(`Kraken spot margin is not available for ${ref.pair} on the short side. Short trades need a margin-enabled pair.`);
  const levCap = maxLeverageForStop(pairMax, settings.max_leverage, entryRef, stopLoss);
  let leverage = levCap;
  // 0, '', null and undefined all mean "the most the pair allows" (as documented in the README).
  const wantedLev = Number(body.leverage);
  if (body.leverage !== undefined && body.leverage !== null && body.leverage !== '' && wantedLev !== 0) {
    if (!Number.isFinite(wantedLev) || !Number.isInteger(wantedLev) || wantedLev < 1 || wantedLev > levCap) {
      throw new ActionError(`Leverage for this trade must be a whole number between 1x and ${levCap}x (the leverage limit for ${ref.pair} in this mode and the stop distance)`);
    }
    if (live && !perpVenue && direction === 'short' && wantedLev < 2) throw new ActionError('A live short trade needs at least 2x leverage (Kraken spot margin)');
    leverage = wantedLev;
  }

  // Take profits: default one target at 2x risk. Nearest first.
  let tpPrices = (Array.isArray(body.take_profits) ? body.take_profits : []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
  if (tpPrices.length === 0) {
    const risk = Math.abs(entryRef - stopLoss);
    tpPrices = [round(direction === 'long' ? entryRef + 2 * risk : entryRef - 2 * risk, 8)];
  }
  if (tpPrices.some((p) => (direction === 'long' ? p <= entryRef : p >= entryRef))) {
    throw new ActionError(direction === 'long' ? `Take profits must be above the entry price (${entryRef})` : `Take profits must be below the entry price (${entryRef})`);
  }
  if (tpPrices.length > 4) throw new ActionError('Use up to 4 take profits');
  tpPrices = [...new Set(tpPrices)].sort((a, b) => (direction === 'long' ? a - b : b - a));

  // Cash to use: amount, percent of free cash, or all free cash.
  let budget = freeCash;
  if (body.percent !== undefined && body.percent !== null && body.percent !== '') {
    const p = Number(body.percent);
    if (!Number.isFinite(p) || p <= 0 || p > 100) throw new ActionError('Percent must be between 1 and 100');
    budget = (freeCash * p) / 100;
  }
  if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
    const a = Number(body.amount);
    if (!Number.isFinite(a) || a <= 0) throw new ActionError('Enter an amount above zero');
    if (a > freeCash + 1e-9) throw new ActionError(`That is more than your free ${live ? label : 'practice'} cash (${round(freeCash, 2)} USD)`);
    budget = a;
  }
  let size = sizePosition({
    cash: budget,
    entryPrice: entryRef,
    stopLoss,
    direction,
    feePct: settings.fee_pct,
    positionSizePct: 100,
    riskCapPct: 100,
    leverage,
  });
  if (!size.ok) throw new ActionError(size.reason || 'The trade size could not be worked out');
  // Live perpetuals trade in whole lot steps: round the quantity down to the venue step and
  // recompute notional, margin and fee from the quantity that will really be sent.
  if (perpLive && ref.qtyStep) {
    const stepQty = floorToStep(size.qty, ref.qtyStep);
    if (!(stepQty > 0)) throw new ActionError(`Order is below the ${marketLabel} minimum for ${ref.symbol}`);
    const notional = round(stepQty * entryRef, 8);
    size = {
      ...size,
      qty: stepQty,
      notional,
      margin: round(notional / leverage, 8),
      riskAmount: round(stepQty * Math.abs(entryRef - stopLoss), 8),
      entryFee: feeFor(notional, settings.fee_pct),
    };
  }
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) {
    throw new ActionError(`Order ${round(size.notional, 2)} ${ref.quote} is below the ${marketLabel} minimum for ${ref.symbol} (${ref.costmin} ${ref.quote} or ${ref.ordermin} ${ref.base})`);
  }

  const allocations = allocateTakeProfits(tpPrices.length, settings.tp_weights);
  const tps: TakeProfit[] = tpPrices.map((price, i) => ({ price, allocation: allocations[i], hitAt: null, hitPrice: null }));
  // Optional trailing stop: 0/empty = off; otherwise the trail distance in percent (max 50).
  let trailingPct: number | null = null;
  if (body.trailing_stop_pct !== undefined && body.trailing_stop_pct !== null && body.trailing_stop_pct !== '') {
    const t = Number(body.trailing_stop_pct);
    if (!Number.isFinite(t) || t < 0 || t > 50) throw new ActionError('Trailing stop must be between 0 (off) and 50 percent');
    if (t > 0) trailingPct = t;
  }
  const now = new Date().toISOString();
  const levText =
    leverage > 1
      ? `${leverage}x ${direction === 'short' ? 'short' : 'long'}${live ? (perpVenue ? ` (${label} perpetual)` : ' (Kraken spot margin)') : ''}`
      : perpLive
        ? `1x ${direction === 'short' ? 'short' : 'long'} (${label} perpetual)`
        : '1x cash';
  const sideWord = direction === 'long' ? 'Buy' : 'Short';
  const slipNote = paperSlip > 0 ? ` Paper fill includes ${paperSlip} bps slippage.` : '';

  // Paper limit order that the price has already reached: fill it now at the limit.
  let pending = orderType === 'limit';
  if (pending && !live) {
    const crossed = direction === 'long' ? marketPrice <= entryRef : marketPrice >= entryRef;
    if (crossed) pending = false;
  }

  let exchangeOrderId: string | null = null;
  let liveFailure: { error: string; rejected: boolean } | null = null;
  if (pending && live && ex) {
    const limitSide: 'BUY' | 'SELL' = direction === 'long' ? 'BUY' : 'SELL';
    if (!ex.placeLimitOrder) throw new ActionError('This exchange adapter cannot place limit orders');
    const r = await ex.placeLimitOrder({
      symbol: ref.symbol,
      side: limitSide,
      qty: size.qty,
      limitPrice: entryRef,
      leverage,
      base: ref.base,
      lotDecimals: ref.lotDecimals,
      pairDecimals: ref.pairDecimals,
      qtyStep: ref.qtyStep,
      priceTick: ref.priceTick,
      timeInForce: 'GTC',
    });
    if (!r.ok) throw new ActionError(`${label} rejected the limit order: ${r.error || 'unknown error'}`, 502);
    exchangeOrderId = r.data?.orderId || null;
  }

  const entryType: 'market' | 'limit' = orderType;
  const noteBase = `${owner ? 'Manual' : 'Member'} ${pending ? 'limit' : 'market'} ${sideWord} ${ref.pair} (${levText}) with ${round(size.notional, 2)} ${live ? ref.quote : 'USD'} notional, ${round(size.margin, 2)} margin${size.liquidationPrice ? `, approximate liquidation ${round(size.liquidationPrice, 6)}` : ''}.${slipNote}`;
  const openFee = pending ? 0 : size.entryFee;
  const realized = pending ? 0 : round(-size.entryFee, 8);
  const status: 'open' | 'pending' = pending ? 'pending' : 'open';
  const entryPrice = pending ? null : entryRef;
  const plannedEntry = pending ? entryRef : null;
  const filledAt = pending ? null : now;
  let posId: number;
  // Cash tied by this order: the margin for a market trade, or the margin at the limit price for a limit order.
  const marginTied = pending ? round((size.qty * entryRef) / leverage, 8) : size.margin;

  if (owner) {
    const res = await env.DB.prepare(
      `INSERT INTO positions (mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, planned_entry, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, exchange_order_id, filled_at, last_checked_at, note, trailing_stop_pct, created_at, updated_at)
       VALUES (?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        mode, ref.pair, ref.symbol, ref.source, direction, status, entryType, entryPrice, plannedEntry, stopLoss, stopLoss, JSON.stringify(tps),
        leverage, leverage, size.qty, size.qty, size.notional, marginTied, round(size.qty * Math.abs(entryRef - stopLoss), 8),
        realized, openFee, entryRef, exchangeOrderId, filledAt, now, pending ? 'PENDING' : null, trailingPct, now, now,
      )
      .run();
    posId = Number(res.meta?.last_row_id ?? 0);
    await addEvent(env, posId, pending ? 'order_placed' : 'opened', {
      ts: now,
      price: entryRef,
      qty: size.qty,
      pnl: realized,
      message: pending
        ? `${noteBase} Limit order placed${exchangeOrderId ? ` on ${live ? label : 'Kraken'} (#${exchangeOrderId})` : ''}. It fills when the price reaches ${entryRef} and is cancelled after 24 hours.`
        : `${noteBase} Filled at market ${entryRef}.`,
    });
  } else {
    const logEntry: LogEntry = {
      ts: now,
      type: pending ? 'order_placed' : 'opened',
      price: entryRef,
      qty: size.qty,
      pnl: realized,
      message: pending
        ? `${noteBase} Limit order placed. It fills when the price reaches ${entryRef} and is cancelled after 24 hours.`
        : `You opened ${direction === 'long' ? 'a long' : 'a short'} on ${ref.pair} at ${entryRef} with ${round(size.notional, 2)} ${live ? ref.quote : 'USD'} notional (${levText}).`,
    };
    const res = await env.DB.prepare(
      `INSERT INTO member_positions (user_id, log, mode, signal_id, message_id, channel, pair, symbol, price_source, direction, status, entry_type, entry_price, planned_entry, stop_loss, initial_stop_loss, take_profits, leverage, leverage_used, qty, initial_qty, notional, margin, risk_amount, realized_pnl, fees, current_price, exchange_order_id, filled_at, last_checked_at, note, trailing_stop_pct, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        userId, JSON.stringify([logEntry]), mode, ref.pair, ref.symbol, ref.source, direction, status, entryType, entryPrice, plannedEntry, stopLoss, stopLoss, JSON.stringify(tps),
        leverage, leverage, size.qty, size.qty, size.notional, marginTied, round(size.qty * Math.abs(entryRef - stopLoss), 8),
        realized, openFee, entryRef, exchangeOrderId, filledAt, now, pending ? 'PENDING' : null, trailingPct, now, now,
      )
      .run();
    posId = Number(res.meta?.last_row_id ?? 0);
  }

  // Live market order: send it to Kraken now. A rejected order leaves no open position.
  if (!pending && live && ex) {
    const raw = owner
      ? await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(posId).first<Record<string, unknown>>()
      : await env.DB.prepare(`SELECT * FROM member_positions WHERE id = ? AND user_id = ?`).bind(posId, userId).first<Record<string, unknown>>();
    const pos = mapPosition(raw as Record<string, unknown>);
    const sent = await executeLiveEntry(env, pos, ref, ex, userId);
    if (!sent.ok) {
      liveFailure = { error: sent.error, rejected: sent.rejected };
      // Only a clear Kraken refusal means no order exists. A network or HTTP error leaves the state unknown.
      const reason = sent.rejected
        ? `Manual order rejected: ${sent.error}`
        : `Manual order failed: ${sent.error}. ${label} did not clearly reject it (network or HTTP error), so the order state is unknown. Check ${label} open orders and trades before trading ${ref.pair} again.`;
      await rejectLivePosition(env, pos, reason, userId);
    } else {
      await env.DB.prepare(owner ? `UPDATE positions SET note = ? WHERE id = ?` : `UPDATE member_positions SET note = ? WHERE id = ? AND user_id = ?`)
        .bind(...(owner ? [noteBase, posId] : [noteBase, posId, userId]))
        .run();
    }
  }
  if (liveFailure) {
    throw new ActionError(
      liveFailure.rejected
        ? `${label} rejected the order: ${liveFailure.error}`
        : `${label} did not confirm the order: ${liveFailure.error}. The order state is unknown. Check ${label} open orders and trades before you try again.`,
      502,
    );
  }

  const what = `${pending ? 'Limit order placed' : direction === 'long' ? 'Long opened' : 'Short opened'}: ${ref.pair} at ${entryRef}, ${levText}, ${round(size.notional, 2)} ${live ? ref.quote : 'USD'} notional, ${round(size.margin, 2)} margin${size.liquidationPrice ? `, approximate liquidation ${round(size.liquidationPrice, 6)}` : ''}.`;
  // Tell the owner's connected tools about a new owner trade. Never blocks the trade.
  if (owner && !pending) {
    await notifyTools(
      env,
      'trade_opened',
      { position_id: posId, mode, pair: ref.pair, direction, price: entryRef, notional: round(size.notional, 2), margin: round(size.margin, 2), leverage },
      `${direction === 'long' ? 'Long' : 'Short'} ${ref.pair} opened at ${entryRef} (${live ? 'live' : 'paper'}, ${levText}, ${round(size.notional, 2)} ${live ? ref.quote : 'USD'} notional).`,
    );
  }
  return { id: posId, mode, message: pending ? `${what} It fills when the price reaches ${entryRef} and is cancelled after 24 hours.` : what };
}

// ---------------------------------------------------------------------------
// Limit orders: fills, polling and cancellation
// ---------------------------------------------------------------------------

/** Mark a pending limit order as filled at `fillPrice`, with the fee and the final size. */
async function fillPending(env: Env, pos: PositionRow, fillPrice: number, nowIso: string, userId: string, executedQty: number, feePct: number): Promise<void> {
  const owner = userId === OWNER_ID;
  const partial = executedQty > 0 && executedQty < pos.qty;
  const qty = partial ? executedQty : pos.qty;
  const notional = round(qty * fillPrice, 8);
  const lev = Math.max(1, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1));
  const margin = round(notional / lev, 8);
  const fee = feeFor(notional, feePct);
  const realized = round(-fee, 8);
  const risk = round(qty * Math.abs(fillPrice - pos.stop_loss), 8);
  const venueName = pos.price_source === 'bybit' ? 'Bybit' : 'Kraken';
  const perpFill = pos.price_source === 'bybit';
  const levText = lev > 1 || perpFill ? `${lev}x leverage` : 'cash, 1x';
  const partialText = partial ? ` ${venueName} filled part of the order (${executedQty} of ${pos.qty}); the rest was cancelled.` : '';
  const note = `Limit order filled at ${fillPrice}. ${round(notional, 2)} notional, ${levText}.${partialText}`;
  if (owner) {
    await env.DB.prepare(
      `UPDATE positions SET status = 'open', entry_price = ?, planned_entry = NULL, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, realized_pnl = ?, fees = ?, current_price = ?, filled_at = ?, last_checked_at = ?, note = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(fillPrice, qty, qty, notional, margin, risk, realized, fee, fillPrice, nowIso, nowIso, note, nowIso, pos.id)
      .run();
    await addEvent(env, pos.id, 'filled', { ts: nowIso, price: fillPrice, qty, pnl: realized, message: `Limit ${pos.direction} ${pos.pair} filled at ${fillPrice}. ${round(notional, 2)} notional, ${levText}.${partialText}` });
  } else {
    await env.DB.prepare(
      `UPDATE member_positions SET status = 'open', entry_price = ?, planned_entry = NULL, qty = ?, initial_qty = ?, notional = ?, margin = ?, risk_amount = ?, realized_pnl = ?, fees = ?, current_price = ?, filled_at = ?, last_checked_at = ?, note = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
    )
      .bind(fillPrice, qty, qty, notional, margin, risk, realized, fee, fillPrice, nowIso, nowIso, note, nowIso, pos.id, userId)
      .run();
    await appendLog(env, userId, pos.id, { ts: nowIso, type: 'filled', price: fillPrice, qty, pnl: realized, message: `Limit ${pos.direction} ${pos.pair} filled at ${fillPrice}. ${round(notional, 2)} notional, ${levText}.${partialText}` });
  }
  if (perpFill) {
    // A filled live limit order now holds a real Bybit position: place the exchange-side stop.
    try {
      await syncLiveStop(env, userId, { ...pos, mode: 'live', status: 'open', entry_price: fillPrice, qty });
    } catch {
      /* best effort: the desk still tracks the stop itself */
    }
  }
  if (owner) {
    await notifyTools(
      env,
      'trade_filled',
      { position_id: pos.id, pair: pos.pair, direction: pos.direction, price: fillPrice, qty, notional: round(notional, 2), leverage: lev, mode: pos.mode },
      `Limit ${pos.direction} ${pos.pair} filled at ${fillPrice} (${pos.mode}, ${lev > 1 ? `${lev}x` : '1x'}, ${round(notional, 2)} notional).`,
    );
  }
}

async function markPendingCancelled(env: Env, pos: PositionRow, userId: string, reason: string, message: string, nowIso: string): Promise<void> {
  const owner = userId === OWNER_ID;
  if (owner) {
    await env.DB.prepare(`UPDATE positions SET status = 'cancelled', closed_at = ?, close_reason = ?, last_checked_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
      .bind(nowIso, reason, nowIso, nowIso, pos.id)
      .run();
    await addEvent(env, pos.id, 'cancelled', { ts: nowIso, message });
  } else {
    await env.DB.prepare(`UPDATE member_positions SET status = 'cancelled', closed_at = ?, close_reason = ?, last_checked_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'`)
      .bind(nowIso, reason, nowIso, nowIso, pos.id, userId)
      .run();
    await appendLog(env, userId, pos.id, { ts: nowIso, type: 'cancelled', price: null, qty: null, pnl: null, message });
  }
}

async function pendingExchange(env: Env, userId: string): Promise<ExchangeAdapter | null> {
  return userId === OWNER_ID ? getExchange(env) : memberExchange(env, userId);
}

/**
 * Check one limit order that was placed by hand (owner: signal_id NULL; members: all pending):
 *   - live: ask Kraken (QueryOrders) if it filled, was cancelled or is still open
 *   - paper: fill when the Kraken price reaches the limit (long: price <= limit, short: price >= limit)
 *   - cancel after 24 hours without a fill (a live order is cancelled on Kraken first)
 */
export async function checkManualPending(env: Env, pos: PositionRow, ref: MarketRef, ctx: PriceContext, now: number, settings: Settings, userId: string = OWNER_ID): Promise<void> {
  if (pos.status !== 'pending') return;
  const nowIso = new Date(now).toISOString();
  const limit = pos.planned_entry;
  if (limit === null) return;
  const live = pos.mode === 'live';
  const ex = live ? await pendingExchange(env, userId) : null;
  if (live && pos.exchange_order_id) {
    if (!ex) return; // keys missing right now: try again on the next check
    if (ex.getOrder) {
      const st = await ex.getOrder(pos.exchange_order_id, pos.symbol ?? undefined);
      const order = st.ok ? st.data : null;
      if (order) {
        const done = order.status === 'closed' || order.status === 'canceled' || order.status === 'expired';
        if (done && order.volExec > 0) {
          // Closed with a fill, or partly filled then cancelled/expired: keep the executed part as an open position.
          await fillPending(env, pos, order.price ?? limit, nowIso, userId, order.volExec, settings.fee_pct);
          return;
        }
        if (done) {
          const venueName = pos.price_source === 'bybit' ? 'Bybit' : 'Kraken';
          await markPendingCancelled(env, pos, userId, 'cancelled_exchange', `${venueName} closed the limit order without a fill${pos.exchange_order_id ? ` (#${pos.exchange_order_id})` : ''}.`, nowIso);
          return;
        }
      }
    }
  }
  if (!live) {
    const price = await ctx.price(ref);
    if (price !== null && price > 0) {
      const crossed = pos.direction === 'long' ? price <= limit : price >= limit;
      if (crossed) {
        // A paper limit order that rests until the price reaches it fills as a maker (maker fee).
        await fillPending(env, pos, limit, nowIso, userId, pos.qty, settings.maker_fee_pct);
        return;
      }
    }
  }
  const created = Date.parse(pos.created_at);
  if (Number.isFinite(created) && now - created > LIMIT_TTL_MS) {
    if (live && ex && pos.exchange_order_id) {
      if (ex.cancelOrder) {
        const c = await ex.cancelOrder(pos.exchange_order_id, pos.symbol ?? undefined);
        if (!c.ok) return; // the venue did not confirm the cancel: keep it pending and retry next check
      }
    }
    await markPendingCancelled(env, pos, userId, 'expired', 'Limit order was not filled within 24 hours. Order cancelled.', nowIso);
  }
}

/** Cancel a pending limit order by hand. A live order is cancelled on Kraken first. */
export async function cancelPendingManual(env: Env, pos: PositionRow, userId: string = OWNER_ID): Promise<void> {
  if (pos.status !== 'pending') throw new ActionError('Only pending limit orders can be cancelled');
  const live = pos.mode === 'live';
  const ex = live ? await pendingExchange(env, userId) : null;
  if (live && pos.exchange_order_id) {
    const label = venueLabel(env);
    if (!ex || !ex.cancelOrder) throw new ActionError(`${label} keys are missing, so the order could not be cancelled on ${label}`);
    const c = await ex.cancelOrder(pos.exchange_order_id, pos.symbol ?? undefined);
    if (!c.ok) {
      // It may have filled (or expired) a moment ago: check before saying it failed.
      const st = ex.getOrder ? await ex.getOrder(pos.exchange_order_id, pos.symbol ?? undefined) : null;
      const order = st && st.ok ? st.data : null;
      const done = order && (order.status === 'closed' || order.status === 'canceled' || order.status === 'expired');
      if (!done) {
        throw new ActionError(`${label} did not cancel the order: ${c.error || 'unknown error'}`, 502);
      }
      if (order.volExec > 0) {
        // The order already filled on the venue: keep the executed part as an open position.
        const settings = await loadSettings(env);
        await fillPending(env, pos, order.price ?? pos.planned_entry ?? 0, new Date().toISOString(), userId, order.volExec, settings.fee_pct);
        return;
      }
      // Closed with no fill by the venue itself (expired or cancelled elsewhere).
      await markPendingCancelled(env, pos, userId, 'cancelled_exchange', `${label} closed the limit order without a fill${pos.exchange_order_id ? ` (#${pos.exchange_order_id})` : ''}.`, new Date().toISOString());
      return;
    }
  }
  const nowIso = new Date().toISOString();
  await markPendingCancelled(env, pos, userId, 'cancelled_manual', 'Limit order cancelled by hand.', nowIso);
}

