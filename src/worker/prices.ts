// Public market data for paper fills, position tracking and live Bybit perpetuals. No API keys are used here.
// Kraken (default, paper and Kraken live):
//   GET /0/public/AssetPairs?pair=XBTUSD  -> pair name, base/quote, minimum order size, lot decimals
//   GET /0/public/Ticker?pair=XBTUSD      -> last trade price (result.c[0])
//   GET /0/public/OHLC?pair=XBTUSD&interval=1 -> 1-minute candles (time is in seconds)
//   GET /0/public/OHLC?pair=XBTUSD&interval=60 -> 1-hour candles (market facts for the AI trade call)
// Bybit USDT linear perpetuals (live when EXCHANGE=bybit):
//   GET /v5/market/instruments-info?category=linear&symbol=BTCUSDT -> status, qtyStep, tickSize, min order, max leverage
//   GET /v5/market/tickers?category=linear&symbol=BTCUSDT          -> lastPrice / markPrice
//   GET /v5/market/kline?category=linear&symbol=BTCUSDT&interval=1|60&limit=... -> candles, newest first

import { MAX_LEVERAGE, round, type Candle } from '../lib/engine';
import type { Env } from './env';
import { getJsonMeta, setMeta } from './db';
import { bybitBaseUrls, decimalsFromStep } from './exchange/bybit';

export type KrakenQuote = 'USD' | 'USDT' | 'USDC';
export const KRAKEN_QUOTES: KrakenQuote[] = ['USD', 'USDT', 'USDC'];

export interface MarketRef {
  source: 'kraken' | 'bybit';
  /** Exchange market symbol used for orders and market data: Kraken pair name (XBTUSD) or Bybit symbol (BTCUSDT). */
  symbol: string;
  /** Symbol from the signal (BTC) or the base (XBT). */
  pair: string;
  /** Base coin name, e.g. XBT or BTC. */
  base: string;
  /** Exact Kraken asset name from AssetPairs for balance lookups, e.g. XXBT, XETH, XDG, SOL. On Bybit: the base coin. */
  baseAsset: string;
  quote: KrakenQuote;
  /** Smallest order size in base units. */
  ordermin: number;
  /** Smallest order cost in quote currency. */
  costmin: number;
  lotDecimals: number;
  pairDecimals: number;
  /** Highest leverage the venue offers for longs on this pair (1 = cash only on Kraken, 1x perp on Bybit). */
  maxLeverageLong: number;
  /** Highest leverage the venue offers for shorts on this pair (1 = no margin short on Kraken, 1x perp on Bybit). */
  maxLeverageShort: number;
  /** Bybit lot step in base units (perpetuals). Undefined for Kraken. */
  qtyStep?: number;
  /** Bybit price tick (perpetuals). Undefined for Kraken. */
  priceTick?: number;
}

const KRAKEN_BASE = 'https://api.kraken.com';
const TTL_PAIR_MS = 24 * 60 * 60 * 1000;
const TTL_MISS_MS = 30 * 60 * 1000;

async function fetchJson(url: string, timeoutMs = 9000): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'brains-follower/2.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** Base coin from a signal pair: BTCUSDT -> BTC, ETH -> ETH. */
export function signalBase(pairRaw: string): string {
  let p = pairRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  for (const q of ['USDT', 'USDC', 'USD']) {
    if (p.length > q.length && p.endsWith(q)) {
      p = p.slice(0, -q.length);
      break;
    }
  }
  return p;
}

/** Kraken base names to try for a signal base (1000PEPE -> PEPE as well). */
export function baseCandidates(base: string): string[] {
  const out = [base];
  if (base.startsWith('1000') && base.length > 4) out.push(base.slice(4));
  return out;
}

type PairInfo = Omit<MarketRef, 'pair'>;
interface PairCache {
  at: number;
  ref: PairInfo | null;
}

