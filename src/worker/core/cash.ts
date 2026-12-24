// Cash helpers: the paper cash ledger and the free Kraken cash balance.

import { round } from '../../lib/engine';
import type { Settings } from '../../lib/types';
import type { Env } from '../env';
import { getJsonMeta, setMeta } from '../db';
import { getExchange } from '../exchange/registry';
import type { CashBalances, QuoteCurrency } from '../exchange/types';

/**
 * Free paper cash: start + realized PnL of closed trades and banked parts of open trades,
 * minus the cost of coins still held or reserved by old pending orders (entries are market-only now).
 * This mirrors a cash account: one trade uses the cash, so a second trade waits for free cash.
 */
export async function paperCash(env: Env, settings: Settings): Promise<number> {
  const realized = await env.DB.prepare(
    `SELECT COALESCE(SUM(realized_pnl), 0) AS pnl FROM positions WHERE mode = 'paper' AND status IN ('closed', 'open')`,
  ).first<{ pnl: number }>();
  const tied = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN status = 'open' THEN COALESCE(entry_price, 0) * qty ELSE COALESCE(planned_entry, 0) * qty END), 0) AS tied FROM positions WHERE mode = 'paper' AND status IN ('open', 'pending')`,
  ).first<{ tied: number }>();
  const cash = settings.starting_equity + Number(realized?.pnl ?? 0) - Number(tied?.tied ?? 0);
  return Math.max(0, round(cash, 8));
}

export type CashRead = { ok: true; cash: CashBalances; at: string } | { ok: false; error: string };

/** Free Kraken cash (USD, USDT, USDC), cached in D1 for a few seconds. */
export async function loadKrakenCash(env: Env, maxAgeMs = 15_000): Promise<CashRead> {
  if (maxAgeMs > 0) {
    const cached = await getJsonMeta<{ at: number; cash: CashBalances }>(env, 'kraken_cash');
    if (cached && cached.cash && Number.isFinite(cached.at) && Date.now() - cached.at < maxAgeMs) {
      return { ok: true, cash: cached.cash, at: new Date(cached.at).toISOString() };
    }
  }
  const ex = getExchange(env);
  if (!ex) return { ok: false, error: 'Kraken API keys are not set' };
  const res = await ex.getCash();
  if (!res.ok || !res.data) return { ok: false, error: res.error || 'Kraken balance request failed' };
  const at = Date.now();
  await setMeta(env, 'kraken_cash', JSON.stringify({ at, cash: res.data }));
  return { ok: true, cash: res.data, at: new Date(at).toISOString() };
}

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
