// Kraken spot adapter: cash (leverage 1) and spot margin (leverage 2-20, long and short).
// Docs: https://docs.kraken.com/api-reference/
// Public data (prices, pairs, candles, per-pair leverage) lives in src/worker/prices.ts.
// Private calls used here: BalanceEx (or Balance), AddOrder, CancelOrder, QueryOrders.
// Signing: API-Sign = base64(HMAC-SHA512(base64decode(secret), path + SHA256(nonce + postData)))
// Headers: API-Key, API-Sign. Body: URL-encoded form data that includes the nonce.
//
// Orders:
//   - Cash buy (leverage 1): market buy with viqc (volume = quote cash to spend).
//   - Cash sell (leverage 1): market sell of coins held in the account.
//   - Margin order (leverage 2-20): AddOrder with `leverage`; volume is in base units for buys
//     and sells. A buy opens or adds to a long; a sell opens a short or closes a long. AddOrder
//     needs a margin-eligible Kraken account and a margin-enabled pair (AssetPairs leverage_buy /
//     leverage_sell).
//   - Limit orders: ordertype=limit, price, timeinforce=GTC.
// NOTE: Written from the public Kraken REST docs. Margin and limit orders have NOT been placed
// with real money in this build. Validate with a small amount first.

import type { Env } from '../env';
import type { CashBalances, ExchangeAdapter, ExchangeResult, LimitOrderRequest, MarketOrderRequest, OrderStatus } from './types';

export interface KrakenCreds {
  apiKey: string;
  secret: string;
}

const DEFAULT_BASE = 'https://api.kraken.com';

/**
 * Round a number DOWN to dp decimals (never spend more than the caller has).
 * toPrecision(12) removes float noise (0.29 * 100 = 28.999999999999996 -> 29) without
 * rounding a real value up (1.9999999999 stays 1.9999999999 -> floor 1).
 */
export function floorTo(n: number, dp: number): number {
  if (!Number.isFinite(n) || dp < 0) return 0;
  const f = 10 ** dp;
  return Math.floor(Number((n * f).toPrecision(12))) / f;
}

/** Plain decimal string with at most maxDp decimals, rounded down. */
export function fmtDecimal(n: number, maxDp = 8): string {
  const v = floorTo(n, maxDp);
  const s = v.toFixed(maxDp);
  // Keep whole numbers intact when maxDp is 0 ("10" must not become "1").
  return maxDp > 0 ? s.replace(/\.?0+$/, '') || '0' : s;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64.trim());
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Kraken API-Sign for one private call. postData is the exact URL-encoded body (it includes the nonce). */
export async function krakenSign(secretB64: string, path: string, postData: string): Promise<string> {
  const enc = new TextEncoder();
  const bodyHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(postData)));
  const pathBytes = enc.encode(path);
  const msg = new Uint8Array(pathBytes.length + bodyHash.length);
  msg.set(pathBytes, 0);
  msg.set(bodyHash, pathBytes.length);
  const key = await crypto.subtle.importKey('raw', base64ToBytes(secretB64), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  return bytesToBase64(sig);
}

let lastNonce = 0;

/** Kraken needs a strictly increasing nonce for each call with the same key. Milliseconds work. */
export function nextNonce(now = Date.now()): string {
  lastNonce = Math.max(now, lastNonce + 1);
  return String(lastNonce);
}

interface BalanceExEntry {
  balance?: string | number;
  hold_trade?: string | number;
  credit?: string | number;
  credit_used?: string | number;
}

export class KrakenAdapter implements ExchangeAdapter {
  readonly name = 'kraken';
  private base: string;
  private apiKey: string;
  private secret: string;