/** True when a cached pair holds leverage fields (entries cached before leverage was read do not). */
function cacheHasLeverage(ref: PairInfo | null | undefined): ref is PairInfo {
  return !!ref && typeof ref.maxLeverageLong === 'number' && typeof ref.maxLeverageShort === 'number';
}

/** Bybit pairs allow more than 1x: a cache entry with no cap or the old 1x placeholder is stale. */
function usableBybitCache(ref: PairInfo | null | undefined): ref is PairInfo {
  return cacheHasLeverage(ref) && ref.maxLeverageLong > 1 && ref.maxLeverageShort > 1;
}

interface RawPair {
  altname?: string;
  wsname?: string;
  base?: string;
  status?: string;
  ordermin?: string | number;
  costmin?: string | number;
  lot_decimals?: number;
  pair_decimals?: number;
  leverage_buy?: Array<string | number>;
  leverage_sell?: Array<string | number>;
}

/** Highest value in a Kraken leverage list (e.g. ["2","3","5"] -> 5). 1 when the list is empty. */
function maxLeverage(list: Array<string | number> | undefined): number {
  if (!Array.isArray(list)) return 1;
  const nums = list.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 1);
  return nums.length > 0 ? Math.min(20, Math.max(1, Math.floor(Math.max(...nums)))) : 1;
}

/** Read the AssetPairs reply. Keeps only online pairs quoted in USD, USDT or USDC. */
export function parseKrakenPair(candidate: string, json: unknown): PairInfo | null {
  const j = json as { error?: string[]; result?: Record<string, RawPair> };
  if (Array.isArray(j?.error) && j.error.length > 0) return null;
  const rows = Object.values(j?.result ?? {});
  if (rows.length === 0) return null;
  const row = rows[0];
  if (!row || (row.status && row.status !== 'online')) return null;
  const altname = String(row.altname ?? candidate).toUpperCase();
  const ws = String(row.wsname ?? '').split('/');
  const base = (ws[0] || '').toUpperCase();
  const quoteRaw = (ws[1] || '').toUpperCase();
  const quote = KRAKEN_QUOTES.find((q) => q === quoteRaw);
  if (!base || !quote) return null;
  // Kraken balance keys use the AssetPairs `base` asset name (XXBT, XETH, XXDG, SOL...).
  const baseAsset = String(row.base || base).trim().toUpperCase() || base;
  const ordermin = Number(row.ordermin);
  const costmin = Number(row.costmin);
  const lotDecimals = Number(row.lot_decimals);
  const pairDecimals = Number(row.pair_decimals);
  return {
    source: 'kraken',
    symbol: altname,
    base,
    baseAsset,
    quote,
    ordermin: Number.isFinite(ordermin) && ordermin > 0 ? ordermin : 0,
    costmin: Number.isFinite(costmin) && costmin > 0 ? costmin : 0,
    lotDecimals: Number.isFinite(lotDecimals) && lotDecimals >= 0 ? Math.min(8, Math.floor(lotDecimals)) : 8,
    pairDecimals: Number.isFinite(pairDecimals) && pairDecimals >= 0 ? Math.floor(pairDecimals) : 8,
    maxLeverageLong: maxLeverage(row.leverage_buy),
    maxLeverageShort: maxLeverage(row.leverage_sell),
  };
}

