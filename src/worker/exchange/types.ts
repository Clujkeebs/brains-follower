// Pluggable exchange layer for LIVE mode.
// Kraken (cash account, spot) is implemented. Paper mode never touches this code.
// Keys always come from environment variables (Wrangler secrets / Sites secrets).

/** Free cash per cash currency. All three count as $1 each. */
export interface CashBalances {
  USD: number;
  USDT: number;
  USDC: number;
}

export type QuoteCurrency = keyof CashBalances;

export interface MarketOrderRequest {
  /** Kraken pair name (altname), e.g. XBTUSD. */
  symbol: string;
  side: 'BUY' | 'SELL';
  /** Sell: base coin quantity. */
  qty: number;
  /** Buy: quote cash to spend (USD/USDT/USDC). Buys never use more than this. */
  quoteAmount?: number;
  /** Base coin name (e.g. XBT) for notes and error text. */
  base?: string;
  /** Exact Kraken asset name from AssetPairs (e.g. XXBT) for the balance lookup on sells. */
  baseAsset?: string;
  /** Max decimals allowed for the base quantity on this pair. */
  lotDecimals?: number;
  clientOrderId?: string;
}

export interface ExchangeResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  /**
   * Only on failures: true = the exchange definitely refused the request (it answered with an
   * error, or the request was refused before sending), so no order exists. False or undefined =
   * the outcome is unknown (timeout, network error, non-JSON or HTTP error reply): an order may exist.
   */
  rejected?: boolean;
}

export interface ExchangeAdapter {
  readonly name: string;
  configured(): boolean;
  /** Free balances per Kraken asset key (available = balance + credit - credit used - held). */
  getBalances(): Promise<ExchangeResult<Record<string, number>>>;
  /** Free cash in USD, USDT and USDC. */
  getCash(): Promise<ExchangeResult<CashBalances>>;
  placeMarketOrder(req: MarketOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>>;
  /** Sell at most qty coins (and never more than the free balance) to close or partly close a long. No leverage. */
  closePosition(req: {
    symbol: string;
    base: string;
    baseAsset?: string;
    qty: number;
    side: 'BUY' | 'SELL';
    lotDecimals?: number;
  }): Promise<ExchangeResult<{ orderId?: string }>>;
}
