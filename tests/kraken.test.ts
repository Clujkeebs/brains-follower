import { afterEach, describe, expect, it, vi } from 'vitest';
import { KrakenAdapter, floorTo, fmtDecimal, krakenSign } from '../src/worker/exchange/kraken';
import { makePriceContext, parseKrakenPair, signalBase } from '../src/worker/prices';
import type { Env } from '../src/worker/env';

/** Tiny in-memory stand-in for the D1 meta table. */
function makeEnv(extra: Record<string, string> = {}) {
  const meta: Record<string, string> = {};
  const db = {
    batch: async () => [],
    prepare(sql: string) {
      const make = (args: unknown[]) => ({
        first: async () => {
          if (/SELECT value FROM meta WHERE key/.test(sql)) {
            const key = String(args[0]);
            return key in meta ? { value: meta[key] } : null;
          }
          return null;
        },
        run: async () => {
          if (/INSERT INTO meta/.test(sql)) meta[String(args[0])] = String(args[1]);
          return { meta: { changes: 1 } };
        },
        all: async () => ({ results: [] }),
      });
      return Object.assign(make([]), { bind: (...args: unknown[]) => make(args) });
    },
  };
  const env = { DB: db, KRAKEN_API_KEY: 'test-key', KRAKEN_API_SECRET: 'dGVzdC1zZWNyZXQtMTIz', ...extra } as unknown as Env;
  return { env, meta };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const PAIRS: Record<string, Record<string, unknown>> = {
  BTCUSD: { XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 } },
  BTCUSDT: { XBTUSDT: { altname: 'XBTUSDT', wsname: 'XBT/USDT', base: 'XXBT', quote: 'USDT', status: 'online', ordermin: '0.00006', costmin: '0.5', lot_decimals: 8, pair_decimals: 1 } },
  DOGEUSDT: { XDGUSDT: { altname: 'XDGUSDT', wsname: 'XDG/USDT', base: 'XXDG', quote: 'USDT', status: 'online', ordermin: '50', costmin: '0.5', lot_decimals: 8, pair_decimals: 5 } },
};

interface Call {
  url: string;
  body: string;
  headers: Record<string, string>;
}

/** Mock fetch for Kraken public + private endpoints. `override` can answer a request first. */
function mockKraken(override?: (url: URL, init?: RequestInit) => Response | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url: url.toString(), body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      const custom = override?.(url, init);
      if (custom) return custom;
      if (url.pathname === '/0/public/AssetPairs') {
        const pair = (url.searchParams.get('pair') || '').toUpperCase();
        const hit = PAIRS[pair];
        return hit ? json({ error: [], result: hit }) : json({ error: ['EQuery:Unknown asset pair'], result: {} });
      }
      if (url.pathname === '/0/public/Ticker') {
        return json({ error: [], result: { XXBTZUSD: { c: ['47000.0', '0.1'] } } });
      }
      if (url.pathname === '/0/public/OHLC') {
        return json({
          error: [],
          result: {
            XXBTZUSD: [
              [1798055880, '46900', '47100', '46800', '47000', '47000', '1', 10],
              [1798055940, '47000', '47050', '46950', '47033', '47020', '1', 10],
            ],
            last: 1798055880,
          },
        });
      }
      return json({ error: ['EGeneral:Unknown method'], result: {} });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Kraken request signing', () => {
  it('matches an independent reference signature for Balance', async () => {
    const sig = await krakenSign('dGVzdC1zZWNyZXQtMTIz', '/0/private/Balance', 'nonce=1700000000000');
    expect(sig).toBe('F+Goa2PoAXN8QBnc4WKYVnOOQp3+wyUGe7JA92yQOdMkikdtxhTrMEtYp4A2Hu5YjIvyCzFLQsaOnZcoXhTosA==');
  });

  it('matches an independent reference signature for AddOrder', async () => {
    const body = 'nonce=1700000000001&ordertype=market&type=buy&pair=XBTUSD&volume=49.87&oflags=viqc';
    const sig = await krakenSign('dGVzdC1zZWNyZXQtMTIz', '/0/private/AddOrder', body);
    expect(sig).toBe('K2Nqgxpmq6QjpELe97qTAD6NzB5foAqEO4aYnbWrlZIX3rZONQDSkJTXgy2Nz2rn01gx+QiIUQ9XjkzexBVIgQ==');
  });

  it('rounds amounts down so orders never exceed the cash or balance', () => {
    expect(floorTo(49.879, 2)).toBe(49.87);
    expect(floorTo(0.123456789, 8)).toBeCloseTo(0.12345678, 12);
    expect(fmtDecimal(49.87, 2)).toBe('49.87');
    expect(fmtDecimal(2, 8)).toBe('2');
    expect(fmtDecimal(0.00000123, 8)).toBe('0.00000123');
    // Float noise must not push a value down (0.29 * 100 = 28.999999999999996), and real dust must not round up.
    expect(floorTo(0.29, 2)).toBe(0.29);
    expect(floorTo(1.9999999999, 0)).toBe(1);
    // Whole numbers stay whole when no decimals are allowed.
    expect(fmtDecimal(10, 0)).toBe('10');
    expect(fmtDecimal(120, 0)).toBe('120');
    expect(fmtDecimal(0.001, 2)).toBe('0');
  });
});