/** Look up one Kraken pair by name (BTCUSD, XBTUSDT, DOGEUSD...) and cache the answer in D1. */
export async function krakenPair(env: Env, candidate: string): Promise<PairInfo | null> {  const key = `kpair:${candidate.toUpperCase()}`;
  const cached = await getJsonMeta<PairCache>(env, key);
  if (cached) {
    // Entries saved before leverage was read have no maxLeverage fields: refetch them once.
    if (cached.ref && cached.at && Date.now() - cached.at < TTL_PAIR_MS && cacheHasLeverage(cached.ref)) return cached.ref;
    if (!cached.ref && cached.at && Date.now() - cached.at < TTL_MISS_MS) return null;
  }
  try {
    const json = await fetchJson(`${KRAKEN_BASE}/0/public/AssetPairs?pair=${encodeURIComponent(candidate.toUpperCase())}`);
    const ref = parseKrakenPair(candidate, json);
    if (ref) {
      const entry: PairCache = { at: Date.now(), ref };
      await setMeta(env, key, JSON.stringify(entry));
      await setMeta(env, `kpair:${ref.symbol.toUpperCase()}`, JSON.stringify(entry));
      return ref;
    }
    // Remember "not listed" only when Kraken actually said so (not on a network failure).
    const errs = (json as { error?: string[] })?.error ?? [];
    if (errs.some((e) => /unknown asset pair/i.test(e))) {
      await setMeta(env, key, JSON.stringify({ at: Date.now(), ref: null } satisfies PairCache));
    }
  } catch {
    // Network error: fall through to the last cached value when there is one.
  }
  // Never return an old cache entry with no leverage data: it would cap every trade at 1x.
  const fallback = cached?.ref ?? null;
  return cacheHasLeverage(fallback) ? fallback : null;
}

/** Kraken OHLC candles for one pair and interval (1 or 60 minutes), oldest first. Returns [] on any error. */
async function fetchOhlc(symbol: string, interval: 1 | 60, lim: number): Promise<Candle[]> {
  try {
    const json = (await fetchJson(`${KRAKEN_BASE}/0/public/OHLC?pair=${encodeURIComponent(symbol)}&interval=${interval}`)) as {
      error?: string[];
      result?: Record<string, unknown>;
    };
    if (Array.isArray(json?.error) && json.error.length > 0) return [];
    const rowsRaw = Object.values(json?.result ?? {}).find((v) => Array.isArray(v));
    const rows = Array.isArray(rowsRaw) ? (rowsRaw as unknown[][]) : [];
    return rows
      .map((k) => ({
        time: Number(k[0]) * 1000,
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
      }))
      .filter((k) => Number.isFinite(k.time) && Number.isFinite(k.open) && Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close))
      .sort((a, b) => a.time - b.time)
      .slice(-lim);
  } catch {
    return [];
  }
}

interface RawBybitInstrument {
  symbol?: string;
  contractType?: string;
  status?: string;
  baseCoin?: string;
  quoteCoin?: string;
  priceFilter?: { tickSize?: string | number };
  lotSizeFilter?: { minOrderQty?: string | number; qtyStep?: string | number; minNotionalValue?: string | number };
  leverageFilter?: { maxLeverage?: string | number };
}

/** Read one Bybit instruments-info reply. Keeps only trading USDT linear perpetuals. */
export function parseBybitInstrument(candidate: string, json: unknown): PairInfo | null {
  const j = json as { retCode?: number; result?: { list?: RawBybitInstrument[] } };
  if (Number(j?.retCode) !== 0) return null;
  const row = Array.isArray(j?.result?.list) ? j.result?.list?.[0] : undefined;
  if (!row) return null;
  if (row.status && String(row.status) !== 'Trading') return null;
  const contract = String(row.contractType ?? '');
  if (contract && !/Perpetual/i.test(contract)) return null;
  const symbol = String(row.symbol ?? candidate).toUpperCase();
  const quote = String(row.quoteCoin ?? '').toUpperCase();
  if (quote !== 'USDT') return null;
  const base = String(row.baseCoin ?? candidate.toUpperCase().replace(/USDT$/, '')).toUpperCase() || symbol.replace(/USDT$/, '');
  const tickRaw = Number(row.priceFilter?.tickSize);
  const stepRaw = Number(row.lotSizeFilter?.qtyStep);
  const minQty = Number(row.lotSizeFilter?.minOrderQty);
  const minNotional = Number(row.lotSizeFilter?.minNotionalValue);
  const maxLevRaw = Number(row.leverageFilter?.maxLeverage);
  const qtyStep = Number.isFinite(stepRaw) && stepRaw > 0 ? stepRaw : undefined;
  const priceTick = Number.isFinite(tickRaw) && tickRaw > 0 ? tickRaw : undefined;
  // A missing or invalid venue cap uses the desk maximum, never a silent 1x.
  const maxLev = Number.isFinite(maxLevRaw) && maxLevRaw >= 1 ? Math.min(20, Math.max(1, Math.floor(maxLevRaw))) : MAX_LEVERAGE;
  return {
    source: 'bybit',
    symbol,
    base,
    baseAsset: base,
    quote: 'USDT',
    ordermin: Number.isFinite(minQty) && minQty > 0 ? minQty : 0,
    costmin: Number.isFinite(minNotional) && minNotional > 0 ? minNotional : 0,
    lotDecimals: qtyStep ? decimalsFromStep(qtyStep) : 8,
    pairDecimals: priceTick ? decimalsFromStep(priceTick) : 8,
    maxLeverageLong: maxLev,
    maxLeverageShort: maxLev,
    qtyStep,
    priceTick,
  };
}

