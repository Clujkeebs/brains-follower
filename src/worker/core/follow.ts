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
// Leverage and direction rules:
//  - Every trade uses the most leverage it can: the pair's Kraken spot-margin maximum (AssetPairs
//    leverage_buy / leverage_sell), capped by Settings → Trading → max leverage (default 20x) and
//    by the stop distance, so the stop loss is hit before the approximate liquidation price.
//  - Long and short are both followed when Kraken offers margin on the pair. A pair without
//    margin trades at 1x (cash) and short signals on it are skipped (skipped_spot_short).
//  - Leverage only changes the margin that is tied up: the notional (qty × price) is the same as
//    at 1x, so the fee, stop and targets stay where the signal put them. Default position size is
//    100% of free cash, so every clean trade uses all free cash as margin minus the fee.
//  - The AI never changes the stop loss, the take profits, the direction or the size.

import { allocateTakeProfits, feeFor, maxLeverageForStop, round, sizePosition } from '../../lib/engine';
import { worseFill } from '../../lib/fees';
import type { Direction, PositionRow, Settings, ShadowReason, SignalRow, TakeProfit } from '../../lib/types';
import type { Env } from '../env';
import { addEvent, mapPosition, mapSignal } from '../db';
import { getExchange, isPerpVenue, venueLabel } from '../exchange/registry';
import { floorToStep } from '../exchange/bybit';
import type { QuoteCurrency } from '../exchange/types';
import { loadLiveCash, paperCash, pickCash } from './cash';
import { aiCallShort, aiCallSummary, runEntryCall, saveAiCall } from './exec';
import { executeLiveEntry } from './live';
import { rescueLiveBuyFailure } from './rescue';
import { notifyTools } from './tools';
import { openShadow } from './shadow';
import type { KrakenQuote, MarketRef, PriceContext } from '../prices';

interface ShadowSkip {
  ref: MarketRef;
  direction: Direction;
  reason: ShadowReason;
  /** The desk's own words for the skip (the signal's follow note). */
  note: string;
  /** Market price when the desk skipped the signal. */
  price: number;
  stopLoss: number;
  takeProfits: number[];
  pairMax: number;
  cash: number;
}

/**
 * Follow one skipped clean signal on paper in the shadow book (owner desk). Best effort and
 * paper only: a shadow problem never changes the trade decision. Recomputes leverage and size
 * at the skip price the same way the open path would (paper slippage, live perp lot steps), so
 * the shadow reflects what the desk would really have opened.
 */
