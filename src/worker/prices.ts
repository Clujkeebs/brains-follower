// Public Kraken spot market data for paper fills and position tracking. No API keys are used here.
// Docs: https://docs.kraken.com/api-reference/market-data/
//   GET /0/public/AssetPairs?pair=XBTUSD  -> pair name, base/quote, minimum order size, lot decimals
//   GET /0/public/Ticker?pair=XBTUSD      -> last trade price (result.c[0])
//   GET /0/public/OHLC?pair=XBTUSD&interval=1 -> 1-minute candles (time is in seconds)
//   GET /0/public/OHLC?pair=XBTUSD&interval=60 -> 1-hour candles (market facts for the AI trade call)

import { round, type Candle } from '../lib/engine';
import type { Env } from './env';
import { getJsonMeta, setMeta } from './db';

export type KrakenQuote = 'USD' | 'USDT' | 'USDC';
export const KRAKEN_QUOTES: KrakenQuote[] = ['USD', 'USDT', 'USDC'];

export interface MarketRef {
  source: 'kraken';
  /** Kraken pair name used for orders and market data (altname), e.g. XBTUSD. */
  symbol: string;
  /** Symbol from the signal (BTC) or the Kraken base (XBT). */
  pair: string;
  /** Base coin name on Kraken, e.g. XBT or XDG. */
  base: string;
  /** Exact Kraken asset name from AssetPairs for balance lookups, e.g. XXBT, XETH, XDG, SOL. */
  baseAsset: string;
  quote: KrakenQuote;
  /** Smallest order size in base units. */
  ordermin: number;
  /** Smallest order cost in quote currency (USD). */
  costmin: number;
  lotDecimals: number;
  pairDecimals: number;
  /** Highest spot-margin leverage Kraken offers for longs on this pair (1 = cash only). */
  maxLeverageLong: number;
  /** Highest spot-margin leverage Kraken offers for shorts on this pair (1 = no margin short). */
  maxLeverageShort: number;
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
export async function krakenPair(env: Env, candidate: string): Promise<PairInfo | null> {
  const key = `kpair:${candidate.toUpperCase()}`;
  const cached = await getJsonMeta<PairCache>(env, key);
  if (cached) {
    // Entries saved before leverage was read have no maxLeverage fields: refetch them once.
    if (cached.ref && cached.at && Date.now() - cached.at < TTL_PAIR_MS && typeof cached.ref.maxLeverageLong === 'number') return cached.ref;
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
  return cached?.ref ?? null;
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

/** Per-run market context: shares pair lookups, prices and candles between positions in one sync. */
export class PriceContext {
  private prices = new Map<string, Promise<number | null>>();
  private pairs = new Map<string, Promise<PairInfo | null>>();
  private hourlies = new Map<string, Promise<Candle[]>>();

  constructor(private env: Env) {}

  /**
   * Find a Kraken market for a signal base. USD is preferred; USDT and USDC are used when
   * there is no USD market (or when the live cash sits in USDT/USDC).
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
        const ref = await this.bySymbol(`${b}${q}`);
        if (ref) return { ...ref, pair: signal };
      }
    }
    return null;
  }

  /** Full pair details by Kraken pair name (e.g. XBTUSD), cached in D1. */
  bySymbol(symbol: string): Promise<PairInfo | null> {
    const sym = symbol.toUpperCase();
    let p = this.pairs.get(sym);
    if (!p) {
      p = krakenPair(this.env, sym);
      this.pairs.set(sym, p);
    }
    return p;
  }

  async price(ref: MarketRef): Promise<number | null> {
    let p = this.prices.get(ref.symbol);
    if (!p) {
      p = (async () => {
        try {
          const json = (await fetchJson(`${KRAKEN_BASE}/0/public/Ticker?pair=${encodeURIComponent(ref.symbol)}`)) as {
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
      })();
      this.prices.set(ref.symbol, p);
    }
    const price = await p;
    if (price !== null) return price;
    const candles = await this.klines(ref, 2);
    const last = candles[candles.length - 1];
    return last ? last.close : null;
  }

  /** 1-minute Kraken candles, oldest first, at most 720 (Kraken's limit for interval=1). */
  async klines(ref: MarketRef, limit = 200): Promise<Candle[]> {
    const lim = Math.max(2, Math.min(720, Math.floor(limit)));
    return fetchOhlc(ref.symbol, 1, lim);
  }

  /** 1-hour Kraken candles, oldest first, at most 720. Used for the AI market facts. */
  async hourly(ref: MarketRef, limit = 30): Promise<Candle[]> {
    const lim = Math.max(2, Math.min(720, Math.floor(limit)));
    let p = this.hourlies.get(ref.symbol);
    if (!p) {
      p = fetchOhlc(ref.symbol, 60, 720);
      this.hourlies.set(ref.symbol, p);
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
