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

export interface Env {
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  /** Dashboard password. Required before live mode can be enabled. */
  OWNER_TOKEN?: string;
  /** Secret URL path segment. When set, the dashboard is served only at /s/<SECRET_PATH>/. */
  SECRET_PATH?: string;
  /** Telegram channel usernames to add to the list in src/config/channels.ts (comma separated). */
  CHANNEL?: string;
  /** Default seconds between Telegram polls when no value is saved in the dashboard. Default: 45. */
  POLL_INTERVAL_SEC?: string;
  /** Exchange name for live mode. Default: kraken. */
  EXCHANGE?: string;
  /** Kraken API key (permissions: Query Funds + Create & modify orders, never withdrawals). */
  KRAKEN_API_KEY?: string;
  KRAKEN_API_SECRET?: string;
  /** Override for the Kraken API host. Default: https://api.kraken.com. */
  KRAKEN_BASE_URL?: string;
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