describe('KrakenAdapter private calls', () => {
  it('reads free cash from BalanceEx (held order funds are not cash)', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') {
        return json({
          error: [],
          result: {
            ZUSD: { balance: '50.0000', hold_trade: '2.0000' },
            USDT: { balance: '10.0', hold_trade: '0' },
            USDC: { balance: '0' },
            XXBT: { balance: '0.5', hold_trade: '0' },
          },
        });
      }
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).getCash();
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ USD: 48, USDT: 10, USDC: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/0/private/BalanceEx');
    expect(calls[0].headers['api-key']).toBe('test-key');
    expect(calls[0].headers['api-sign']).toBeTruthy();
    expect(calls[0].body).toMatch(/^nonce=\d+$/);
  });

  it('falls back to the simple Balance endpoint when BalanceEx is refused', async () => {
    mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') return json({ error: ['EGeneral:Permission denied'], result: {} });
      if (url.pathname === '/0/private/Balance') return json({ error: [], result: { ZUSD: '12.5', USDT: '0', XXBT: '0.01' } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).getCash();
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ USD: 12.5, USDT: 0, USDC: 0 });
  });

  it('buys with viqc: the volume is the quote cash to spend', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['O-ABC'], descr: { order: 'buy 49.87 XBTUSD @ market' } } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).placeMarketOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 0.001, quoteAmount: 49.879, base: 'XBT', lotDecimals: 8 });
    expect(r).toEqual({ ok: true, data: { orderId: 'O-ABC', description: 'buy 49.87 XBTUSD @ market' } });
    const params = new URLSearchParams(calls[0].body);
    expect(params.get('ordertype')).toBe('market');
    expect(params.get('type')).toBe('buy');
    expect(params.get('pair')).toBe('XBTUSD');
    expect(params.get('volume')).toBe('49.87');
    expect(params.get('oflags')).toBe('viqc');
    expect(calls[0].headers['api-sign']).toBe(await krakenSign('dGVzdC1zZWNyZXQtMTIz', '/0/private/AddOrder', calls[0].body));
  });

  it('sells with the base quantity rounded down to the pair lot size', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['O-SELL'] } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).placeMarketOrder({ symbol: 'XBTUSD', side: 'SELL', qty: 0.123456789, lotDecimals: 5 });
    expect(r.ok).toBe(true);
    const params = new URLSearchParams(calls[0].body);
    expect(params.get('type')).toBe('sell');
    expect(params.get('volume')).toBe('0.12345');
    expect(params.get('oflags')).toBeNull();
  });

  it('returns the Kraken error text and never pretends an order worked', async () => {
    mockKraken((url) => {
      if (url.pathname === '/0/private/AddOrder') return json({ error: ['EOrder:Insufficient funds'], result: {} });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).placeMarketOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 1, quoteAmount: 50 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Insufficient funds');
  });

  it('refuses a zero buy without calling Kraken', async () => {
    const calls = mockKraken();
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).placeMarketOrder({ symbol: 'XBTUSD', side: 'BUY', qty: 0, quoteAmount: 0.001 });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('sells only the requested quantity and never more than the free coin balance', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') {
        return json({ error: [], result: { XXBT: { balance: '0.001234567', hold_trade: '0' }, XETH: { balance: '5', hold_trade: '0' }, ZUSD: { balance: '1', hold_trade: '0' } } });
      }
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['S-1'] } });
      return undefined;
    });
    const { env } = makeEnv();
    // The position says 999 coins (more than the account holds): the sell is capped at the free XXBT balance.
    const r = await new KrakenAdapter(env).closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 999, side: 'SELL', lotDecimals: 8 });
    expect(r).toEqual({ ok: true, data: { orderId: 'S-1' } });
    const adds = calls.filter((c) => c.url.endsWith('/AddOrder'));
    expect(adds).toHaveLength(1);
    const params = new URLSearchParams(adds[0].body);
    expect(params.get('type')).toBe('sell');
    expect(params.get('pair')).toBe('XBTUSD');
    expect(params.get('volume')).toBe('0.00123456');
  });

  it('uses the exact Kraken asset key and never sells a different coin', async () => {
    // The account holds XLM and ETH, but no XBT.
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') {
        return json({ error: [], result: { XXLM: { balance: '50', hold_trade: '0' }, XETH: { balance: '2', hold_trade: '0' } } });
      }
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['S-X'] } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 0.1, side: 'SELL', lotDecimals: 8 });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('No free XBT coins');
    expect(calls.filter((c) => c.url.endsWith('/AddOrder'))).toHaveLength(0);
  });

  it('closePosition for a partial exit sells the requested quantity from XXBT', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') return json({ error: [], result: { XXBT: { balance: '0.5', hold_trade: '0' } } });
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['S-2'] } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).closePosition({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', qty: 0.1234567, side: 'SELL', lotDecimals: 6 });
    expect(r.ok).toBe(true);
    const add = calls.find((c) => c.url.endsWith('/AddOrder'));
    expect(new URLSearchParams(add?.body ?? '').get('volume')).toBe('0.123456');
  });

  it('finds the legacy Kraken balance key when no asset key was passed (XBT -> XXBT)', async () => {
    const calls = mockKraken((url) => {
      if (url.pathname === '/0/private/BalanceEx') return json({ error: [], result: { XXBT: { balance: '0.01', hold_trade: '0' } } });
      if (url.pathname === '/0/private/AddOrder') return json({ error: [], result: { txid: ['S-3'] } });
      return undefined;
    });
    const { env } = makeEnv();
    const r = await new KrakenAdapter(env).closePosition({ symbol: 'XBTUSD', base: 'XBT', qty: 0.005, side: 'SELL', lotDecimals: 8 });
    expect(r.ok).toBe(true);
    const add = calls.find((c) => c.url.endsWith('/AddOrder'));
    expect(new URLSearchParams(add?.body ?? '').get('volume')).toBe('0.005');
  });
});