  constructor(env: Env, creds?: KrakenCreds) {
    this.base = (env.KRAKEN_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
    this.apiKey = (creds?.apiKey ?? env.KRAKEN_API_KEY ?? '').trim();
    this.secret = (creds?.secret ?? env.KRAKEN_API_SECRET ?? '').trim();
  }

  configured(): boolean {
    return this.apiKey.length > 0 && this.secret.length > 0;
  }

  private async privateRequest<T>(path: string, params: Record<string, string> = {}): Promise<ExchangeResult<T>> {
    if (!this.configured()) return { ok: false, error: 'Kraken API keys are not set', rejected: true };
    const nonce = nextNonce();
    const postData = new URLSearchParams({ ...params, nonce }).toString();
    try {
      const sign = await krakenSign(this.secret, path, postData);
      const res = await fetch(`${this.base}${path}`, {
        method: 'POST',
        headers: {
          'API-Key': this.apiKey,
          'API-Sign': sign,
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
          accept: 'application/json',
        },
        body: postData,
        signal: AbortSignal.timeout(12_000),
      });
      const text = await res.text();
      let json: { error?: string[]; result?: T } | null = null;
      try {
        json = JSON.parse(text) as { error?: string[]; result?: T };
      } catch {
        return { ok: false, error: `Kraken returned HTTP ${res.status} with a non-JSON body` };
      }
      const errors = Array.isArray(json?.error) ? json.error.filter((e) => typeof e === 'string' && e.length > 0) : [];
      // Kraken answered with an error list: the request was refused and no order exists.
      if (errors.length > 0) return { ok: false, error: `Kraken: ${errors.join('; ')}`, rejected: true };
      if (!res.ok) return { ok: false, error: `Kraken returned HTTP ${res.status}` };
      return { ok: true, data: json?.result as T };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Asset balances that are free to trade: total + credit - credit used - held by open orders. */
  async getBalances(): Promise<ExchangeResult<Record<string, number>>> {
    const ex = await this.privateRequest<Record<string, BalanceExEntry>>('/0/private/BalanceEx', {});
    if (ex.ok && ex.data && typeof ex.data === 'object') {
      const out: Record<string, number> = {};
      for (const [asset, entry] of Object.entries(ex.data)) {
        if (!entry || typeof entry !== 'object') continue;
        const free = Number(entry.balance ?? 0) + Number(entry.credit ?? 0) - Number(entry.credit_used ?? 0) - Number(entry.hold_trade ?? 0);
        if (Number.isFinite(free) && free > 0) out[asset] = free;
      }
      return { ok: true, data: out };
    }
    // Some key types cannot use BalanceEx: try the simple Balance endpoint before giving up.
    const simple = await this.privateRequest<Record<string, string | number>>('/0/private/Balance', {});
    if (!simple.ok) return { ok: false, error: ex.error || simple.error };
    const out: Record<string, number> = {};
    for (const [asset, value] of Object.entries(simple.data ?? {})) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) out[asset] = n;
    }
    return { ok: true, data: out };
  }

  /** Free cash in the account. USD, USDT and USDC are all counted as cash (1 coin = $1). */
  async getCash(): Promise<ExchangeResult<CashBalances>> {
    const b = await this.getBalances();
    if (!b.ok) return { ok: false, error: b.error };
    const raw = b.data ?? {};
    const sum = (keys: string[]) => keys.reduce((a, k) => a + (Number.isFinite(raw[k]) ? raw[k] : 0), 0);
    return { ok: true, data: { USD: sum(['ZUSD', 'USD']), USDT: sum(['USDT']), USDC: sum(['USDC']) } };
  }

  async placeMarketOrder(req: MarketOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Kraken API keys are not set', rejected: true };
    const leverage = Math.floor(Number(req.leverage ?? 1) || 1);
    const params: Record<string, string> = {
      ordertype: 'market',
      type: req.side === 'BUY' ? 'buy' : 'sell',
      pair: req.symbol,
    };
    if (leverage > 1) {
      // Spot margin (long or short): Kraken takes volume in the base asset for buys and sells.
      const dp = Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8)));
      const qty = floorTo(req.qty, dp);
      if (!(qty > 0)) return { ok: false, error: 'Order quantity is zero', rejected: true };
      params.volume = fmtDecimal(qty, dp);
      params.leverage = String(leverage);
    } else if (req.side === 'BUY') {
      // viqc: market buy volume is in the quote currency (e.g. spend 49.87 USD).
      const quote = floorTo(req.quoteAmount ?? 0, 2);
      if (!(quote > 0)) return { ok: false, error: 'Buy amount is zero', rejected: true };
      params.volume = fmtDecimal(quote, 2);
      params.oflags = 'viqc';
    } else {
      const dp = Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8)));
      const qty = floorTo(req.qty, dp);
      if (!(qty > 0)) return { ok: false, error: 'Sell quantity is zero', rejected: true };
      params.volume = fmtDecimal(qty, dp);
    }
    if (req.clientOrderId) params.cl_ord_id = req.clientOrderId;
    const r = await this.privateRequest<{ txid?: string[]; descr?: { order?: string } }>('/0/private/AddOrder', params);
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    return { ok: true, data: { orderId: String(r.data?.txid?.[0] ?? ''), description: r.data?.descr?.order } };
  }

  /** Resting limit order, good till cancelled. Volume is always in base units. */
  async placeLimitOrder(req: LimitOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Kraken API keys are not set', rejected: true };
    const leverage = Math.floor(Number(req.leverage ?? 1) || 1);
    const dp = Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8)));
    const pp = Math.max(0, Math.min(8, Math.floor(req.pairDecimals ?? 8)));
    const qty = floorTo(req.qty, dp);
    if (!(qty > 0)) return { ok: false, error: 'Order quantity is zero', rejected: true };
    const limit = floorTo(req.limitPrice, pp);
    if (!(limit > 0)) return { ok: false, error: 'Limit price is zero', rejected: true };
    const params: Record<string, string> = {
      ordertype: 'limit',
      type: req.side === 'BUY' ? 'buy' : 'sell',
      pair: req.symbol,
      volume: fmtDecimal(qty, dp),
      price: fmtDecimal(limit, pp),
      timeinforce: req.timeInForce ?? 'GTC',
    };
    if (leverage > 1) params.leverage = String(leverage);
    if (req.clientOrderId) params.cl_ord_id = req.clientOrderId;
    const r = await this.privateRequest<{ txid?: string[]; descr?: { order?: string } }>('/0/private/AddOrder', params);
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    return { ok: true, data: { orderId: String(r.data?.txid?.[0] ?? ''), description: r.data?.descr?.order } };
  }

  /**
   * Close all or part of a position with a market order on the opposite side.
   * Margin (leverage > 1): sends the opposite-side order for the tracked quantity. Kraken nets it
   * against the open margin position (FIFO); the pair must be open for settlement. Nothing is
   * capped by the free coin balance because margin positions are held apart from balances.
   * Cash long (leverage 1): sells at most the requested quantity AND never more than the free
   * balance (rounded down to the pair lot size). Coins held before the desk bought are untouched.
   */
  async closePosition(req: {
    symbol: string;
    base: string;
    baseAsset?: string;
    qty: number;
    side: 'BUY' | 'SELL';
    lotDecimals?: number;
    leverage?: number;
  }): Promise<ExchangeResult<{ orderId?: string }>> {
    const leverage = Math.floor(Number(req.leverage ?? 1) || 1);
    const dp = Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8)));
    if (leverage > 1) {
      const qty = floorTo(req.qty, dp);
      if (!(qty > 0)) return { ok: false, error: 'Close quantity is zero', rejected: true };
      const order = await this.placeMarketOrder({ symbol: req.symbol, side: req.side, qty, leverage, lotDecimals: dp, base: req.base });
      if (!order.ok) return { ok: false, error: order.error, rejected: order.rejected === true };
      return { ok: true, data: { orderId: order.data?.orderId } };
    }
    if (req.side !== 'SELL') return { ok: false, error: 'A cash position can only be closed by selling coins' };
    const balances = await this.getBalances();
    if (!balances.ok) return { ok: false, error: balances.error };
    const raw = balances.data ?? {};
    const base = req.base.toUpperCase();
    // Kraken balance keys are the asset names from AssetPairs (XXBT, XETH, XXDG, SOL...).
    // Legacy coins add a prefix, so try the exact key first, then the common forms.
    const candidates = [req.baseAsset, base, `X${base}`, `XX${base}`]
      .filter((k): k is string => !!k)
      .map((k) => k.toUpperCase());
    const keys = [...new Set(candidates)].filter((k) => k in raw);
    const available = keys.reduce((a, k) => Math.max(a, raw[k] ?? 0), 0);
    const wanted = Math.min(req.qty, available);
    const qty = floorTo(wanted, dp);
    if (!(qty > 0)) return { ok: false, error: `No free ${base} coins on Kraken to sell` };
    const order = await this.placeMarketOrder({ symbol: req.symbol, side: 'SELL', qty, lotDecimals: dp, base });
    if (!order.ok) return { ok: false, error: order.error, rejected: order.rejected === true };
    return { ok: true, data: { orderId: order.data?.orderId } };
  }

  /** Status of one order (used to see if a live limit order filled or was cancelled). */
  async getOrder(orderId: string): Promise<ExchangeResult<OrderStatus>> {
    const r = await this.privateRequest<Record<string, { status?: string; vol_exec?: string | number; price?: string | number; descr?: { price?: string } }>>(
      '/0/private/QueryOrders',
      { txid: orderId },
    );
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    const row = r.data?.[orderId];
    if (!row) return { ok: false, error: 'Kraken did not return this order' };
    const st = String(row.status ?? 'unknown').toLowerCase();
    const status: OrderStatus['status'] = st === 'closed' || st === 'canceled' || st === 'expired' || st === 'open' || st === 'pending' ? st : 'unknown';
    const price = Number(row.price) || Number(row.descr?.price) || null;
    return { ok: true, data: { status, price: price !== null && price > 0 ? price : null, volExec: Number(row.vol_exec) || 0 } };
  }

  /** Cancel one open order (a pending limit order, for example). */
  async cancelOrder(orderId: string): Promise<ExchangeResult<{ count?: number }>> {
    const r = await this.privateRequest<{ count?: number }>('/0/private/CancelOrder', { txid: orderId });
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    return { ok: true, data: r.data };
  }
}
