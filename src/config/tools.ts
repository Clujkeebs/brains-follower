// Outbound tool connections. The desk sends trade and alert events to other apps:
// Discord or Slack (incoming webhook URLs) and any HTTPS webhook endpoint.
//
// Connections live in D1 meta (tools:list) and belong to the owner desk only.
// Sending never throws and never blocks a trade or an alert.
//
// Inbound is the other direction: memecoin terminals and scripts send calls INTO the desk
// (Settings → Terminals, POST /api/terminal/webhook).

export type ToolKind = 'webhook' | 'discord' | 'slack';
export type ToolEvent = 'trade_opened' | 'trade_filled' | 'trade_closed' | 'price_alert' | 'bot_trade';

export interface ToolConfig {
  id: string;
  name: string;
  kind: ToolKind;
  url: string;
  /** Shared secret for kind "webhook" (sent as x-signaldeck-secret). Empty for Discord and Slack. */
  secret: string;
  events: ToolEvent[];
  enabled: boolean;
}

export const TOOLS_KEY = 'tools:list';
export const MAX_TOOLS = 10;

export const TOOL_KINDS: ReadonlyArray<{ id: ToolKind; label: string }> = [
  { id: 'discord', label: 'Discord' },
  { id: 'slack', label: 'Slack' },
  { id: 'webhook', label: 'Webhook (any app or script)' },
];

export const TOOL_EVENTS: ReadonlyArray<{ id: ToolEvent; label: string }> = [
  { id: 'trade_opened', label: 'Trade opened' },
  { id: 'trade_filled', label: 'Limit order filled' },
  { id: 'trade_closed', label: 'Trade closed' },
  { id: 'price_alert', label: 'Price alert' },
  { id: 'bot_trade', label: 'Bot trade' },
];

const EVENT_IDS = TOOL_EVENTS.map((e) => e.id);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** New random webhook secret (24 random bytes as hex). */
export function generateToolSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Check and normalize one endpoint URL for its kind. Throws Error with a plain message. */
export function cleanToolUrl(kind: ToolKind, raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new Error(kind === 'discord' ? 'Paste your Discord webhook URL' : kind === 'slack' ? 'Paste your Slack webhook URL' : 'Enter a webhook URL');
  if (text.length > 500) throw new Error('The URL is too long');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('That is not a valid URL');
  }
  if (url.username || url.password) throw new Error('Do not put a password or user name in the URL');
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('The URL must start with https://');
  }
  if (kind === 'discord') {
    const hostOk = url.hostname === 'discord.com' || url.hostname === 'discordapp.com' || url.hostname.endsWith('.discord.com');
    if (!hostOk || !url.pathname.startsWith('/api/webhooks/')) {
      throw new Error('A Discord webhook URL looks like https://discord.com/api/webhooks/...');
    }
  }
  if (kind === 'slack') {
    if (url.hostname !== 'hooks.slack.com' || !url.pathname.startsWith('/services/')) {
      throw new Error('A Slack webhook URL starts with https://hooks.slack.com/services/...');
    }
  }
  return url.toString();
}

export interface ToolInput {
  id?: unknown;
  name?: unknown;
  kind?: unknown;
  url?: unknown;
  secret?: unknown;
  events?: unknown;
  enabled?: unknown;
}

/** Validate one tool from user input (new or update). Throws Error with a plain message. */
export function normalizeToolInput(input: ToolInput, existing?: ToolConfig): ToolConfig {
  const kindRaw = typeof input.kind === 'string' ? input.kind : existing?.kind;
  const kind: ToolKind = kindRaw === 'discord' || kindRaw === 'slack' ? kindRaw : 'webhook';
  if (input.kind !== undefined && kindRaw !== 'webhook' && kindRaw !== 'discord' && kindRaw !== 'slack') {
    throw new Error('Choose Discord, Slack or Webhook');
  }
  const url = cleanToolUrl(kind, input.url !== undefined ? input.url : existing?.url);
  const rawName = typeof input.name === 'string' ? input.name.trim() : existing?.name ?? '';
  const fallback = kind === 'discord' ? 'Discord' : kind === 'slack' ? 'Slack' : 'Webhook';
  const name = (rawName || fallback).slice(0, 40);

  let events: ToolEvent[] = existing ? [...existing.events] : [...EVENT_IDS];
  if (input.events !== undefined) {
    const list = Array.isArray(input.events) ? input.events : [];
    const picked = EVENT_IDS.filter((e) => list.includes(e));
    if (picked.length === 0) throw new Error('Choose at least one event');
    events = picked;
  }

  let secret = '';
  if (kind === 'webhook') {
    const asked = typeof input.secret === 'string' ? input.secret.trim() : '';
    if (asked && !/^[A-Za-z0-9._~-]{16,128}$/.test(asked)) throw new Error('The secret must be 16 to 128 letters, digits, dots, dashes or underscores');
    if (asked) secret = asked;
    else if (existing?.kind === 'webhook' && existing.secret) secret = existing.secret;
    else secret = generateToolSecret();
  }

  const idRaw = typeof input.id === 'string' ? input.id.trim().toLowerCase() : existing?.id ?? '';
  const id = ID_RE.test(idRaw) ? idRaw : `tool-${generateToolSecret().slice(0, 8)}`;
  const enabled = input.enabled === undefined ? (existing ? existing.enabled : true) : !!input.enabled;
  return { id, name, kind, url, secret, events, enabled };
}

/** Re-validate a stored tool; null when the row is not usable. */
export function reviveTool(raw: unknown): ToolConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  try {
    return normalizeToolInput({
      id: r.id,
      name: r.name,
      kind: r.kind,
      url: r.url,
      secret: r.secret,
      events: r.events,
      enabled: r.enabled,
    });
  } catch {
    return null;
  }
}

/** One-line message text for one event. */
export function toolEventText(event: ToolEvent, data: Record<string, unknown>): string {
  if (typeof data.text === 'string' && data.text.trim()) return data.text.trim().slice(0, 1800);
  return `SignalDesk: ${event.replace(/_/g, ' ')}`;
}