/** Look up one Bybit linear perpetual symbol (BTCUSDT, 1000PEPEUSDT...) and cache the answer in D1. */
export async function bybitInstrument(env: Env, candidate: string): Promise<PairInfo | null> {
  const sym = candidate.toUpperCase();
  const key = `bpair:${sym}`;
  const cached = await getJsonMeta<PairCache>(env, key);
  if (cached) {
    // Refetch old cache entries that hold no real leverage cap (none, or the old 1x placeholder).
    if (
      cached.ref &&
      cached.at &&
      Date.now() - cached.at < TTL_PAIR_MS &&
      cached.ref.source === 'bybit' &&
      usableBybitCache(cached.ref)
    ) {
      return cached.ref;
    }
    if (!cached.ref && cached.at && Date.now() - cached.at < TTL_MISS_MS) return null;
  }
  try {
    const json = await fetchJson(`${bybitBaseUrls(env).public}/v5/market/instruments-info?category=linear&symbol=${encodeURIComponent(sym)}`);
    const ref = parseBybitInstrument(sym, json);
    if (ref) {
      const entry: PairCache = { at: Date.now(), ref };
      await setMeta(env, key, JSON.stringify(entry));
      await setMeta(env, `bpair:${ref.symbol.toUpperCase()}`, JSON.stringify(entry));
      return ref;
    }
    // Remember "not listed" only when Bybit actually answered with an error code (not on a network failure).
    const code = Number((json as { retCode?: number })?.retCode);
    const msg = String((json as { retMsg?: string })?.retMsg ?? '');
    if (code === 10001 || /symbol|not exist|invalid/i.test(msg)) {
      await setMeta(env, key, JSON.stringify({ at: Date.now(), ref: null } satisfies PairCache));
    }
  } catch {
    // Network error: fall through to the last cached value when there is one.
  }
  // Never return an old cache entry with no real leverage cap: it would open trades at 1x.
  const fallback = cached?.ref ?? null;
  return usableBybitCache(fallback) ? fallback : null;
}

/** Per-run market context: shares pair lookups, prices and candles between positions in one sync. */
export class PriceContext {
  private prices = new Map<string, Promise<number | null>>();
  private pairs = new Map<string, Promise<PairInfo | null>>();
  private hourlies = new Map<string, Promise<Candle[]>>();

  constructor(private env: Env) {}

  /**
   * Find a Kraken market for a signal base. USD is preferred; USDT and USDC are used when
   * there is no USD market (or when the live cash sits in USDT/USDC). Paper mode always uses this.
   */
  async resolve(pairRaw: string, preferredQuote?: KrakenQuote): Promise<MarketRef | null> {
    const signal = pairRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const base = signalBase(signal);
    if (!base) return null;
    const quotes: KrakenQuote[] = [];
    if (preferredQuote) quotes.push(preferredQuote);
    for (const q of KRAKEN_QUOTES) if (!quotes.includes(q)) quotes.push(q);
    for (const b of baseCandidates(base)) {
      for (const q of quotes) {
        const ref = await this.bySymbol(`${b}${q}`, 'kraken');
        if (ref) return { ...ref, pair: signal };
      }
    }
    return null;
  }

