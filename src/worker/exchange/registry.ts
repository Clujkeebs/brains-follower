import type { Env } from '../env';
import type { ExchangeInfo } from '../../lib/types';
import type { ExchangeAdapter } from './types';
import { KrakenAdapter } from './kraken';
import { BybitAdapter } from './bybit';
import type { BybitCreds } from './bybit';

export const DEFAULT_EXCHANGE = 'kraken';

/** Exchange API credentials for one account (owner env keys or a member's own saved keys). */
export interface ExchangeCreds {
  apiKey: string;
  secret: string;
}
export type { BybitCreds };

const rawExchange = (env: Env): string => (env.EXCHANGE || DEFAULT_EXCHANGE).trim().toLowerCase();

/** Venue name used for orders and messages. Default: kraken. */
export function exchangeVenue(env: Env): 'kraken' | 'bybit' | null {
  const name = rawExchange(env);
  return name === 'kraken' || name === 'bybit' ? name : null;
}

/** True when live mode uses linear perpetuals (Bybit): leverage 1-20x, longs and shorts, funding. */
export function isPerpVenue(env: Env): boolean {
  return exchangeVenue(env) === 'bybit';
}

/** Display name of the configured exchange: Kraken, Bybit, or the raw unimplemented name. */
export function venueLabel(env: Env): string {
  const name = rawExchange(env);
  if (name === 'bybit') return 'Bybit';
  if (name === 'kraken' || !name) return 'Kraken';
  return name;
}

/** Environment secret names the owner must set for the configured exchange. */
export function ownerKeyEnv(env: Env): string[] {
  return isPerpVenue(env) ? ['BYBIT_API_KEY', 'BYBIT_API_SECRET'] : ['KRAKEN_API_KEY', 'KRAKEN_API_SECRET'];
}

/**
 * Exchange registry. Kraken (spot / spot margin) and Bybit (USDT linear perpetuals) are
 * implemented. The owner's keys come from environment secrets (Wrangler secrets / Sites
 * secrets); a member passes their own decrypted keys (`creds`) from their key store.
 * Never log or return keys.
 */
export function getExchange(env: Env, creds?: ExchangeCreds): ExchangeAdapter | null {
  const name = rawExchange(env);
  if (name === 'kraken') {
    const adapter = new KrakenAdapter(env, creds);
    return adapter.configured() ? adapter : null;
  }
  if (name === 'bybit') {
    const adapter = new BybitAdapter(env, creds);
    return adapter.configured() ? adapter : null;
  }
  return null;
}

export function getExchangeInfo(env: Env): ExchangeInfo {
  const name = rawExchange(env);
  if (name === 'kraken') {
    const key = (env.KRAKEN_API_KEY || '').trim();
    const secret = (env.KRAKEN_API_SECRET || '').trim();
    const missing: string[] = [];
    if (!key) missing.push('KRAKEN_API_KEY');
    if (!secret) missing.push('KRAKEN_API_SECRET');
    return {
      name: 'Kraken',
      venue: 'kraken',
      kind: 'spot-margin',
      ownerKeyEnv: ['KRAKEN_API_KEY', 'KRAKEN_API_SECRET'],
      configured: missing.length === 0,
      apiKeyHint: key ? `••••${key.slice(-4)}` : null,
      missing,
      canTrade: true,
      note:
        'Kraken spot via api.kraken.com, with spot margin. Each trade uses the most leverage Kraken lists for the coin (Kraken lists at most 10x on any pair, for example 10x on BTC/USD), capped by Settings → Trading (20x max; only Bybit perpetuals can reach 20x), and pays margin from the free USD/USDT/USDC cash. Long and short trades and limit orders are supported. A margin order needs a margin-enabled Kraken account and a margin-enabled pair; pairs without margin use 1x and cannot short. Built from the public Kraken REST docs; margin and limit orders were not tested with real money in this build. Key permissions: Query Funds, Query Open/Closed Orders, Create & modify orders, Cancel/Close Orders. Never enable withdrawals.',
      cash: null,
      cashError: null,
    };
  }
  if (name === 'bybit') {
    const key = (env.BYBIT_API_KEY || '').trim();
    const secret = (env.BYBIT_API_SECRET || '').trim();
    const missing: string[] = [];
    if (!key) missing.push('BYBIT_API_KEY');
    if (!secret) missing.push('BYBIT_API_SECRET');
    return {
      name: 'Bybit',
      venue: 'bybit',
      kind: 'perp',
      ownerKeyEnv: ['BYBIT_API_KEY', 'BYBIT_API_SECRET'],
      configured: missing.length === 0,
      apiKeyHint: key ? `••••${key.slice(-4)}` : null,
      missing,
      canTrade: true,
      note:
        'Bybit USDT linear perpetuals (v5 API, UNIFIED account, one-way position mode). Every trade is a long or short perpetual from 1x to the desk limit (20x max) set in Settings → Trading, with margin in free USDT cash. Market and limit orders are supported. A conditional reduce-only stop-market order rests on Bybit at the stop loss (moved when the stop moves, cancelled on close), so the position is protected if the desk is offline; the desk also closes stops and targets itself with reduce-only market orders. Each entry is reconciled once to the real Bybit fill price, quantity and fee. If Bybit closes a position itself (a manual close or a liquidation), the desk closes its position with the Bybit closed PnL. Perpetual funding is read from your Bybit transaction log and booked to each live position (paid or received). One desk position per market: close a position before a new trade on the same coin. Set the Bybit account to one-way position mode. Built from the public Bybit v5 docs; live orders were not tested with real money in this build. Bybit blocks some regions (for example the US). For testing use BYBIT_DEMO=1 (api-demo.bybit.com). Key permissions: Contract — Orders & Positions (read and write) and Account — Read; no withdrawal or transfer permission (Bybit keys cannot withdraw when IP-bound, keep IP binding on).',
      cash: null,
      cashError: null,
    };
  }
  return {
    name: name || 'none',
    venue: name || 'none',
    kind: 'unknown',
    ownerKeyEnv: [],
    configured: false,
    apiKeyHint: null,
    missing: [],
    canTrade: false,
    note: `Exchange "${name}" is not implemented. Supported: kraken, bybit. Add an adapter in src/worker/exchange and register it in registry.ts.`,
    cash: null,
    cashError: null,
  };
}
