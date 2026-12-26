// Pluggable exchange layer for LIVE mode.
// Kraken (spot: cash by default, spot margin when leverage > 1) is implemented. Paper mode
// never touches this code. Keys come from environment secrets (the owner) or from the person's
// own encrypted key store (every member who goes live brings their own Kraken account).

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
  /** Base coin quantity (always used for sells and for every margin order). */
  qty: number;
  /** Cash buy at 1x: quote cash to spend (USD/USDT/USDC). Buys never use more than this. */
  quoteAmount?: number;
  /** Base coin name (e.g. XBT) for notes and error text. */
  base?: string;
  /** Exact Kraken asset name from AssetPairs (e.g. XXBT) for the balance lookup on sells. */
  baseAsset?: string;
  /** Max decimals allowed for the base quantity on this pair. */
  lotDecimals?: number;
  clientOrderId?: string;
  /** 1 = cash (default). 2-20 = Kraken spot margin: the order uses leverage and volume is in base units. */
  leverage?: number;
}

export interface LimitOrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  /** Base coin quantity to buy or sell. */
  qty: number;
  limitPrice: number;
  leverage?: number;
  base?: string;
  lotDecimals?: number;
  /** Price decimals allowed for this pair. */
  pairDecimals?: number;
  timeInForce?: 'GTC' | 'IOC';
  clientOrderId?: string;
}

/** What Kraken says about one order (used to see if a limit order filled). */
export interface OrderStatus {
  status: 'open' | 'closed' | 'canceled' | 'expired' | 'pending' | 'unknown';
  /** Average fill price when Kraken reports it, else the order price. */
  price: number | null;
  /** Base quantity that was executed. */
  volExec: number;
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
  /** Resting limit order (GTC by default). */
  placeLimitOrder?(req: LimitOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>>;
  /**
   * Close all or part of a position with a market order on the opposite side.
   * Cash long (leverage 1): sells at most qty coins and never more than the free balance.
   * Margin (leverage > 1): sends the opposite-side order for the tracked quantity; Kraken nets
   * it against the open margin position (first in, first out).
   */
  closePosition(req: {
    symbol: string;
    base: string;
    baseAsset?: string;
    qty: number;
    side: 'BUY' | 'SELL';
    lotDecimals?: number;
    leverage?: number;
  }): Promise<ExchangeResult<{ orderId?: string }>>;
  /** Status of one order (limit order fills, cancellations). */
  getOrder?(orderId: string): Promise<ExchangeResult<OrderStatus>>;
  /** Cancel one open order. */
  cancelOrder?(orderId: string): Promise<ExchangeResult<{ count?: number }>>;
}
