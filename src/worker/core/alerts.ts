// Price alerts: "tell me when BTC reaches 70,000". They only show a message; they never trade.
// Every query is scoped by user_id. The owner's alerts use OWNER_ID.

import { round } from '../../lib/engine';
import type { PriceAlert } from '../../lib/types';
import type { D1PreparedStatement, Env } from '../env';
import { makePriceContext } from '../prices';
import { ActionError } from './common';
import { notifyTools } from './tools';

/** Freebuff ids never start with "@", so this cannot be a member. */
export const OWNER_ID = '@owner';
export const MAX_ALERTS = 10;

const mapAlert = (r: Record<string, unknown>): PriceAlert => ({
  id: Number(r.id),
  pair: String(r.pair),
  direction: r.direction === 'below' ? 'below' : 'above',
  price: Number(r.price),
  created_at: String(r.created_at),
  hit_at: (r.hit_at as string | null) ?? null,
  hit_price: r.hit_price === null || r.hit_price === undefined ? null : Number(r.hit_price),
});

export async function loadAlerts(env: Env, userId: string): Promise<PriceAlert[]> {
  return (await env.DB.prepare(`SELECT * FROM price_alerts WHERE user_id = ? ORDER BY hit_at IS NULL, id DESC LIMIT ?`).bind(userId, MAX_ALERTS).all<Record<string, unknown>>()).results.map(mapAlert);
}

export async function updateAlerts(env: Env, userId: string, body: Record<string, unknown>): Promise<void> {
  if (body.action === 'remove') {
    await env.DB.prepare(`DELETE FROM price_alerts WHERE id = ? AND user_id = ?`).bind(Number(body.id) || 0, userId).run();
    return;
  }
  if (body.action !== 'add') throw new ActionError('Send {"action":"add"|"remove", ...}');
  const pair = typeof body.pair === 'string' ? body.pair.trim().toUpperCase().replace(/^\$/, '') : '';
  const price = Number(body.price);
  if (!/^[A-Z0-9]{1,15}$/.test(pair)) throw new ActionError('Type a coin, for example BTC');
  if (!Number.isFinite(price) || price <= 0) throw new ActionError('Type a price above 0');
  const ctx = makePriceContext(env);
  const ref = await ctx.resolve(pair);
  const now = ref ? await ctx.price(ref) : null;
  if (!ref || now === null) throw new ActionError(`Kraken has no price for ${pair} right now.`);
  if (price === now) throw new ActionError(`${pair} is at that price right now.`);
  const res = await env.DB.prepare(
    `INSERT INTO price_alerts (user_id, pair, symbol, direction, price, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM price_alerts WHERE user_id = ?) < ?`,
  )
    .bind(userId, pair, ref.symbol, price > now ? 'above' : 'below', round(price, 10), new Date().toISOString(), userId, MAX_ALERTS)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) throw new ActionError(`You can keep ${MAX_ALERTS} alerts. Remove one first.`);
}

/** Check every waiting alert. Reads each coin once and writes only when an alert is reached. */
export async function checkAlerts(env: Env): Promise<number> {
  const rows = (
    await env.DB.prepare(
      `SELECT * FROM price_alerts WHERE hit_at IS NULL
       AND (user_id = ? OR user_id IN (SELECT user_id FROM members WHERE status = 'active'))`,
    )
      .bind(OWNER_ID)
      .all<Record<string, unknown>>()
  ).results;
  if (rows.length === 0) return 0;
  const ctx = makePriceContext(env);
  const now = new Date().toISOString();
  const hits: D1PreparedStatement[] = [];
  const ownerHits: Array<{ pair: string; direction: string; target: number; price: number }> = [];
  await Promise.all(
    [...new Set(rows.map((r) => String(r.symbol)))].map(async (symbol) => {
      const ref = await ctx.bySymbol(symbol);
      // Candles also catch a price that was touched between two checks.
      const candles = ref ? await ctx.klines({ ...ref, pair: symbol }, 15).catch(() => []) : [];
      const last = candles[candles.length - 1]?.close;
      if (last === undefined) return;
      for (const r of rows.filter((x) => x.symbol === symbol)) {
        // A candle that began before the alert may hold older prices, so only its close counts.
        const since = candles.filter((k) => k.time >= Date.parse(String(r.created_at)));
        const above = r.direction === 'above';
        const reached = above ? Math.max(last, ...since.map((k) => k.high)) : Math.min(last, ...since.map((k) => k.low));
        if (above ? reached >= Number(r.price) : reached <= Number(r.price)) {
          hits.push(env.DB.prepare(`UPDATE price_alerts SET hit_at = ?, hit_price = ? WHERE id = ? AND hit_at IS NULL`).bind(now, reached, r.id));
          if (r.user_id === OWNER_ID) ownerHits.push({ pair: String(r.pair), direction: above ? 'above' : 'below', target: Number(r.price), price: Number(reached) });
        }
      }
    }),
  );
  for (let i = 0; i < hits.length; i += 40) await env.DB.batch(hits.slice(i, i + 40));
  for (const h of ownerHits) {
    await notifyTools(env, 'price_alert', h, `Price alert: ${h.pair} is ${h.price} (${h.direction} ${h.target}).`);
  }
  return hits.length;
}
