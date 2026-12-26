import type { Env } from '../env';
import type { ExchangeInfo } from '../../lib/types';
import type { ExchangeAdapter } from './types';
import { KrakenAdapter, type KrakenCreds } from './kraken';

export const DEFAULT_EXCHANGE = 'kraken';

/**
 * Exchange registry. Kraken is the only adapter today. Add another exchange by
 * implementing ExchangeAdapter and registering it here.
 * The owner's keys come from environment secrets (Wrangler secrets / Sites secrets); a member
 * passes their own decrypted keys (`creds`) from their key store. Never log or return keys.
 */
export function getExchange(env: Env, creds?: KrakenCreds): ExchangeAdapter | null {
  const name = (env.EXCHANGE || DEFAULT_EXCHANGE).toLowerCase();
  if (name === 'kraken') {
    const adapter = new KrakenAdapter(env, creds);
    return adapter.configured() ? adapter : null;
  }
  return null;
}

export function getExchangeInfo(env: Env): ExchangeInfo {
  const name = (env.EXCHANGE || DEFAULT_EXCHANGE).toLowerCase();
  if (name === 'kraken') {
    const key = (env.KRAKEN_API_KEY || '').trim();
    const secret = (env.KRAKEN_API_SECRET || '').trim();
    const missing: string[] = [];
    if (!key) missing.push('KRAKEN_API_KEY');
    if (!secret) missing.push('KRAKEN_API_SECRET');
    return {
      name: 'Kraken',
      configured: missing.length === 0,
      apiKeyHint: key ? `••••${key.slice(-4)}` : null,
      missing,
      canTrade: true,
      note:
        'Kraken spot via api.kraken.com, with spot margin. Each trade uses the most leverage Kraken allows for the coin (up to 20x, set in Settings → Trading) and pays margin from the free USD/USDT/USDC cash. Long and short trades and limit orders are supported. A margin order needs a margin-enabled Kraken account and a margin-enabled pair; pairs without margin use 1x and cannot short. Built from the public Kraken REST docs; margin and limit orders were not tested with real money in this build. Key permissions: Query Funds, Query Open/Closed Orders, Create & modify orders, Cancel/Close Orders. Never enable withdrawals.',
      cash: null,
      cashError: null,
    };
  }
  return {
    name: name || 'none',
    configured: false,
    apiKeyHint: null,
    missing: [],
    canTrade: false,
    note: `Exchange "${name}" is not implemented. Supported: kraken. Add an adapter in src/worker/exchange and register it in registry.ts.`,
    cash: null,
    cashError: null,
  };
}
