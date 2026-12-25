// Memecoin terminal connections. A terminal is any app or script that sends trade
// calls to the desk: a memecoin terminal with a webhook, an API/feed URL, or a local
// bot. The desk can receive calls on a webhook and poll an optional JSON feed.
//
// Connections live in D1 meta (terminals:list) and are managed in the dashboard
// (Settings → Memecoin terminal). The webhook secret is only an intake token: it
// never gives access to exchange keys or a wallet. Never ask for a seed phrase or
// private key here.

import { isSafeKeyEnvName } from './models';

export interface TerminalConfig {
  /** Short stable id, used in the synthetic source channel terminal:<id>. */
  id: string;
  name: string;
  /** Optional JSON feed polled during sync. null = webhook only. */
  feedUrl: string | null;
  /** Optional env var name that holds the feed API key (sent as Bearer). */
  keyEnv: string | null;
  /** Shared secret for POST /api/terminal/webhook (x-terminal-secret header). */
  secret: string;
  enabled: boolean;
}

export interface TerminalInput {
  id?: unknown;
  name?: unknown;
  feedUrl?: unknown;
  keyEnv?: unknown;
  secret?: unknown;
  enabled?: unknown;
}

export const TERMINALS_KEY = 'terminals:list';
export const MAX_TERMINALS = 5;

const TERMINAL_CHANNEL_PREFIX = 'terminal:';
const SECRET_RE = /^[A-Za-z0-9._~-]{16,128}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Synthetic source channel for one terminal connection. */
export function terminalChannel(id: string): string {
  return `${TERMINAL_CHANNEL_PREFIX}${id}`;
}

/** True for a channel string that came from a memecoin terminal, not Telegram. */
export function isTerminalChannel(channel: string | null | undefined): boolean {
  return typeof channel === 'string' && channel.startsWith(TERMINAL_CHANNEL_PREFIX);
}

/** Terminal id from a synthetic channel, or '' for a Telegram handle. */
export function terminalIdFromChannel(channel: string | null | undefined): string {
  return isTerminalChannel(channel) ? String(channel).slice(TERMINAL_CHANNEL_PREFIX.length) : '';
}

/** New random webhook secret (24 random bytes as hex). */
export function generateTerminalSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lowercase id slug from a terminal name. */
export function slugifyTerminalName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return slug || 'terminal';
}

/** Accept an http(s) feed URL with no embedded credentials. Returns the trimmed URL or null. */
export function normalizeTerminalFeedUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || s.length > 500) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  return s;
}

/** Validate and normalize one terminal add/update input. Keep `current.secret` when no new secret is given. */
export function normalizeTerminalInput(input: TerminalInput, existing: TerminalConfig[] = [], current?: TerminalConfig): TerminalConfig {
  const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  if (!name) throw new Error('Terminal name is required');

  let feedUrl: string | null = null;
  if (input.feedUrl !== undefined && input.feedUrl !== null && typeof input.feedUrl !== 'string') {
    throw new Error('Feed URL must be text');
  }
  if (typeof input.feedUrl === 'string' && input.feedUrl.trim()) {
    feedUrl = normalizeTerminalFeedUrl(input.feedUrl);
    if (!feedUrl) throw new Error('Feed URL must be a valid http:// or https:// address with no user name or password');
  }

  let keyEnv: string | null = null;
  if (input.keyEnv !== undefined && input.keyEnv !== null && typeof input.keyEnv !== 'string') {
    throw new Error('API key env name must be text');
  }
  if (typeof input.keyEnv === 'string' && input.keyEnv.trim()) {
    keyEnv = input.keyEnv.trim().toUpperCase();
    if (!isSafeKeyEnvName(keyEnv)) {
      throw new Error('Key env name must end in _KEY or _API_KEY and must not be a desk secret, e.g. GMGN_API_KEY');
    }
  }

  let secret = current?.secret ?? '';
  if (input.secret !== undefined && input.secret !== null && typeof input.secret !== 'string') {
    throw new Error('Webhook secret must be text');
  }
  if (typeof input.secret === 'string' && input.secret.trim()) {
    const s = input.secret.trim();
    if (!SECRET_RE.test(s)) {
      throw new Error('Webhook secret must be 16-128 letters, numbers, dots, dashes or underscores (leave empty to generate one)');
    }
    secret = s;
  }
  if (!secret) secret = generateTerminalSecret();

  const enabled = typeof input.enabled === 'boolean' ? input.enabled : current ? current.enabled : true;
  let id = current?.id ?? '';
  if (!id) {
    const base = slugifyTerminalName(name);
    id = base;
    let n = 2;
    while (existing.some((t) => t.id === id)) id = `${base}-${n++}`;
  }

  return { id, name, feedUrl, keyEnv, secret, enabled };
}

/** Clean a stored terminal list: valid rows only, unique ids, at most MAX_TERMINALS. */
export function normalizeTerminalList(input: unknown): TerminalConfig[] {
  if (!Array.isArray(input)) return [];
  const out: TerminalConfig[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim().toLowerCase() : '';
    if (!ID_RE.test(id) || seen.has(id)) continue;
    const name = typeof row.name === 'string' ? row.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (!name) continue;
    const secret = typeof row.secret === 'string' ? row.secret.trim() : '';
    if (!SECRET_RE.test(secret)) continue;
    let feedUrl: string | null = null;
    if (typeof row.feedUrl === 'string' && row.feedUrl.trim()) {
      feedUrl = normalizeTerminalFeedUrl(row.feedUrl);
      if (!feedUrl) continue;
    }
    let keyEnv: string | null = null;
    if (typeof row.keyEnv === 'string' && row.keyEnv.trim()) {
      keyEnv = row.keyEnv.trim().toUpperCase();
      if (!isSafeKeyEnvName(keyEnv)) continue;
    }
    seen.add(id);
    out.push({ id, name, feedUrl, keyEnv, secret, enabled: row.enabled !== false });
    if (out.length >= MAX_TERMINALS) break;
  }
  return out;
}

/** Find a stored terminal by id (case-insensitive). */
export function findTerminal(list: TerminalConfig[], rawId: unknown): TerminalConfig | null {
  const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
  if (!id) return null;
  return list.find((t) => t.id === id) ?? null;
}
