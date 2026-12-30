// Bybit v5 USDT linear perpetual adapter (one-way position mode, long and short, 1-20x).
// Docs: https://bybit-exchange.github.io/docs/v5/intro
// Public data (prices, instruments, candles) lives in src/worker/prices.ts.
// Private calls used here: wallet-balance, position/list, position/set-leverage, order/create,
// order/realtime, order/cancel, account/transaction-log (funding settlements), execution/list
// (real fill price and fee) and position/closed-pnl (positions Bybit closed itself).
//
// Signing (v5): hex HMAC-SHA256(secret, timestamp + apiKey + recvWindow + payload)
//   GET  payload = the exact query string (e.g. "category=linear&symbol=BTCUSDT")
//   POST payload = the exact JSON body
// Headers: X-BAPI-API-KEY, X-BAPI-TIMESTAMP (ms), X-BAPI-RECV-WINDOW, X-BAPI-SIGN.
// Reply: { retCode: 0, retMsg: "OK", result: {...} }. Any other retCode is a clear refusal.
//
// Orders:
//   - Quantity is always in base units (e.g. 0.01 BTC), rounded down to the instrument qtyStep.
//   - Before a new entry order the adapter sets the leverage for the symbol (buy and sell side;
//     code 110043 "leverage not modified" counts as success) and checks that no position is open
//     on the symbol. The desk keeps one position per market: in one-way mode an opposite order
//     would reduce an existing position instead of opening a new one.
//   - Exits are reduce-only market orders on the opposite side, capped at the live position size
//     so the desk never flips or over-closes.
//   - Limit orders rest as GTC with reduceOnly off.
//   - Protective stop: a conditional reduce-only stop-market order (triggerPrice + triggerBy
//     LastPrice + closeOnTrigger) at the position's stop loss. It closes the position even when
//     the desk is offline.
// NOTE: Written from the public Bybit v5 docs. Live orders were NOT placed with real money in this
// build. Bybit blocks some regions (for example the US) with HTTP 403. Use BYBIT_DEMO=1 for the
// demo host https://api-demo.bybit.com and test with a small amount first.

import type { Env } from '../env';
import { floorTo, fmtDecimal } from './kraken';
import type {
  CashBalances,
  ClosedPnlRecord,
  ExchangeAdapter,
  ExchangeResult,
  FundingPayment,
  LimitOrderRequest,
  MarketOrderRequest,
  OrderFill,
  OrderStatus,
  StopOrderRequest,
  VenuePosition,
} from './types';

export interface BybitCreds {
  apiKey: string;
  secret: string;
}

export const BYBIT_RECV_WINDOW = '5000';
const DEFAULT_PRIVATE = 'https://api.bybit.com';
const DEMO_PRIVATE = 'https://api-demo.bybit.com';
const DEFAULT_PUBLIC = 'https://api.bybit.com';

/** Private and public hosts for Bybit. BYBIT_DEMO=1 switches private calls to the demo host. */
export function bybitBaseUrls(env: Env): { private: string; public: string } {
  const demo = String(env.BYBIT_DEMO ?? '').trim().toLowerCase();
  const isDemo = demo === '1' || demo === 'true' || demo === 'yes';
  const override = String(env.BYBIT_BASE_URL ?? '').trim().replace(/\/$/, '');
  const priv = override || (isDemo ? DEMO_PRIVATE : DEFAULT_PRIVATE);
  const pub = String(env.BYBIT_PUBLIC_URL ?? '').trim().replace(/\/$/, '') || override || DEFAULT_PUBLIC;
  return { private: priv, public: pub };
}

/** Number of decimals in a decimal step, e.g. 0.001 -> 3, 1 -> 0, 1e-7 -> 7. */
export function decimalsFromStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 8;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [mantissa, exp] = s.split('e-');
    const md = (mantissa.split('.')[1] || '').length;
    const e = Number(exp);
    return Math.min(12, Math.max(0, md + (Number.isFinite(e) ? e : 0)));
  }
  return Math.min(12, Math.max(0, (s.split('.')[1] || '').length));
}

