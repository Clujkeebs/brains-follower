// Minimal Cloudflare bindings used by the worker (no extra type packages needed).

export interface D1Result<T = unknown> {
  results: T[];
  success: boolean;
  meta?: { changes?: number; last_row_id?: number; duration?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface R2ObjectInfo {
  key: string;
  size: number;
  uploaded?: string | Date;
}

export interface R2ObjectBody {
  key: string;
  size: number;
  uploaded?: string | Date;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface R2Bucket {
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ objects: R2ObjectInfo[]; truncated?: boolean; cursor?: string }>;
  delete(keys: string | string[]): Promise<void>;
}

export interface Env {
  DB: D1Database;
  /** Private R2 bucket for database backups (optional; attached by Freebuff Sites as FILES). */
  FILES?: R2Bucket;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  /** Dashboard password. Required before live mode can be enabled. */
  OWNER_TOKEN?: string;
  /** Secret URL path segment. Extra dashboard address at /s/<SECRET_PATH>/. Without OWNER_TOKEN it is the only one. */
  SECRET_PATH?: string;
  /** Sign in with Freebuff. All three are added by Freebuff Sites. Without them nobody can sign up. */
  FREEBUFF_CLIENT_ID?: string;
  FREEBUFF_ISSUER?: string;
  APP_ORIGIN?: string;
  /** Telegram channel usernames to add to the list in src/config/channels.ts (comma separated). */
  CHANNEL?: string;
  /** Default seconds between Telegram polls when no value is saved in the dashboard. Default: 120. */
  POLL_INTERVAL_SEC?: string;
  /** Exchange for live mode: kraken (spot/spot margin, default) or bybit (USDT linear perpetuals). */
  EXCHANGE?: string;
  /** Kraken API key for the owner desk (permissions: Query Funds, Query Orders, Create/Cancel orders; never withdrawals). */
  KRAKEN_API_KEY?: string;
  KRAKEN_API_SECRET?: string;
  /** Override for the Kraken API host. Default: https://api.kraken.com. */
  KRAKEN_BASE_URL?: string;
  /** Bybit API key for the owner desk (EXCHANGE=bybit; permissions: Contract orders/positions and Account read; never withdrawals). */
  BYBIT_API_KEY?: string;
  BYBIT_API_SECRET?: string;
  /** Override for the Bybit private API host. Default: https://api.bybit.com. */
  BYBIT_BASE_URL?: string;
  /** Override for the Bybit public market data host. Default: BYBIT_BASE_URL, else https://api.bybit.com. */
  BYBIT_PUBLIC_URL?: string;
  /** Set to 1 to send Bybit live orders and balance reads to the demo host https://api-demo.bybit.com. */
  BYBIT_DEMO?: string;
  /** Optional free Google AI Studio key. Enables Gemini reviews with image reading. */
  GEMINI_API_KEY?: string;
  /** Gemini model id. Default: gemini-3.5-flash-lite. */
  GEMINI_MODEL?: string;
  /** Optional free Kilo AI Gateway token (app.kilo.ai/profile). Free models work without it. */
  KILO_API_KEY?: string;
  /** Optional key for the OpenAI-compatible line in src/config/models.ts. Any key env name works there. */
  OPENAI_API_KEY?: string;
  /** Kilo text model id. Default: nvidia/nemotron-3.5-lightning:free. */
  KILO_MODEL?: string;
  /** Kilo vision model id used for attached images. Default: nvidia/nemotron-3.5-super-vl:free. Set to "off" to skip images. */
  KILO_VISION_MODEL?: string;
  /**
   * Secret that encrypts the keys members save themselves (Settings → My keys). Any long random
   * string. When unset, OWNER_TOKEN (else CRON_KEY) is used. Changing it makes saved keys unreadable.
   */
  KEYS_SECRET?: string;
  /** Secret for the protected /api/cron endpoint that external schedulers call. */
  CRON_KEY?: string;
  /** Optional second scheduler key, so a backup scheduler keeps working when the first one is late. */
  CRON_KEY_2?: string;
  /** Local testing only: enables POST /api/dev/ingest. Never set this in production. */
  DEV_SIMULATE?: string;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