  /** Find a Bybit USDT linear perpetual for a signal base (BTC -> BTCUSDT, PEPE -> 1000PEPEUSDT). */
  async resolvePerp(pairRaw: string): Promise<MarketRef | null> {
    const signal = pairRaw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const base = signalBase(signal);
    if (!base) return null;
    const candidates: string[] = [];
    const add = (b: string) => {
      if (!b) return;
      const s = `${b}USDT`;
      if (!candidates.includes(s)) candidates.push(s);
    };
    add(base);
    if (!base.startsWith('1000')) add(`1000${base}`);
    if (base.startsWith('1000') && base.length > 4) add(base.slice(4));
    for (const c of candidates) {
      const ref = await this.bySymbol(c, 'bybit');
      if (ref) return { ...ref, pair: signal };
    }
    return null;
  }

  /** Full market details by symbol (Kraken pair name or Bybit symbol), cached in D1. */
  bySymbol(symbol: string, source: 'kraken' | 'bybit' = 'kraken'): Promise<PairInfo | null> {
    const sym = symbol.toUpperCase();
    const key = `${source}:${sym}`;
    let p = this.pairs.get(key);
    if (!p) {
      p = source === 'bybit' ? bybitInstrument(this.env, sym) : krakenPair(this.env, sym);
      this.pairs.set(key, p);
    }
    return p;
  }

  private async fetchKrakenPrice(symbol: string): Promise<number | null> {
    try {
      const json = (await fetchJson(`${KRAKEN_BASE}/0/public/Ticker?pair=${encodeURIComponent(symbol)}`)) as {
        error?: string[];
        result?: Record<string, { c?: string[] }>;
      };
      if (Array.isArray(json?.error) && json.error.length > 0) return null;
      const row = Object.values(json?.result ?? {})[0];
      const price = Number(row?.c?.[0]);
      return Number.isFinite(price) && price > 0 ? price : null;
    } catch {
      return null;
    }
  }

  private async fetchBybitPrice(symbol: string): Promise<number | null> {
    try {
      const json = (await fetchJson(`${bybitBaseUrls(this.env).public}/v5/market/tickers?category=linear&symbol=${encodeURIComponent(symbol)}`)) as {
        retCode?: number;
        result?: { list?: Array<{ lastPrice?: string; markPrice?: string }> };
      };
      if (Number(json?.retCode) !== 0) return null;
      const row = Array.isArray(json?.result?.list) ? json.result?.list?.[0] : undefined;
      const last = Number(row?.lastPrice);
      if (Number.isFinite(last) && last > 0) return last;
      const mark = Number(row?.markPrice);
      return Number.isFinite(mark) && mark > 0 ? mark : null;
    } catch {
      return null;
    }
  }

