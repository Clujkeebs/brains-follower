// Telegram channels to follow. Only public preview pages are read: https://t.me/s/<handle>.
// No login, no API key, no private groups, no messages sent.
//
// Channels are managed at runtime in the dashboard (Settings → Channels): add any public
// channel by handle, @name or t.me link, then switch it on or off. The list is stored in the
// database (meta key channels:list) and survives deploys.
//
// For a self-hosted copy you can still predefine channels in this file (one line each):
//   { handle: 'channelname', name: 'Display name', enabled: true }
// The CHANNEL / CHANNELS env var (comma separated) also adds channels on first run.

export interface ChannelConfig {
  handle: string;
  name: string;
  enabled: boolean;
}

/** Channels shipped as defaults. Empty: every user adds their own channels in the dashboard. */
export const CHANNELS: ChannelConfig[] = [];

/** Accept "@name", "t.me/name", "https://t.me/s/name" or "name" -> "name". */
export function sanitizeHandle(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?/i, '')
    .replace(/^@+/, '')
    .replace(/\/+$/, '')
    .replace(/[^A-Za-z0-9_]/g, '');
}

/** Telegram public username rule: 5-32 characters, starts with a letter, letters/digits/underscore. */
export function isValidHandle(handle: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(handle);
}

/** Display name for a channel: trimmed, max 60 chars, falls back to the handle. */
export function channelName(raw: unknown, handle: string): string {
  const s = typeof raw === 'string' ? raw.trim().slice(0, 60) : '';
  return s || handle;
}

/** Clean a stored or submitted channel list: valid handles only, no duplicates, at most 50 channels. */
export function normalizeChannelList(input: unknown): ChannelConfig[] {
  if (!Array.isArray(input)) return [];
  const out: ChannelConfig[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const handle = sanitizeHandle(typeof row.handle === 'string' ? row.handle : '');
    if (!isValidHandle(handle)) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ handle, name: channelName(row.name, handle), enabled: row.enabled !== false });
    if (out.length >= 50) break;
  }
  return out;
}

/** Add or update one channel in a list. Returns a new list; throws on an invalid handle. */
export function upsertChannel(list: ChannelConfig[], rawHandle: string, opts: { name?: unknown; enabled?: unknown } = {}): ChannelConfig[] {
  const handle = sanitizeHandle(rawHandle);
  if (!isValidHandle(handle)) throw new Error('Channel handle must be 5-32 letters, numbers or underscores, e.g. @mychannel');
  const next = list.map((c) => ({ ...c }));
  const existing = next.find((c) => c.handle.toLowerCase() === handle.toLowerCase());
  if (existing) {
    // A blank name keeps the current name; a new name replaces it.
    if (typeof opts.name === 'string' && opts.name.trim()) existing.name = channelName(opts.name, existing.handle);
    if (typeof opts.enabled === 'boolean') existing.enabled = opts.enabled;
  } else {
    if (next.length >= 50) throw new Error('Channel limit reached (50)');
    next.push({ handle, name: channelName(opts.name, handle), enabled: opts.enabled !== false });
  }
  return next;
}

/** Remove a channel from the list. Stored posts and signals are kept. */
export function removeChannelFromList(list: ChannelConfig[], rawHandle: string): ChannelConfig[] {
  const handle = sanitizeHandle(rawHandle).toLowerCase();
  return list.filter((c) => c.handle.toLowerCase() !== handle);
}

/** Channels predefined in this file plus the CHANNEL env var (used to seed the stored list on first run). */
export function defaultChannels(envChannels: string | undefined): ChannelConfig[] {
  const list: ChannelConfig[] = CHANNELS.map((c) => ({ ...c, handle: sanitizeHandle(c.handle) })).filter((c) => isValidHandle(c.handle));
  for (const handle of (envChannels || '').split(',').map(sanitizeHandle)) {
    if (!isValidHandle(handle)) continue;
    if (!list.some((c) => c.handle.toLowerCase() === handle.toLowerCase())) list.push({ handle, name: handle, enabled: true });
  }
  return normalizeChannelList(list);
}

/** Channels that are switched on. */
export function activeChannels(list: ChannelConfig[]): ChannelConfig[] {
  return list.filter((c) => c.enabled);
}