async function recordShadowSkip(env: Env, settings: Settings, sig: SignalRow, a: ShadowSkip): Promise<void> {
  try {
    const long = a.direction === 'long';
    if (sig.pair === null || !(a.price > 0)) return;
    // Paper market entries fill a little worse when slippage is set; keep the shown price if the
    // stop or any target would end up on the wrong side of the slipped fill.
    let px = a.price;
    const slipBps = settings.mode === 'paper' ? Math.max(0, Math.min(500, Number(settings.slippage_bps) || 0)) : 0;
    if (slipBps > 0) {
      const slipped = worseFill(px, a.direction, slipBps, 'entry');
      const stopOk = long ? a.stopLoss < slipped : a.stopLoss > slipped;
      const tpsOk = a.takeProfits.every((tp) => (long ? tp > slipped : tp < slipped));
      if (stopOk && tpsOk) px = slipped;
    }
    if (long ? !(a.stopLoss < px) : !(a.stopLoss > px)) return;
    const tps = a.takeProfits.filter((tp) => (long ? tp > px : tp < px));
    if (tps.length === 0) return;
    const leverage = maxLeverageForStop(a.pairMax, settings.max_leverage, px, a.stopLoss);
    // A live Kraken short needs 2x margin; if the stop rules that out, the live trade could not open.
    if (settings.mode === 'live' && !isPerpVenue(env) && a.direction === 'short' && leverage < 2) return;
    let size = sizePosition({
      cash: a.cash,
      entryPrice: px,
      stopLoss: a.stopLoss,
      direction: a.direction,
      feePct: settings.fee_pct,
      positionSizePct: settings.position_size_pct,
      riskCapPct: settings.risk_cap_pct,
      leverage,
    });
    if (!size.ok) return;
    // Live perpetuals trade in whole lot steps, so the shadow quantity is rounded down as well.
    if (settings.mode === 'live' && isPerpVenue(env) && a.ref.qtyStep) {
      const stepQty = floorToStep(size.qty, a.ref.qtyStep);
      if (!(stepQty > 0)) return;
      const notional = round(stepQty * px, 8);
      size = {
        ...size,
        qty: stepQty,
        notional,
        margin: round(notional / leverage, 8),
        riskAmount: round(stepQty * Math.abs(px - a.stopLoss), 8),
        entryFee: feeFor(notional, settings.fee_pct),
      };
    }
    await openShadow(env, {
      signalId: sig.id,
      channel: sig.channel,
      pair: sig.pair,
      ref: a.ref,
      direction: a.direction,
      reason: a.reason,
      note: a.note,
      price: px,
      stopLoss: a.stopLoss,
      takeProfits: tps,
      leverage,
      size,
      settings,
    });
  } catch (e) {
    console.error('shadow book: skipped signal was not recorded', e instanceof Error ? e.message : e);
  }
}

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
    await setStatus('not_followed', 'Automatic trading is off. Open the trade yourself if you want it.');
    return;
  }
  const pair = sig.pair as string;
  const direction = sig.direction as Direction;
  const stopLoss = sig.stop_loss as number;
  const mode = settings.mode;
  const perpVenue = isPerpVenue(env);
  /** Live on a perpetual venue (Bybit): market, price, leverage and funding are perp style. */
  const livePerp = mode === 'live' && perpVenue;
  /** Venue name for live messages: the live venue on live, Kraken (paper prices) on paper. */
  const liveName = mode === 'live' ? venueLabel(env) : 'Kraken';
  let liveCash: { quote: QuoteCurrency; amount: number } | null = null;
  if (mode === 'live') {
    const ex = getExchange(env);
    if (!ex || !settings.live_confirmed_trade_only || !settings.live_enabled_at) {
      await setStatus('not_followed', `Live mode is not ready (${liveName} keys or confirmation missing)`);
      return;
    }
    const read = await loadLiveCash(env, 10_000);
    if (!read.ok) {
      await setStatus('needs_review', `${liveName} cash balance could not be read: ${read.error}. No trade was taken.`);
      return;
    }
    liveCash = pickCash(read.cash);
    if (!liveCash) {
      await setStatus('skipped_no_cash', `No USD, USDT or USDC cash in the ${liveName} account. No trade was taken.`);
      return;
    }
    // Live mode: every clean signal goes to the AI trade call below, then to the venue on execute.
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

  // Live on a perpetual venue uses that venue's market and price; paper and Kraken live use Kraken.
  const ref = livePerp ? await ctx.resolvePerp(pair) : await ctx.resolve(pair, liveCash?.quote as KrakenQuote | undefined);
  if (!ref) {
    const notFound = livePerp
      ? `No ${liveName} USDT market found for ${pair}. No trade was taken.`
      : `No Kraken ${liveCash?.quote ?? 'USD/USDT/USDC'} market found for ${pair}. No trade was taken.`;
    await setStatus('skipped_no_price', notFound);
    return;
  }
  const firstPrice = await ctx.price(ref);
  if (firstPrice === null || !(firstPrice > 0)) {
    await setStatus('skipped_no_price', `${liveName} price unavailable for ${ref.symbol} right now. Try again with Sync now.`);
    return;
  }
  let price: number = firstPrice;

  // Max leverage for this trade: the most the venue allows for this pair and side, capped by the
  // owner's setting and by the stop distance. Kraken shorts need spot margin (at least 2x);
  // perpetuals (Bybit live) are long or short from 1x; paper is perp style and allows 1x.
  const pairMax = Math.max(1, Math.floor(Number(direction === 'long' ? ref.maxLeverageLong ?? 1 : ref.maxLeverageShort ?? 1) || 1));
  if (direction !== 'long' && pairMax < 2 && !livePerp) {
    await setStatus('skipped_spot_short', `Kraken spot margin is not available for ${pair} on the short side. Short signals need a margin-enabled pair.`);
    return;
  }
  let leverage = maxLeverageForStop(pairMax, settings.max_leverage, price, stopLoss);
  // Live shorts on Kraken need spot margin (2x or more); paper and live perpetuals allow 1x.
  if (mode === 'live' && !livePerp && direction === 'short' && leverage < 2) {
    await setStatus('skipped_invalid', 'Stop loss is too far for a live short at 2x or more leverage. No trade was taken.');
    return;
  }

  // Every entry is a market order at the current market price: limit and range signals fill now too.
  const cash = mode === 'live' && liveCash ? liveCash.amount : await paperCash(env, settings);
  if (!(cash > 0)) {
    await setStatus(
      'skipped_no_cash',
      mode === 'live' ? `No cash is free in the ${liveName} account. Close a position or add cash first.` : 'No free paper cash. Close or cancel a position first.',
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
    leverage,
  });
  if (!size.ok) {
    await setStatus('skipped_invalid', size.reason || 'Sizing failed');
    return;
  }
  // Live perpetuals trade in whole lot steps: round the quantity down to the venue step and
  // recompute notional, margin and fee from the quantity that will really be sent.
  if (livePerp && ref.qtyStep) {
    const stepQty = floorToStep(size.qty, ref.qtyStep);
    if (!(stepQty > 0)) {
      await setStatus('skipped_invalid', `Order is below the ${liveName} minimum for ${ref.symbol}. No trade was taken.`);
      return;
    }
    const notional = round(stepQty * price, 8);
    size = {
      ...size,
      qty: stepQty,
      notional,
      margin: round(notional / leverage, 8),
      riskAmount: round(stepQty * Math.abs(price - stopLoss), 8),
      entryFee: feeFor(notional, settings.fee_pct),
    };
  }
  if ((ref.costmin > 0 && size.notional < ref.costmin) || (ref.ordermin > 0 && size.qty < ref.ordermin)) {
    await setStatus(
      'skipped_invalid',
      `Order ${round(size.notional, 2)} ${ref.quote} is below the ${liveName} minimum for ${ref.symbol} (${ref.costmin} ${ref.quote} or ${ref.ordermin} ${ref.base}). No trade was taken.`,
    );
    return;
  }

  // Keep only targets on the correct side of the market entry.
  let validTpPrices = sig.take_profits.filter((tp) => (direction === 'long' ? tp > price : tp < price));
  let dropped = sig.take_profits.length - validTpPrices.length;
  if (validTpPrices.length === 0) {
    await setStatus('skipped_invalid', direction === 'long' ? 'All take profits are at or below the market entry' : 'All take profits are at or above the market entry');
    return;
  }
  const rrOf = (entry: number, stop: number, target: number): number =>
    direction === 'long' ? (entry > stop ? (target - entry) / (entry - stop) : 0) : stop > entry ? (entry - target) / (stop - entry) : 0;

  const now = new Date().toISOString();

  // Owner desk rules (numeric): checked on automatic follows only, before any AI call.
  const minConfPct = Math.max(0, Math.min(100, Number(settings.min_ai_confidence_pct ?? 0) || 0));
  const minRr = Math.max(0, Number(settings.min_reward_risk ?? 0) || 0);
  const maxOpen = Math.max(0, Math.round(Number(settings.max_open_positions ?? 0) || 0));
  const maxPerDay = Math.max(0, Math.round(Number(settings.max_trades_per_day ?? 0) || 0));
  const maxDailyLoss = Math.max(0, Math.min(100, Number(settings.max_daily_loss_pct ?? 0) || 0));
  const cooldownMin = Math.max(0, Math.round(Number(settings.channel_cooldown_min ?? 0) || 0));
  // Coin lists match by base ticker: "PEPE", "pepe/usd" and "PEPEUSDT" all mean PEPE, the
  // base coin the parser stores in signals.pair.
  const normCoin = (raw: string): string => {
    const s = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return s.replace(/(USDT|USDC|USD|PERP)$/, '') || s;
  };
  const coinList = (raw: string | undefined): Set<string> => new Set(String(raw ?? '').split(/[\s,]+/).map(normCoin).filter(Boolean));
  const blockedCoins = coinList(settings.blocked_coins);
  const allowedCoins = coinList(settings.allowed_coins);
  const signalCoin = sig.pair ? normCoin(sig.pair) : '';
  const hoursStart = Math.max(0, Math.min(24, Math.round(Number(settings.trading_hours_start_utc ?? 0) || 0)));
  const hoursEnd = Math.max(0, Math.min(24, Math.round(Number(settings.trading_hours_end_utc ?? 24))));
  const inTradingHours = (): boolean => {
    if (hoursStart === hoursEnd || hoursStart === 0 && hoursEnd === 24) return true; // 0-24 = always
    const h = new Date().getUTCHours();
    return hoursStart < hoursEnd ? h >= hoursStart && h < hoursEnd : h >= hoursStart || h < hoursEnd; // wrap over midnight
  };
  const customRules = (settings.custom_rules ?? '').trim().slice(0, 1000) || null;
  if (!manual) {
    if (maxOpen > 0) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND status = 'open'`).bind(mode).first<{ n: number }>();
      const openCount = Number(row?.n ?? 0);
      if (openCount >= maxOpen) {
        const note = `Owner rule: ${openCount} open position(s) in ${mode} mode and the limit is ${maxOpen}. No trade was taken.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_max_open', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
        return;
      }
    }
    if (maxPerDay > 0) {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      // Count real trades only: a pending or cancelled limit order is not a new trade yet.
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM positions WHERE mode = ? AND created_at >= ? AND status IN ('open', 'closed')`).bind(mode, dayStart.toISOString()).first<{ n: number }>();
      const dayCount = Number(row?.n ?? 0);
      if (dayCount >= maxPerDay) {
        const note = `Owner rule: ${dayCount} new trade(s) in ${mode} mode today (UTC) and the limit is ${maxPerDay}. No trade was taken.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_max_day', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
        return;
      }
    }
    if (blockedCoins.size > 0 && signalCoin && blockedCoins.has(signalCoin)) {
      const note = `Owner rule: ${sig.pair} is on the blocked coin list. No trade was taken.`;
      await setStatus('skipped_invalid', note);
      await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_coin_blocked', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
      return;
    }
    if (allowedCoins.size > 0 && signalCoin && !allowedCoins.has(signalCoin)) {
      const note = `Owner rule: ${sig.pair} is not on the allowed coin list. No trade was taken.`;
      await setStatus('skipped_invalid', note);
      await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_coin_not_allowed', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
      return;
    }
    const maxAgeMin = Math.max(0, Math.round(Number(settings.max_signal_age_min ?? 0) || 0));
    if (maxAgeMin > 0) {
      // The follow path carries the post only sometimes; read the timestamp from the stored post.
      const postedAtRaw =
        sig.post?.posted_at ??
        (await env.DB.prepare(`SELECT posted_at FROM posts WHERE uid = ?`).bind(`${sig.channel || 'brainssignals'}:${sig.message_id}`).first<{ posted_at: string }>())?.posted_at ??
        null;
      const postedAt = postedAtRaw !== null ? Date.parse(postedAtRaw) : NaN;
      if (Number.isFinite(postedAt) && Date.now() - postedAt > maxAgeMin * 60_000) {
        const ageMin = Math.round((Date.now() - postedAt) / 60_000);
        const note = `Owner rule: this signal was posted ${ageMin} minute${ageMin === 1 ? '' : 's'} ago and the limit is ${maxAgeMin}. The price has had time to move; no trade was taken.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_signal_old', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
        return;
      }
    }
    if (!inTradingHours()) {
      const note = `Owner rule: it is outside the trading hours (${hoursStart}:00-${hoursEnd}:00 UTC). No trade was taken.`;
      await setStatus('skipped_invalid', note);
      await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_trading_hours', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
      return;
    }
    if (maxDailyLoss > 0) {
      // Daily loss guard: the day's realized losses (UTC) as a share of the equity at 00:00 UTC.
      // Paper: starting balance + results closed before today. Live: free cash + margin tied in
      // open trades, minus today's realized result. Using the balance at the start of the day
      // (not the original starting balance) keeps the limit meaningful as the account grows.
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const dayStartIso = dayStart.toISOString();
      const row = await env.DB.prepare(`SELECT COALESCE(SUM(realized_pnl), 0) AS pnl FROM positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?`).bind(mode, dayStartIso).first<{ pnl: number }>();
      const dayPnl = Number(row?.pnl ?? 0);
      let reference: number;
      if (mode === 'paper') {
        const prior = await env.DB.prepare(`SELECT COALESCE(SUM(realized_pnl), 0) AS pnl FROM positions WHERE mode = 'paper' AND status = 'closed' AND closed_at < ?`).bind(dayStartIso).first<{ pnl: number }>();
        reference = (Number(settings.starting_equity) || 1) + Number(prior?.pnl ?? 0);
      } else {
        const openMargin = await env.DB.prepare(`SELECT COALESCE(SUM(margin), 0) AS m FROM positions WHERE mode = 'live' AND status = 'open'`).first<{ m: number }>();
        reference = cash + Number(openMargin?.m ?? 0) - dayPnl;
      }
      reference = Math.max(1, reference);
      if (dayPnl <= -(maxDailyLoss / 100) * reference) {
        const note = `Owner rule: the desk is ${round(dayPnl, 2)} USD today (UTC), past the ${maxDailyLoss}% daily loss limit. No new trades today. The limit resets at 00:00 UTC.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_daily_loss', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
        return;
      }
    }
    if (cooldownMin > 0 && sig.channel) {
      // Channel cooldown: two automatic trades from one channel need this many minutes between them.
      const since = new Date(Date.now() - cooldownMin * 60_000).toISOString();
      // Same mode only: a paper trade must never block a live one (or the reverse).
      const recent = await env.DB.prepare(`SELECT id FROM positions WHERE mode = ? AND channel = ? AND created_at >= ? AND status IN ('open', 'closed') LIMIT 1`).bind(mode, sig.channel, since).first();
      if (recent) {
        const note = `Owner rule: another trade from @${sig.channel} opened less than ${cooldownMin} minute${cooldownMin === 1 ? '' : 's'} ago. No trade was taken.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_channel_cooldown', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
        return;
      }
    }
    if (minRr > 0) {
      const firstTp = validTpPrices[0];
      const rr = rrOf(price, stopLoss, firstTp);
      if (!(rr >= minRr)) {
        const note = `Owner rule: reward:risk ${round(rr, 2)} to the first target is below the minimum ${minRr}. No trade was taken.`;
        await setStatus('skipped_invalid', note);
        await recordShadowSkip(env, settings, sig, { ref, direction, reason: 'rule_min_rr', note, price, stopLoss, takeProfits: validTpPrices, pairMax, cash });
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
      leverage,
      openPositions,
      ownerRules: customRules,
    });
    await saveAiCall(env, sig.id, call);
    // The price the AI saw when it answered: the fresh re-check price when there is one.
    const callPrice = call.recheck_price !== null && call.recheck_price > 0 ? call.recheck_price : price;
    if (call.final !== 'execute') {
      const note = aiCallSummary(call);
      await setStatus(call.lock === null ? 'ai_unavailable' : 'ai_skipped', note);
      await recordShadowSkip(env, settings, sig, {
        ref,
        direction,
        reason: call.lock === null ? 'ai_unavailable' : 'ai_skip',
        note,
        price: callPrice,
        stopLoss,
        takeProfits: sig.take_profits,
        pairMax,
        cash,
      });
      return;
    }
    if (minConfPct > 0) {
      const confPct = Math.round((call.recheck?.confidence ?? 0) * 100);
      if (confPct < minConfPct) {
        const note = `Owner rule: AI re-check confidence ${confPct}% is below the minimum ${minConfPct}%. No trade was taken.`;
        await setStatus('ai_skipped', note);
        await recordShadowSkip(env, settings, sig, {
          ref,
          direction,
          reason: 'rule_min_confidence',
          note,
          price: callPrice,
          stopLoss,
          takeProfits: sig.take_profits,
          pairMax,
          cash,
        });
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
    const stopOk = direction === 'long' ? stopLoss < execPrice : stopLoss > execPrice;
    if (!stopOk) {
      await setStatus(
        'skipped_invalid',
        `AI call EXECUTE, but the price moved to ${execPrice} during the call and the stop loss ${stopLoss} is no longer ${direction === 'long' ? 'below' : 'above'} the market entry. No trade was taken.`,
      );
      return;
    }
    const movedTps = sig.take_profits.filter((tp) => (direction === 'long' ? tp > execPrice : tp < execPrice));
    if (movedTps.length === 0) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but the price moved to ${execPrice} during the call and no take profit is ${direction === 'long' ? 'above' : 'below'} it. No trade was taken.`);
      return;
    }
    const execLeverage = maxLeverageForStop(pairMax, settings.max_leverage, execPrice, stopLoss);
    if (mode === 'live' && !livePerp && direction === 'short' && execLeverage < 2) {
      await setStatus('skipped_invalid', 'AI call EXECUTE, but the stop loss is too far for a live short at 2x or more leverage. No trade was taken.');
      return;
    }
    let execSize = sizePosition({
      cash,
      entryPrice: execPrice,
      stopLoss,
      direction,
      feePct: settings.fee_pct,
      positionSizePct: settings.position_size_pct,
      riskCapPct: settings.risk_cap_pct,
      leverage: execLeverage,
    });
    if (!execSize.ok) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but sizing failed at the new price ${execPrice}: ${execSize.reason || 'sizing failed'}. No trade was taken.`);
      return;
    }
    if (livePerp && ref.qtyStep) {
      const stepQty = floorToStep(execSize.qty, ref.qtyStep);
      if (!(stepQty > 0)) {
        await setStatus('skipped_invalid', `AI call EXECUTE, but at the new price ${execPrice} the order is below the ${liveName} minimum. No trade was taken.`);
        return;
      }
      const notional = round(stepQty * execPrice, 8);
      execSize = {
        ...execSize,
        qty: stepQty,
        notional,
        margin: round(notional / execLeverage, 8),
        riskAmount: round(stepQty * Math.abs(execPrice - stopLoss), 8),
        entryFee: feeFor(notional, settings.fee_pct),
      };
    }
    if ((ref.costmin > 0 && execSize.notional < ref.costmin) || (ref.ordermin > 0 && execSize.qty < ref.ordermin)) {
      await setStatus('skipped_invalid', `AI call EXECUTE, but at the new price ${execPrice} the order is below the ${liveName} minimum. No trade was taken.`);
      return;
    }
    // The owner's reward:risk rule is checked again at the price the trade will really pay.
    if (minRr > 0) {
      const movedRr = rrOf(execPrice, stopLoss, movedTps[0]);
      if (!(movedRr >= minRr)) {
        await setStatus('skipped_invalid', `Owner rule: reward:risk ${round(movedRr, 2)} at the new price ${execPrice} is below the minimum ${minRr}. No trade was taken.`);
        return;
      }
    }
    price = execPrice;
    size = execSize;
    leverage = execLeverage;
    validTpPrices = movedTps;
    dropped = sig.take_profits.length - movedTps.length;
  }

  // Paper market entries fill a little worse than the shown price when slippage is set. Keep the
  // shown price if the stop or any target would end up on the wrong side of the fill.
  const slipBps = mode === 'paper' ? Math.max(0, Math.min(500, Number(settings.slippage_bps) || 0)) : 0;
  let appliedSlip = false;
  if (slipBps > 0) {
    const slipped = worseFill(price, direction, slipBps, 'entry');
    const stopOk = direction === 'long' ? stopLoss < slipped : stopLoss > slipped;
    const tpsOk = validTpPrices.every((tp) => (direction === 'long' ? tp > slipped : tp < slipped));
    if (stopOk && tpsOk) {
      const slipSize = sizePosition({ cash, entryPrice: slipped, stopLoss, direction, feePct: settings.fee_pct, positionSizePct: settings.position_size_pct, riskCapPct: settings.risk_cap_pct, leverage });
      if (slipSize.ok && !(ref.costmin > 0 && slipSize.notional < ref.costmin) && !(ref.ordermin > 0 && slipSize.qty < ref.ordermin)) {
        price = slipped;
        size = slipSize;
        appliedSlip = true;
      }
    }
  }

  const noteParts: string[] = [];
  if (dropped > 0) noteParts.push(`${dropped} take profit(s) at or below the market entry were dropped`);
  if (appliedSlip) noteParts.push(`paper fill includes ${slipBps} bps slippage`);
  if (sig.entry_type && sig.entry_type !== 'market') noteParts.push(`Signal gave a ${sig.entry_type} entry; filled as a market order`);
  if (leverage > 1) noteParts.push(`${leverage > 1 ? `${leverage}x leverage` : '1x cash'} (${direction === 'long' ? 'long' : 'short'})${size.liquidationPrice ? `, approximate liquidation ${round(size.liquidationPrice, 6)}` : ''}`);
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
      leverage,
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
  const cashLabel = settings.position_size_pct >= 100 ? (leverage > 1 ? 'all free cash as margin' : 'all free cash') : `${settings.position_size_pct}% of free cash${leverage > 1 ? ' as margin' : ''}`;
  const riskNote = settings.risk_cap_pct < 100 ? `, risk cap ${settings.risk_cap_pct}%` : '';
  const levNote = leverage > 1 ? `${leverage}x max leverage` : livePerp ? 'max leverage 1x' : 'max leverage 1x, cash only';
  const callLine =
    call && call.lock && call.recheck
      ? ` Trader AI: ${call.final === 'execute' ? 'EXECUTE' : 'SKIP'}${call.reversed ? ` (re-check reversed the locked ${call.lock.call})` : `, re-check confirmed (${Math.round(call.recheck.confidence * 100)}%)`}.`
      : '';
  await addEvent(env, posId, 'opened', {
    ts: now,
    price,
    qty: size.qty,
    pnl: realized,
    message: `${manual ? 'Manually approved. ' : ''}Entered ${direction} ${pair} at market ${price} with ${round(size.notional, 2)} ${mode === 'live' ? ref.quote : 'USD'} notional (${cashLabel}${riskNote}, ${levNote}).${callLine}`,
  });
  await setStatus('followed', `${mode === 'live' ? 'Live' : 'Paper'} position #${posId}`);

  const openedText = `Signal ${direction} ${pair} opened at ${price} (${mode}, ${leverage > 1 ? `${leverage}x` : '1x'}, ${round(size.notional, 2)} ${mode === 'live' ? ref.quote : 'USD'} notional).${appliedSlip ? ` Paper fill includes ${slipBps} bps slippage.` : ''}`;
  const openedData = { position_id: posId, mode, pair, direction, price, notional: round(size.notional, 2), leverage, source: 'signal' };
  if (mode === 'live') {
    const raw = await env.DB.prepare(`SELECT * FROM positions WHERE id = ?`).bind(posId).first<Record<string, unknown>>();
    if (raw) {
      const pos = mapPosition(raw) as PositionRow;
      const res = await executeLiveEntry(env, pos, ref);
      if (!res.ok) await rescueLiveBuyFailure(env, settings, pos, ref, ctx, res.error, new Date().toISOString(), res.rejected);
      else await notifyTools(env, 'trade_opened', { ...openedData, source: 'signal' }, openedText);
    }
  } else {
    await notifyTools(env, 'trade_opened', openedData, openedText);
  }
}

