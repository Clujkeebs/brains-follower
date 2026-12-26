// Cash helpers: the paper cash ledger and the free live exchange cash balance (Kraken or Bybit).

import { round } from '../../lib/engine';
import type { Settings } from '../../lib/types';
import type { Env } from '../env';
import { getJsonMeta, setMeta } from '../db';
import { exchangeVenue, getExchange, venueLabel } from '../exchange/registry';
import type { CashBalances, QuoteCurrency } from '../exchange/types';

/**
 * Free paper cash: start + realized PnL of closed trades and banked parts of open trades,
 * minus the margin tied in open trades and pending orders. With leverage the margin is the
 * cash that is tied (notional / leverage); the fee is already counted in realized PnL.
 */
export async function paperCash(env: Env, settings: Settings): Promise<number> {
  const realized = await env.DB.prepare(
    `SELECT COALESCE(SUM(realized_pnl), 0) AS pnl FROM positions WHERE mode = 'paper' AND status IN ('closed', 'open')`,
  ).first<{ pnl: number }>();
  const tied = await env.DB.prepare(
    `SELECT COALESCE(SUM(COALESCE(margin, CASE WHEN status = 'open' THEN COALESCE(entry_price, 0) * qty ELSE COALESCE(planned_entry, 0) * qty END)), 0) AS tied FROM positions WHERE mode = 'paper' AND status IN ('open', 'pending')`,
  ).first<{ tied: number }>();
  const cash = settings.starting_equity + Number(realized?.pnl ?? 0) - Number(tied?.tied ?? 0);
  return Math.max(0, round(cash, 8));
}

export type CashRead = { ok: true; cash: CashBalances; at: string } | { ok: false; error: string };

/** Free live cash (USD, USDT, USDC) from the configured venue, cached in D1 for a few seconds. */
export async function loadLiveCash(env: Env, maxAgeMs = 15_000): Promise<CashRead> {
  const venue = exchangeVenue(env) ?? ((env.EXCHANGE || 'kraken').trim().toLowerCase() || 'kraken');
  const label = venueLabel(env);
  const key = `${venue}_cash`;
  if (maxAgeMs > 0) {
    const cached = await getJsonMeta<{ at: number; cash: CashBalances }>(env, key);
    if (cached && cached.cash && Number.isFinite(cached.at) && Date.now() - cached.at < maxAgeMs) {
      return { ok: true, cash: cached.cash, at: new Date(cached.at).toISOString() };
    }
  }
  const ex = getExchange(env);
  if (!ex) return { ok: false, error: `${label} API keys are not set` };
  const res = await ex.getCash();
  if (!res.ok || !res.data) return { ok: false, error: res.error || `${label} balance request failed` };
  const at = Date.now();
  await setMeta(env, key, JSON.stringify({ at, cash: res.data }));
  return { ok: true, cash: res.data, at: new Date(at).toISOString() };
}

/** Old name kept for callers and tests; loads the cash of the configured live venue. */
export const loadKrakenCash = loadLiveCash;

export function totalCash(c: CashBalances): number {
  return round(c.USD + c.USDT + c.USDC, 8);
}

/** Use the cash currency that holds the most money. USD wins a tie. */
export function pickCash(cash: CashBalances): { quote: QuoteCurrency; amount: number } | null {
  const order: QuoteCurrency[] = ['USD', 'USDT', 'USDC'];
  let best: { quote: QuoteCurrency; amount: number } | null = null;
  for (const q of order) {
    const amount = Number(cash[q]);
    if (Number.isFinite(amount) && amount > 0 && (best === null || amount > best.amount + 1e-9)) best = { quote: q, amount };
  }
  return best;
}