describe('Kraken market data', () => {
  it('parses a pair reply and rejects offline or non-cash quotes', () => {
    expect(parseKrakenPair('BTCUSD', { error: [], result: PAIRS.BTCUSD })).toMatchObject({ symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', quote: 'USD', costmin: 0.5, ordermin: 0.00006, lotDecimals: 8 });
    // Without a `base` field the wsname base is used.
    expect(parseKrakenPair('X', { error: [], result: { A: { altname: 'SOLUSD', wsname: 'SOL/USD' } } })).toMatchObject({ base: 'SOL', baseAsset: 'SOL', quote: 'USD' });
    expect(parseKrakenPair('X', { error: [], result: { A: { altname: 'XBTEUR', wsname: 'XBT/EUR', status: 'online' } } })).toBeNull();
    expect(parseKrakenPair('X', { error: [], result: { A: { altname: 'XBTUSD', wsname: 'XBT/USD', status: 'cancel_only' } } })).toBeNull();
    expect(parseKrakenPair('X', { error: ['EQuery:Unknown asset pair'], result: {} })).toBeNull();
  });

  it('resolves BTC to the Kraken XBTUSD market and caches it', async () => {
    const calls = mockKraken();
    const { env, meta } = makeEnv();
    const ctx = makePriceContext(env);
    const ref = await ctx.resolve('BTC');
    expect(ref).toMatchObject({ source: 'kraken', symbol: 'XBTUSD', base: 'XBT', baseAsset: 'XXBT', quote: 'USD', pair: 'BTC', lotDecimals: 8, costmin: 0.5, ordermin: 0.00006 });
    expect(meta['kpair:BTCUSD']).toContain('XBTUSD');
    expect(signalBase('BTCUSDT')).toBe('BTC');
    expect(signalBase('1000PEPEUSDT')).toBe('1000PEPE');
    // Second resolve of the same pair uses the D1 cache: one fetch only.
    const ref2 = await makePriceContext(env).resolve('BTC');
    expect(ref2?.symbol).toBe('XBTUSD');
    expect(calls.filter((c) => c.url.includes('AssetPairs'))).toHaveLength(1);
  });

  it('uses the preferred quote when the live cash is in USDT (DOGE -> XDGUSDT)', async () => {
    mockKraken();
    const { env } = makeEnv();
    const ref = await makePriceContext(env).resolve('DOGE', 'USDT');
    expect(ref).toMatchObject({ symbol: 'XDGUSDT', base: 'XDG', baseAsset: 'XXDG', quote: 'USDT', pair: 'DOGE' });
  });

  it('returns null for a coin not listed on Kraken and remembers the miss', async () => {
    const calls = mockKraken();
    const { env } = makeEnv();
    const ctx = makePriceContext(env);
    expect(await ctx.resolve('AT')).toBeNull();
    const afterFirst = calls.length;
    expect(afterFirst).toBe(3); // ATUSD, ATUSDT, ATUSDC
    expect(await makePriceContext(env).resolve('AT')).toBeNull();
    expect(calls.length).toBe(afterFirst);
  });

  it('reads the last price and 1-minute candles from Kraken', async () => {
    mockKraken();
    const { env } = makeEnv();
    const ctx = makePriceContext(env);
    const ref = await ctx.resolve('BTC');
    expect(ref).not.toBeNull();
    expect(await ctx.price(ref!)).toBe(47000);
    const candles = await ctx.klines(ref!, 10);
    expect(candles.map((c) => c.time)).toEqual([1798055880000, 1798055940000]);
    expect(candles[1]).toMatchObject({ open: 47000, high: 47050, low: 46950, close: 47033 });
  });

  it('falls back to the last candle close when the ticker fails', async () => {
    mockKraken((url) => (url.pathname === '/0/public/Ticker' ? json({ error: ['EQuery:Unknown asset pair'], result: {} }) : undefined));
    const { env } = makeEnv();
    const ctx = makePriceContext(env);
    const ref = await ctx.resolve('BTC');
    expect(await ctx.price(ref!)).toBe(47033);
  });
});