  /** Bybit klines (interval 1 or 60 minutes), oldest first. Returns [] on any error. */
  private async fetchBybitKlines(symbol: string, interval: 1 | 60, lim: number): Promise<Candle[]> {
    try {
      const want = Math.max(2, Math.min(1000, Math.max(lim, 200)));
      const json = (await fetchJson(
        `${bybitBaseUrls(this.env).public}/v5/market/kline?category=linear&symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${want}`,
      )) as { retCode?: number; result?: { list?: unknown[][] } };
      if (Number(json?.retCode) !== 0) return [];
      const rows = Array.isArray(json?.result?.list) ? json.result?.list ?? [] : [];
      return rows
        .map((k) => ({
          time: Number(k[0]),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
        }))
        .filter((k) => Number.isFinite(k.time) && Number.isFinite(k.open) && Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close))
        .sort((a, b) => a.time - b.time)
        .slice(-lim);
    } catch {
      return [];
    }
  }

  async price(ref: MarketRef): Promise<number | null> {
    const key = `${ref.source}:${ref.symbol}`;
    let p = this.prices.get(key);
    if (!p) {
      p = ref.source === 'bybit' ? this.fetchBybitPrice(ref.symbol) : this.fetchKrakenPrice(ref.symbol);
      this.prices.set(key, p);
    }
    const price = await p;
    if (price !== null) return price;
    const candles = await this.klines(ref, 2);
    const last = candles[candles.length - 1];
    return last ? last.close : null;
  }

  /** 1-minute candles, oldest first, at most 720. Kraken interval=1, or Bybit interval=1 (limit 1000). */
  async klines(ref: MarketRef, limit = 200): Promise<Candle[]> {
    const lim = Math.max(2, Math.min(720, Math.floor(limit)));
    if (ref.source === 'bybit') return this.fetchBybitKlines(ref.symbol, 1, lim);
    return fetchOhlc(ref.symbol, 1, lim);
  }

  /** 1-hour candles, oldest first, at most 720. Used for the AI market facts and bot 24h change. */
  async hourly(ref: MarketRef, limit = 30): Promise<Candle[]> {
    const lim = Math.max(2, Math.min(720, Math.floor(limit)));
    const key = `${ref.source}:${ref.symbol}`;
    let p = this.hourlies.get(key);
    if (!p) {
      p = ref.source === 'bybit' ? this.fetchBybitKlines(ref.symbol, 60, 720) : fetchOhlc(ref.symbol, 60, 720);
      this.hourlies.set(key, p);
    }
    return (await p).slice(-lim);
  }
}

/** Market facts computed from hourly candles, shown to the AI at lock in and again at the re-check. */
export interface MarketSummary {
  price: number;
  /** Percent change from the close 1 hour ago (or the open of the last candle when there is only one candle). */
  change1hPct: number | null;
  /** Percent change from the close 24 hours ago. Null when fewer than 25 hourly candles are available. */
  change24hPct: number | null;
  high24h: number | null;
  low24h: number | null;
  /** Where the price sits in the 24h range: 0 = at the low, 100 = at the high. */
  rangePosPct: number | null;
  /** Number of hourly candles read. */
  candles: number;
}

/** Build market facts for one price from Kraken hourly candles. Null when the price is not valid. */
export function summarizeMarket(hourly: Candle[], price: number | null): MarketSummary | null {
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  const rows = hourly
    .filter((k) => Number.isFinite(k.high) && Number.isFinite(k.low) && Number.isFinite(k.close) && k.high > 0 && k.low > 0)
    .sort((a, b) => a.time - b.time);
  const n = rows.length;
  if (n === 0) return { price, change1hPct: null, change24hPct: null, high24h: null, low24h: null, rangePosPct: null, candles: 0 };
  const pct = (from: number) => (from > 0 ? round(((price - from) / from) * 100, 2) : null);
  const base1h = n >= 2 ? rows[n - 2].close : rows[n - 1].open;
  const last24 = rows.slice(-24);
  const high24h = Math.max(...last24.map((k) => k.high));
  const low24h = Math.min(...last24.map((k) => k.low));
  const base24 = n >= 25 ? rows[n - 25].close : null;
  const rangePos = high24h > low24h ? Math.min(100, Math.max(0, ((price - low24h) / (high24h - low24h)) * 100)) : null;
  return {
    price,
    change1hPct: pct(base1h),
    change24hPct: base24 !== null ? pct(base24) : null,
    high24h: round(high24h, 8),
    low24h: round(low24h, 8),
    rangePosPct: rangePos !== null ? round(rangePos, 1) : null,
    candles: n,
  };
}

export function makePriceContext(env: Env): PriceContext {
  return new PriceContext(env);
}
