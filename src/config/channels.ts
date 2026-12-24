// Telegram channels to follow. Only public preview pages are read: https://t.me/s/<handle>.
// No login, no API key, no private groups, no messages sent.
//
// Add a channel with ONE line: { handle: 'channelname', name: 'Display name', enabled: true }
// (handle = the part after t.me/ without @).
//
// Per-channel on/off: the `enabled` value below is the default. The dashboard
// (Settings → Channels) can turn each channel on or off without a deploy; that choice
// is stored in the database and overrides this default.
// The CHANNEL env var (or CHANNELS, comma separated) can add a channel that is not
// listed here; it is enabled by default.

export interface ChannelConfig {
  handle: string;
  name: string;
  enabled: boolean;
}

export const CHANNELS: ChannelConfig[] = [
  { handle: 'brainssignals', name: 'Brains', enabled: true },
];

/** Accept "@name", "t.me/name", "https://t.me/s/name" or "name" -> "name". */
export function sanitizeHandle(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?/i, '')
    .replace(/^@+/, '')
    .replace(/\/+$/, '')
    .replace(/[^A-Za-z0-9_]/g, '');
}

/**
 * Channel list with the stored per-channel on/off overrides applied.
 * `envChannels` is the optional CHANNEL / CHANNELS env value (backward compatible).
 */
export function effectiveChannels(envChannels: string | undefined, overrides: Record<string, boolean> | undefined): ChannelConfig[] {
  const list: ChannelConfig[] = CHANNELS.map((c) => ({ ...c, handle: sanitizeHandle(c.handle) })).filter((c) => c.handle.length > 0);
  for (const handle of (envChannels || '').split(',').map(sanitizeHandle)) {
    if (!handle) continue;
    if (!list.some((c) => c.handle.toLowerCase() === handle.toLowerCase())) {
      list.push({ handle, name: handle, enabled: true });
    }
  }
  const seen = new Set<string>();
  const unique: ChannelConfig[] = [];
  for (const c of list) {
    const key = c.handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const override = overrides ? overrides[c.handle] : undefined;
    unique.push({ ...c, enabled: typeof override === 'boolean' ? override : c.enabled });
  }
  return unique;
}

/** Only the channels that are switched on. This is what the poller reads. */
export function activeChannels(envChannels: string | undefined, overrides: Record<string, boolean> | undefined): ChannelConfig[] {
  return effectiveChannels(envChannels, overrides).filter((c) => c.enabled);
}