// ---------------------------------------------------------------------------
// Retry sweep: signals whose follow threw (transient database/network error)
// ---------------------------------------------------------------------------

/**
 * Retry signals stuck in 'follow_error' (set when a follow threw mid-poll). Their posts are
 * already stored, so a normal poll sees them as unchanged and would never look again. Runs a
 * few per sync, least-tried first so one hard failure cannot block the queue. After
 * `maxAttempts` failures the signal moves to 'needs_review' with the error, so the owner sees
 * it and the sweep moves on; Approve & follow still works by hand at any time.
 */
export async function retryFollowErrors(
  env: Env,
  settings: Settings,
  ctx: PriceContext,
  limit = 3,
  maxAttempts = 6,
  /** Runs after a successful retry, so member desks get the same signal the owner desk just followed. */
  afterFollow?: (sig: SignalRow, post: { text: string; postedAt: string }) => Promise<void>,
): Promise<number> {
  if (!settings.follow_new) return 0;
  const rows = (
    await env.DB.prepare(
      `SELECT s.uid, COALESCE(s.follow_attempts, 0) AS attempts FROM signals s
       WHERE s.follow_status = 'follow_error' AND s.kind = 'signal' AND COALESCE(s.follow_attempts, 0) < ?
       ORDER BY COALESCE(s.follow_attempts, 0) ASC, s.id ASC LIMIT ?`,
    )
      .bind(maxAttempts, limit)
      .all<{ uid: string; attempts: number }>()
  ).results;
  let retried = 0;
  for (const row of rows ?? []) {
    const attempts = Number(row.attempts ?? 0);
    try {
      const raw = await env.DB.prepare(
        `SELECT s.*, p.edited_at, p.text AS post_text, p.posted_at, p.url, p.revision, p.first_seen_at, p.last_seen_at, p.images AS post_images
         FROM signals s JOIN posts p ON p.uid = s.uid WHERE s.uid = ?`,
      )
        .bind(row.uid)
        .first<Record<string, unknown>>();
      if (!raw) continue;
      // Reset to 'new' so followSignal's own paths set the real final status.
      await env.DB.prepare(`UPDATE signals SET follow_status = 'new', follow_note = 'Retrying after an error.' WHERE uid = ?`).bind(row.uid).run();
      const sig = mapSignal(raw);
      sig.follow_status = 'new';
      await followSignal(env, settings, sig, ctx);
      await env.DB.prepare(`UPDATE signals SET follow_attempts = 0 WHERE uid = ?`).bind(row.uid).run().catch(() => undefined);
      if (afterFollow) await afterFollow(sig, { text: String(raw.post_text ?? ''), postedAt: String(raw.posted_at ?? '') }).catch(() => undefined);
      retried++;
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 240);
      const failed = attempts + 1;
      if (failed >= maxAttempts) {
        await env.DB.prepare(`UPDATE signals SET follow_status = 'needs_review', follow_attempts = ?, follow_note = ? WHERE uid = ?`)
          .bind(failed, `Follow failed ${failed} times: ${msg}. Approve it by hand, or check the desk and sync again.`, row.uid)
          .run()
          .catch(() => undefined);
      } else {
        await env.DB.prepare(`UPDATE signals SET follow_status = 'follow_error', follow_attempts = ?, follow_note = ? WHERE uid = ?`)
          .bind(failed, `Follow failed again: ${msg}. It will be retried on the next sync.`, row.uid)
          .run()
          .catch(() => undefined);
      }
    }
  }
  return retried;
}