/** Round a quantity DOWN to a multiple of step (or to maxDp decimals when there is no step). */
export function floorToStep(n: number, step?: number, maxDp = 8): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (!(step && step > 0 && Number.isFinite(step))) return floorTo(n, maxDp);
  const dp = decimalsFromStep(step);
  const units = Math.floor(Number((n / step).toPrecision(12)));
  if (!(units > 0)) return 0;
  return Number((units * step).toFixed(dp));
}

/** Round a price UP to a multiple of step (for buy stops above the market). */
export function ceilToStep(n: number, step?: number, maxDp = 8): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (!(step && step > 0 && Number.isFinite(step))) return Number(n.toFixed(Math.max(0, Math.min(12, maxDp))));
  const dp = decimalsFromStep(step);
  const units = Math.ceil(Number((n / step).toPrecision(12)));
  if (!(units > 0)) return 0;
  return Number((units * step).toFixed(dp));
}

/** Plain decimal string for a stepped quantity or price (no float noise, no trailing zeros). */
export function formatStep(n: number, step?: number): string {
  if (step && step > 0 && Number.isFinite(step)) {
    const dp = decimalsFromStep(step);
    const s = n.toFixed(dp);
    return dp > 0 ? s.replace(/\.?0+$/, '') || '0' : s;
  }
  return fmtDecimal(n, 8);
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Bybit v5 request signature: hex HMAC-SHA256(secret, timestamp + apiKey + recvWindow + payload). */
export async function bybitSign(secret: string, timestamp: string, apiKey: string, recvWindow: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}${apiKey}${recvWindow}${payload}`));
  return toHex(sig);
}

interface BybitReply<T> {
  retCode?: number;
  retMsg?: string;
  result?: T;
}

interface WalletCoin {
  coin?: string;
  walletBalance?: string | number;
  availableToWithdraw?: string | number;
  locked?: string | number;
}

interface WalletResult {
  list?: Array<{ totalAvailableBalance?: string | number; totalWalletBalance?: string | number; coin?: WalletCoin[] }>;
}

interface RawPosition {
  symbol?: string;
  side?: string;
  size?: string | number;
  positionIdx?: number;
  leverage?: string | number;
  avgPrice?: string | number;
}

interface RawOrder {
  orderId?: string;
  symbol?: string;
  orderStatus?: string;
  avgPrice?: string | number;
  price?: string | number;
  cumExecQty?: string | number;
}

interface RawExecution {
  execId?: string;
  orderId?: string;
  symbol?: string;
  side?: string;
  execPrice?: string | number;
  execQty?: string | number;
  execFee?: string | number;
  feeCurrency?: string;
  execTime?: string | number;
  isMaker?: boolean;
  execType?: string;
}

interface RawClosedPnl {
  orderId?: string;
  symbol?: string;
  side?: string;
  qty?: string | number;
  closedPnl?: string | number;
  avgEntryPrice?: string | number;
  avgExitPrice?: string | number;
  openFee?: string | number;
  closeFee?: string | number;
  createdTime?: string | number;
  updatedTime?: string | number;
}

/** Optional number: empty strings and missing values become null. */
function optNum(v: unknown): number | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const isPositionIdxMismatch = (error: string | undefined): boolean => !!error && /\(code 10001\)/.test(error) && /position idx/i.test(error);

export class BybitAdapter implements ExchangeAdapter {
  readonly name = 'bybit';
  readonly venue = 'bybit';
  readonly kind = 'perp' as const;
  private base: string;
  private apiKey: string;
  private secret: string;

  constructor(env: Env, creds?: BybitCreds) {
    this.base = bybitBaseUrls(env).private;
    this.apiKey = (creds?.apiKey ?? env.BYBIT_API_KEY ?? '').trim();
    this.secret = (creds?.secret ?? env.BYBIT_API_SECRET ?? '').trim();
  }

  configured(): boolean {
    return this.apiKey.length > 0 && this.secret.length > 0;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<ExchangeResult<T>> {
    if (!this.configured()) return { ok: false, error: 'Bybit API keys are not set', rejected: true };
    const clean: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) clean[k] = v;
    let url = `${this.base}${path}`;
    let payload = '';
    let body: string | undefined;
    if (method === 'GET') {
      const qs = new URLSearchParams(Object.entries(clean).map(([k, v]) => [k, String(v)])).toString();
      if (qs) url += `?${qs}`;
      payload = qs;
    } else {
      body = JSON.stringify(clean);
      payload = body;
    }
    try {
      const ts = String(Date.now());
      const sign = await bybitSign(this.secret, ts, this.apiKey, BYBIT_RECV_WINDOW, payload);
      const res = await fetch(url, {
        method,
        headers: {
          'X-BAPI-API-KEY': this.apiKey,
          'X-BAPI-TIMESTAMP': ts,
          'X-BAPI-RECV-WINDOW': BYBIT_RECV_WINDOW,
          'X-BAPI-SIGN': sign,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(12_000),
      });
      const text = await res.text();
      let json: BybitReply<T> | null = null;
      try {
        json = JSON.parse(text) as BybitReply<T>;
      } catch {
        return { ok: false, error: `Bybit returned HTTP ${res.status} with a non-JSON body` };
      }
      if (!json || typeof json.retCode !== 'number') return { ok: false, error: `Bybit returned an unexpected reply (HTTP ${res.status})` };
      if (json.retCode !== 0) return { ok: false, error: `Bybit: ${json.retMsg || 'request rejected'} (code ${json.retCode})`, rejected: true };
      return { ok: true, data: json.result as T };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Free balances from the UNIFIED wallet. USDT counts as free cash for linear perpetuals. */
  async getBalances(): Promise<ExchangeResult<Record<string, number>>> {
    const r = await this.request<WalletResult>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' });
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    const acct = r.data?.list?.[0];
    if (!acct) return { ok: false, error: 'Bybit returned no UNIFIED wallet account. Move your funds to a Unified Trading Account first.' };
    const availRaw = acct.totalAvailableBalance;
    const totalAvail = availRaw === undefined || availRaw === null || String(availRaw).trim() === '' ? NaN : Number(availRaw);
    const out: Record<string, number> = {};
    for (const c of Array.isArray(acct.coin) ? acct.coin : []) {
      const name = String(c.coin ?? '').toUpperCase();
      if (!name) continue;
      const wallet = Number(c.walletBalance ?? 0);
      if (!Number.isFinite(wallet) || wallet <= 0) continue;
      let free = wallet;
      // totalAvailableBalance is the account-wide cash free to open new positions (wallet minus
      // locked order margin and other holds). Never spend more than the coin's wallet balance.
      if (name === 'USDT' && Number.isFinite(totalAvail)) free = Math.min(wallet, Math.max(0, totalAvail));
      out[name] = free;
    }
    return { ok: true, data: out };
  }

  /** Free cash. Linear perpetuals use USDT as quote and margin, so only USDT is returned. */
  async getCash(): Promise<ExchangeResult<CashBalances>> {
    const b = await this.getBalances();
    if (!b.ok) return { ok: false, error: b.error, rejected: b.rejected === true };
    const usdt = Number(b.data?.USDT ?? 0);
    return { ok: true, data: { USD: 0, USDT: Number.isFinite(usdt) && usdt > 0 ? usdt : 0, USDC: 0 } };
  }

  /** Open position on one symbol (one-way mode: one row for the symbol). */
  private async positionFor(symbol: string): Promise<ExchangeResult<{ size: number; side: 'BUY' | 'SELL' | null }>> {
    const r = await this.request<{ list?: RawPosition[] }>('GET', '/v5/position/list', { category: 'linear', symbol });
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    const row = (Array.isArray(r.data?.list) ? r.data?.list : [])?.find((p) => !p.symbol || String(p.symbol).toUpperCase() === symbol.toUpperCase());
    const size = Math.abs(Number(row?.size ?? 0));
    const side = row?.side === 'Buy' ? 'BUY' : row?.side === 'Sell' ? 'SELL' : null;
    return { ok: true, data: { size: Number.isFinite(size) ? size : 0, side } };
  }

  /** Set leverage for both sides of a symbol. Code 110043 (not modified) is success. */
  private async setLeverage(symbol: string, leverage: number): Promise<ExchangeResult<null>> {
    const lev = Math.max(1, Math.min(20, Math.floor(Number(leverage) || 1)));
    const r = await this.request<unknown>('POST', '/v5/position/set-leverage', {
      category: 'linear',
      symbol,
      buyLeverage: String(lev),
      sellLeverage: String(lev),
    });
    if (r.ok) return { ok: true, data: null };
    if (r.error && /\(code 110043\)/.test(r.error)) return { ok: true, data: null };
    return { ok: false, error: r.error, rejected: r.rejected === true };
  }

  private async createOrder(params: Record<string, string | number | boolean>): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    const r = await this.request<{ orderId?: string }>('POST', '/v5/order/create', { category: 'linear', positionIdx: 0, ...params });
    if (!r.ok) {
      let error = r.error;
      if (isPositionIdxMismatch(error)) error += '. Set your Bybit account to one-way position mode (Bybit app: Trade → Preferences → Position mode), then try again.';
      // Only a clear Bybit refusal is marked rejected. Network errors and non-JSON HTTP replies
      // leave rejected unset, so the desk treats the order state as unknown and never retries.
      return { ok: false, error, ...(r.rejected === true ? { rejected: true } : {}) };
    }
    const orderId = String(r.data?.orderId ?? '');
    if (!orderId) return { ok: false, error: 'Bybit did not return an order id' };
    return { ok: true, data: { orderId, description: `Bybit ${String(params.side)} ${String(params.orderType)} ${String(params.qty)} ${String(params.symbol)}` } };
  }

  /** Pre-send checks for a new entry: no open position on the symbol, leverage set. */
  private async prepareEntry(symbol: string, leverage: number): Promise<ExchangeResult<null>> {
    const pos = await this.positionFor(symbol);
    if (!pos.ok) return { ok: false, error: `Could not read the current Bybit position for ${symbol}: ${pos.error}. No order was sent.`, rejected: true };
    const size = pos.data?.size ?? 0;
    if (size > 0) {
      return {
        ok: false,
        error: `Bybit already has an open ${symbol} position (${size}). Close it first: the desk keeps one position per market in one-way mode.`,
        rejected: true,
      };
    }
    return this.setLeverage(symbol, leverage);
  }

  async placeMarketOrder(req: MarketOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Bybit API keys are not set', rejected: true };
    const step = req.qtyStep && req.qtyStep > 0 ? req.qtyStep : undefined;
    const qty = floorToStep(req.qty, step, Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8))));
    if (!(qty > 0)) return { ok: false, error: 'Order quantity is zero', rejected: true };
    const leverage = Math.max(1, Math.min(20, Math.floor(Number(req.leverage ?? 1) || 1)));
    const ready = await this.prepareEntry(req.symbol, leverage);
    if (!ready.ok) return { ok: false, error: ready.error, rejected: ready.rejected === true };
    const params: Record<string, string | number | boolean> = {
      symbol: req.symbol,
      side: req.side === 'BUY' ? 'Buy' : 'Sell',
      orderType: 'Market',
      qty: formatStep(qty, step),
      reduceOnly: false,
    };
    if (req.clientOrderId) params.orderLinkId = req.clientOrderId.slice(0, 36);
    return this.createOrder(params);
  }

  /** Resting limit order (GTC by default). Quantity is in base units; leverage is set first. */
  async placeLimitOrder(req: LimitOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Bybit API keys are not set', rejected: true };
    const step = req.qtyStep && req.qtyStep > 0 ? req.qtyStep : undefined;
    const qty = floorToStep(req.qty, step, Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8))));
    if (!(qty > 0)) return { ok: false, error: 'Order quantity is zero', rejected: true };
    const tick = req.priceTick && req.priceTick > 0 ? req.priceTick : undefined;
    const limit = floorToStep(req.limitPrice, tick, Math.max(0, Math.min(8, Math.floor(req.pairDecimals ?? 8))));
    if (!(limit > 0)) return { ok: false, error: 'Limit price is zero', rejected: true };
    const leverage = Math.max(1, Math.min(20, Math.floor(Number(req.leverage ?? 1) || 1)));
    const ready = await this.prepareEntry(req.symbol, leverage);
    if (!ready.ok) return { ok: false, error: ready.error, rejected: ready.rejected === true };
    const params: Record<string, string | number | boolean> = {
      symbol: req.symbol,
      side: req.side === 'BUY' ? 'Buy' : 'Sell',
      orderType: 'Limit',
      qty: formatStep(qty, step),
      price: formatStep(limit, tick),
      timeInForce: req.timeInForce ?? 'GTC',
      reduceOnly: false,
    };
    if (req.clientOrderId) params.orderLinkId = req.clientOrderId.slice(0, 36);
    return this.createOrder(params);
  }

  /**
   * Close all or part of a perpetual position with a reduce-only market order on the opposite
   * side. The quantity is capped at the live Bybit position size, so the desk never flips a
   * position or sends more than the account holds.
   */
  async closePosition(req: {
    symbol: string;
    base: string;
    baseAsset?: string;
    qty: number;
    side: 'BUY' | 'SELL';
    lotDecimals?: number;
    leverage?: number;
    qtyStep?: number;
    priceTick?: number;
  }): Promise<ExchangeResult<{ orderId?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Bybit API keys are not set', rejected: true };
    const pos = await this.positionFor(req.symbol);
    if (!pos.ok) return { ok: false, error: `Could not read the current Bybit position for ${req.symbol}: ${pos.error}. No close order was sent.`, rejected: true };
    const size = pos.data?.size ?? 0;
    if (!(size > 0)) return { ok: false, error: `Bybit shows no open ${req.symbol} position to close`, rejected: true };
    if (pos.data?.side && pos.data.side === req.side) return { ok: false, error: `Bybit shows the ${req.symbol} position on the same side as this close order`, rejected: true };
    const step = req.qtyStep && req.qtyStep > 0 ? req.qtyStep : undefined;
    const qty = floorToStep(Math.min(req.qty, size), step, Math.max(0, Math.min(8, Math.floor(req.lotDecimals ?? 8))));
    if (!(qty > 0)) return { ok: false, error: 'Close quantity is zero', rejected: true };
    const r = await this.createOrder({
      symbol: req.symbol,
      side: req.side === 'BUY' ? 'Buy' : 'Sell',
      orderType: 'Market',
      qty: formatStep(qty, step),
      reduceOnly: true,
    });
    if (!r.ok) return { ok: false, error: r.error, ...(r.rejected === true ? { rejected: true } : {}) };
    return { ok: true, data: { orderId: r.data?.orderId } };
  }

  /** Status of one order (live limit fills and cancellations). Pass the symbol when known. */
  async getOrder(orderId: string, symbol?: string): Promise<ExchangeResult<OrderStatus>> {
    const params: Record<string, string> = { category: 'linear', orderId };
    if (symbol) params.symbol = symbol;
    const parse = (list: RawOrder[] | undefined) => (Array.isArray(list) ? list : []).find((o) => !o.orderId || String(o.orderId) === orderId);
    const live = await this.request<{ list?: RawOrder[] }>('GET', '/v5/order/realtime', params);
    let row = live.ok ? parse(live.data?.list) : undefined;
    if (!row) {
      // Closed orders leave the realtime list after a while (for example after a Bybit server
      // update): ask the order history before giving up, so a fill is never missed.
      const hist = await this.request<{ list?: RawOrder[] }>('GET', '/v5/order/history', params);
      if (hist.ok) row = parse(hist.data?.list);
      else if (!live.ok) return { ok: false, error: live.error, rejected: live.rejected === true };
    }
    if (!row) return { ok: false, error: live.ok ? 'Bybit did not return this order' : live.error || 'Bybit did not return this order', ...(live.rejected === true ? { rejected: true } : {}) };
    const st = String(row.orderStatus ?? '');
    let status: OrderStatus['status'] = 'unknown';
    if (st === 'New' || st === 'PartiallyFilled' || st === 'Untriggered' || st === 'Created' || st === 'Active') status = 'open';
    else if (st === 'Filled') status = 'closed';
    else if (st === 'Cancelled' || st === 'PartiallyFilledCanceled' || st === 'Deactivated' || st === 'Rejected' || st === 'Expired') status = 'canceled';
    const avg = Number(row.avgPrice);
    const px = Number(row.price);
    const price = Number.isFinite(avg) && avg > 0 ? avg : Number.isFinite(px) && px > 0 ? px : null;
    return { ok: true, data: { status, price, volExec: Number(row.cumExecQty) || 0, symbol: row.symbol ? String(row.symbol).toUpperCase() : symbol ?? null } };
  }

  /** Cancel one open order. Bybit needs the symbol; it is read from the order when not given. */
  async cancelOrder(orderId: string, symbol?: string): Promise<ExchangeResult<{ count?: number }>> {
    let sym = symbol;
    if (!sym) {
      const st = await this.getOrder(orderId);
      if (!st.ok) return { ok: false, error: st.error, rejected: st.rejected === true };
      sym = st.data?.symbol ?? undefined;
    }
    if (!sym) return { ok: false, error: 'Bybit needs the market symbol to cancel an order', rejected: true };
    const r = await this.request<{ orderId?: string }>('POST', '/v5/order/cancel', { category: 'linear', symbol: sym, orderId });
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    return { ok: true, data: { count: 1 } };
  }

  /**
   * Protective stop order: a conditional reduce-only stop-market order. A long position gets a
   * Sell stop below the market (triggerDirection 2 = price falls to the trigger), a short
   * position a Buy stop above it (triggerDirection 1 = price rises to the trigger). The trigger
   * is rounded away from the market (down for a sell stop, up for a buy stop). closeOnTrigger
   * lets the stop close the position even when free margin is low; it never opens a position.
   */
  async placeStopOrder(req: StopOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>> {
    if (!this.configured()) return { ok: false, error: 'Bybit API keys are not set', rejected: true };
    const step = req.qtyStep && req.qtyStep > 0 ? req.qtyStep : undefined;
    const qty = floorToStep(req.qty, step);
    if (!(qty > 0)) return { ok: false, error: 'Stop quantity is zero', rejected: true };
    const tick = req.priceTick && req.priceTick > 0 ? req.priceTick : undefined;
    const trigger = req.side === 'SELL' ? floorToStep(req.triggerPrice, tick) : ceilToStep(req.triggerPrice, tick);
    if (!(trigger > 0)) return { ok: false, error: 'Stop trigger price is zero', rejected: true };
    const params: Record<string, string | number | boolean> = {
      symbol: req.symbol,
      side: req.side === 'BUY' ? 'Buy' : 'Sell',
      orderType: 'Market',
      qty: formatStep(qty, step),
      triggerPrice: formatStep(trigger, tick),
      triggerDirection: req.side === 'SELL' ? 2 : 1,
      triggerBy: 'LastPrice',
      reduceOnly: true,
      closeOnTrigger: true,
    };
    if (req.clientOrderId) params.orderLinkId = req.clientOrderId.slice(0, 36);
    return this.createOrder(params);
  }

  /** Position snapshot for one symbol (one-way mode). Size 0 means no open position. */
  async getPosition(symbol: string): Promise<ExchangeResult<VenuePosition>> {
    const r = await this.request<{ list?: RawPosition[] }>('GET', '/v5/position/list', { category: 'linear', symbol });
    if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
    const row = (Array.isArray(r.data?.list) ? r.data?.list : []).find((p) => !p.symbol || String(p.symbol).toUpperCase() === symbol.toUpperCase());
    const size = Math.abs(Number(row?.size ?? 0));
    const rawSide = row?.side === 'Buy' ? 'BUY' : row?.side === 'Sell' ? 'SELL' : null;
    const avg = Number(row?.avgPrice);
    const lev = Number(row?.leverage);
    return {
      ok: true,
      data: {
        symbol: String(row?.symbol ?? symbol).toUpperCase(),
        size: Number.isFinite(size) ? size : 0,
        side: size > 0 ? rawSide : null,
        avgPrice: Number.isFinite(avg) && avg > 0 ? avg : null,
        leverage: Number.isFinite(lev) && lev > 0 ? lev : null,
      },
    };
  }

  /**
   * Fills of one order (execution list). Fee is returned in the quote currency with the
   * documented sign: positive = paid, negative = rebate (maker rebates arrive negative).
   * Some environments report the opposite sign for every fee; that convention is detected
   * only from taker fills (a taker fill always pays), never from maker-only fills, so a
   * maker rebate is never flipped into a cost.
   */
  async getOrderFills(orderId: string, symbol?: string): Promise<ExchangeResult<OrderFill[]>> {
    const out: OrderFill[] = [];
    const seenCursors = new Set<string>();
    let cursor = '';
    // Follow nextPageCursor (up to 5 pages = 500 fills) so an order with many executions
    // reconciles completely instead of only its first 100 fills.
    for (let page = 0; page < 5; page++) {
      const params: Record<string, string | number> = { category: 'linear', orderId, limit: 100 };
      if (symbol) params.symbol = symbol;
      if (cursor) params.cursor = cursor;
      const r = await this.request<{ list?: RawExecution[]; nextPageCursor?: string }>('GET', '/v5/execution/list', params);
      if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
      const fills = (Array.isArray(r.data?.list) ? r.data?.list ?? [] : [])
        .filter((x) => !x.execType || x.execType !== 'Funding')
        .map((x) => ({
          execId: String(x.execId ?? ''),
          orderId: String(x.orderId ?? orderId),
          symbol: String(x.symbol ?? symbol ?? '').toUpperCase(),
          side: x.side === 'Sell' ? ('SELL' as const) : ('BUY' as const),
          price: Number(x.execPrice),
          qty: Number(x.execQty),
          fee: Number(x.execFee ?? 0) || 0,
          feeCurrency: String(x.feeCurrency || 'USDT').toUpperCase(),
          execTime: Number(x.execTime) || 0,
          isMaker: x.isMaker === true,
        }))
        .filter((f) => f.qty > 0 && Number.isFinite(f.price) && f.price > 0);
      out.push(...fills);
      const next = String(r.data?.nextPageCursor ?? '');
      if (!next || next === cursor || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    // The documented convention is execFee positive = paid. An account that reports the
    // opposite sign proves it on taker fills (which always pay); only then is every fee
    // flipped. Maker-only negative fees are rebates under the documented convention.
    const taker = out.filter((f) => !f.isMaker && f.fee !== 0);
    const flip = taker.length > 0 && taker.every((f) => f.fee < 0);
    return { ok: true, data: flip ? out.map((f) => ({ ...f, fee: -f.fee })) : out };
  }

  /** Closed-PnL records for one symbol (up to 7 days per query). */
  async getClosedPnl(symbol: string, startMs: number, endMs: number): Promise<ExchangeResult<ClosedPnlRecord[]>> {
    const now = Date.now();
    const end = Math.min(Number.isFinite(endMs) ? endMs : now, now + 5_000);
    const start = Math.max(Number.isFinite(startMs) ? startMs : end - 7 * 24 * 60 * 60 * 1000, end - 7 * 24 * 60 * 60 * 1000);
    const out: ClosedPnlRecord[] = [];
    const seen = new Set<string>();
    let cursor = '';
    // Follow nextPageCursor (up to 5 pages = 500 records) so a busy symbol is not cut off.
    for (let page = 0; page < 5; page++) {
      const r = await this.request<{ list?: RawClosedPnl[]; nextPageCursor?: string }>('GET', '/v5/position/closed-pnl', {
        category: 'linear',
        symbol,
        startTime: Math.floor(start),
        endTime: Math.floor(end),
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
      for (const x of Array.isArray(r.data?.list) ? r.data?.list ?? [] : []) {
        const rec: ClosedPnlRecord = {
          orderId: String(x.orderId ?? ''),
          symbol: String(x.symbol ?? symbol).toUpperCase(),
          side: x.side === 'Sell' ? 'SELL' : x.side === 'Buy' ? 'BUY' : null,
          qty: Number(x.qty) || 0,
          closedPnl: Number(x.closedPnl),
          avgEntryPrice: optNum(x.avgEntryPrice),
          avgExitPrice: optNum(x.avgExitPrice),
          openFee: optNum(x.openFee),
          closeFee: optNum(x.closeFee),
          createdTime: optNum(x.createdTime),
          updatedTime: optNum(x.updatedTime),
        };
        if (rec.qty > 0 && Number.isFinite(rec.closedPnl)) out.push(rec);
      }
      const next = String(r.data?.nextPageCursor ?? '');
      if (!next || next === cursor || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return { ok: true, data: out };
  }

  /**
   * Funding fee settlements on the UNIFIED account (type SETTLEMENT). Positive = received,
   * negative = paid. Used by the funding sync to add perpetual funding to live positions.
   */
  async getFundingPayments(startMs: number, endMs: number): Promise<ExchangeResult<FundingPayment[]>> {
    const out: FundingPayment[] = [];
    const seenCursors = new Set<string>();
    let cursor = '';
    // Bybit's transaction log spans at most 7 days per query (endTime - startTime <= 7 days).
    // The start is clamped to that window (like getClosedPnl): a caller whose cursor is older
    // than 7 days still gets a valid read of the most recent week instead of a rejected query
    // that would freeze the cursor and break funding booking forever.
    const end = Number.isFinite(endMs) ? endMs : Date.now();
    const maxSpan = 7 * 24 * 60 * 60 * 1000;
    const start = Math.max(Number.isFinite(startMs) ? startMs : end - maxSpan, end - maxSpan);
    // Follow every page (up to a safe cap of 20 = 1000 settlements) so a busy account never
    // drops older funding records. A failed later page fails the whole read: the caller
    // keeps its cursor and retries the same window, so no record is skipped.
    for (let page = 0; page < 20; page++) {
      const r = await this.request<{ list?: Array<{ id?: string; symbol?: string; funding?: string | number; transactionTime?: string | number; currency?: string }>; nextPageCursor?: string }>(
        'GET',
        '/v5/account/transaction-log',
        {
          accountType: 'UNIFIED',
          category: 'linear',
          type: 'SETTLEMENT',
          startTime: Math.floor(start),
          endTime: Math.floor(end),
          limit: 50,
          ...(cursor ? { cursor } : {}),
        },
      );
      if (!r.ok) return { ok: false, error: r.error, rejected: r.rejected === true };
      for (const row of Array.isArray(r.data?.list) ? r.data?.list ?? [] : []) {
        const sym = String(row.symbol ?? '').toUpperCase();
        const amount = Number(row.funding);
        const time = Number(row.transactionTime);
        const currency = String(row.currency ?? 'USDT').toUpperCase();
        if (!sym || currency !== 'USDT' || !Number.isFinite(amount) || amount === 0 || !Number.isFinite(time)) continue;
        out.push({ id: String(row.id ?? `${sym}:${time}:${amount}`), symbol: sym, amount, currency, time });
      }
      const next = String(r.data?.nextPageCursor ?? '');
      if (!next || next === cursor || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return { ok: true, data: out };
  }
}
