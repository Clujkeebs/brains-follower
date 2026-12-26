// Pluggable exchange layer for LIVE mode.
// Kraken (spot: cash by default, spot margin when leverage > 1) and Bybit v5 USDT linear
// perpetuals are implemented. Paper mode never touches this code. Keys come from environment
// secrets (the owner) or from the person's own encrypted key store (every member who goes live
// brings their own exchange account).

/** Free cash per cash currency. All three count as $1 each. */
export interface CashBalances {
  USD: number;
  USDT: number;
  USDC: number;
}

export type QuoteCurrency = keyof CashBalances;

/** Venue order model: Kraken spot/spot margin, or linear perpetuals (Bybit). */
export type ExchangeKind = 'spot-margin' | 'perp';

export interface MarketOrderRequest {
  /** Exchange market symbol: Kraken pair name (e.g. XBTUSD) or Bybit symbol (e.g. BTCUSDT). */
  symbol: string;
  side: 'BUY' | 'SELL';
  /** Base coin quantity (always used for sells, margin orders and every perpetual order). */
  qty: number;
  /** Kraken cash buy at 1x: quote cash to spend (USD/USDT/USDC). Buys never use more than this. Ignored by perpetual venues. */
  quoteAmount?: number;
  /** Base coin name (e.g. XBT) for notes and error text. */
  base?: string;
  /** Exact Kraken asset name from AssetPairs (e.g. XXBT) for the balance lookup on sells. */
  baseAsset?: string;
  /** Max decimals allowed for the base quantity on this pair. */
  lotDecimals?: number;
  /** Perpetual lot step in base units (Bybit qtyStep). Quantity is rounded down to this step. */
  qtyStep?: number;
  clientOrderId?: string;
  /** 1 = cash on Kraken (default). 2-20 = Kraken spot margin. On Bybit 1-20 = perpetual leverage. */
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
  /** Perpetual lot step in base units (Bybit qtyStep). */
  qtyStep?: number;
  /** Perpetual price tick (Bybit tickSize). Price is rounded down to this tick. */
  priceTick?: number;
  timeInForce?: 'GTC' | 'IOC';
  clientOrderId?: string;
}

/** What the exchange says about one order (used to see if a limit order filled). */
export interface OrderStatus {
  status: 'open' | 'closed' | 'canceled' | 'expired' | 'pending' | 'unknown';
  /** Average fill price when the exchange reports it, else the order price. */
  price: number | null;
  /** Base quantity that was executed. */
  volExec: number;
  /** Market symbol of the order when the venue reports it (Bybit needs it to cancel). */
  symbol?: string | null;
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

/** One perpetual funding settlement. Positive = received, negative = paid. */
export interface FundingPayment {
  id: string;
  symbol: string;
  amount: number;
  currency: string;
  /** Settlement time in milliseconds. */
  time: number;
}

export interface ClosePositionRequest {
  symbol: string;
  base: string;
  baseAsset?: string;
  qty: number;
  side: 'BUY' | 'SELL';
  lotDecimals?: number;
  leverage?: number;
  qtyStep?: number;
  priceTick?: number;
}

export interface ExchangeAdapter {
  readonly name: string;
  readonly venue?: string;
  readonly kind?: ExchangeKind;
  configured(): boolean;
  /** Free balances keyed by asset (Kraken asset names, or coin names such as USDT on Bybit). */
  getBalances(): Promise<ExchangeResult<Record<string, number>>>;
  /** Free cash in USD, USDT and USDC. */
  getCash(): Promise<ExchangeResult<CashBalances>>;
  placeMarketOrder(req: MarketOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>>;
  /** Resting limit order (GTC by default). */
  placeLimitOrder?(req: LimitOrderRequest): Promise<ExchangeResult<{ orderId: string; description?: string }>>;
  /**
   * Close all or part of a position with a market order on the opposite side.
   * Kraken cash long (leverage 1): sells at most qty coins and never more than the free balance.
   * Kraken margin (leverage > 1): sends the opposite-side order for the tracked quantity.
   * Bybit perpetual: reduce-only opposite-side market order, capped at the live position size.
   */
  closePosition(req: ClosePositionRequest): Promise<ExchangeResult<{ orderId?: string }>>;
  /** Status of one order (limit order fills, cancellations). `symbol` is needed on Bybit when known. */
  getOrder?(orderId: string, symbol?: string): Promise<ExchangeResult<OrderStatus>>;
  /** Cancel one open order. `symbol` is needed on Bybit when known. */
  cancelOrder?(orderId: string, symbol?: string): Promise<ExchangeResult<{ count?: number }>>;
  /** Perpetual funding settlements between two times (ms). Optional: spot venues have none. */
  getFundingPayments?(startMs: number, endMs: number): Promise<ExchangeResult<FundingPayment[]>>;
}
