import type { Env } from '../env';
import type { ExchangeInfo } from '../../lib/types';
import type { ExchangeAdapter } from './types';
import { KrakenAdapter } from './kraken';

export const DEFAULT_EXCHANGE = 'kraken';

/**
 * Exchange registry. Kraken is the only adapter today. Add another exchange by
 * implementing ExchangeAdapter and registering it here.
 * Keys always come from environment variables (Wrangler secrets / Sites secrets).
 */
export function getExchange(env: Env): ExchangeAdapter | null {
  const name = (env.EXCHANGE || DEFAULT_EXCHANGE).toLowerCase();
  if (name === 'kraken') {
    const adapter = new KrakenAdapter(env);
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
        'Kraken cash account (spot) via api.kraken.com. The desk buys with the free USD/USDT/USDC cash in the account, uses no leverage and cannot short. Sell orders use the coins held in the account. The adapter follows the public Kraken REST docs and was not tested with real keys in this build. Key permissions needed: Query Funds and Create & modify orders. Never enable withdrawals.',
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
