// Runtime channel store. Channels live in D1 meta (channels:list) and are managed from the
// dashboard: add any public Telegram channel (@name, handle or t.me link), switch it on or off,
// or remove it. Stored posts, signals and positions are never deleted when a channel is removed.

import type { Settings } from '../../lib/types';
import { defaultChannels, normalizeChannelList, removeChannelFromList, upsertChannel, type ChannelConfig } from '../../config/channels';
import { isTerminalChannel } from '../../config/terminals';
import { getJsonMeta, setMeta } from '../db';
import type { Env } from '../env';
import { ActionError } from './common';

export const CHANNELS_KEY = 'channels:list';

async function seedChannels(env: Env, settings?: Pick<Settings, 'channels'>): Promise<ChannelConfig[]> {
  // First run: seed from src/config/channels.ts + CHANNEL env, saved per-channel switches from
  // older versions, and any channel already present in stored posts/signals (keeps existing
  // databases working after the upgrade).
  const seed: ChannelConfig[] = defaultChannels(env.CHANNEL);
  const add = (raw: string, name: string, enabled: boolean) => {
    const handle = raw.trim().replace(/^@+/, '');
    const existing = seed.find((c) => c.handle.toLowerCase() === handle.toLowerCase());
    // A saved legacy on/off choice wins over the config/env default.
    if (existing) {
      existing.enabled = enabled;
      return;
    }
    if (!handle) return;
    seed.push({ handle, name: name || handle, enabled });
  };
  for (const [handle, on] of Object.entries(settings?.channels ?? {})) add(handle, handle, on !== false);
  try {
    const rows = (await env.DB.prepare(`SELECT DISTINCT channel FROM signals UNION SELECT DISTINCT channel FROM posts`).all<{ channel: string }>()).results ?? [];
    for (const r of rows) {
      // Terminal sources use the synthetic channel terminal:<id>; never seed them as Telegram channels.
      if (typeof r.channel === 'string' && r.channel && !isTerminalChannel(r.channel)) add(r.channel, r.channel, true);
    }
  } catch {
    // A fresh database may not have the tables yet: the stored list starts from config + env.
  }
  return normalizeChannelList(seed);
}

async function saveChannels(env: Env, list: ChannelConfig[]): Promise<ChannelConfig[]> {
  const clean = normalizeChannelList(list);
  await setMeta(env, CHANNELS_KEY, JSON.stringify(clean));
  return clean;
}

/** All configured channels. Seeds the stored list on first use. */
export async function loadChannels(env: Env, settings?: Pick<Settings, 'channels'>): Promise<ChannelConfig[]> {
  const stored = await getJsonMeta<unknown>(env, CHANNELS_KEY);
  if (Array.isArray(stored)) return normalizeChannelList(stored);
  const seed = await seedChannels(env, settings);
  return saveChannels(env, seed);
}

/** Add a channel by handle, @name or t.me link. An existing channel is updated (name/enabled). */
export async function addDeskChannel(env: Env, input: { handle?: unknown; name?: unknown; enabled?: unknown }): Promise<ChannelConfig[]> {
  const list = await loadChannels(env);
  let next: ChannelConfig[];
  try {
    next = upsertChannel(list, typeof input.handle === 'string' ? input.handle : '', { name: input.name, enabled: input.enabled });
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : 'Invalid channel');
  }
  return saveChannels(env, next);
}

/** Channels that are switched on (what the poller reads). */
export async function activeChannelList(env: Env): Promise<ChannelConfig[]> {
  return (await loadChannels(env)).filter((c) => c.enabled);
}

/** Remove a channel from the list. Stored posts, signals and positions stay. */
export async function removeDeskChannel(env: Env, rawHandle: unknown): Promise<ChannelConfig[]> {
  const list = await loadChannels(env);
  return saveChannels(env, removeChannelFromList(list, typeof rawHandle === 'string' ? rawHandle : ''));
}

/** Switch one channel on or off. */
export async function setDeskChannelEnabled(env: Env, rawHandle: unknown, enabled: unknown): Promise<ChannelConfig[]> {
  if (typeof enabled !== 'boolean') throw new ActionError('Channel on/off needs true or false');
  const handle = typeof rawHandle === 'string' ? rawHandle.trim().replace(/^@+/, '').toLowerCase() : '';
  const list = await loadChannels(env);
  const match = list.find((c) => c.handle.toLowerCase() === handle);
  if (!match) throw new ActionError(`Unknown channel: ${String(rawHandle ?? '')}`);
  return saveChannels(env, list.map((c) => (c.handle === match.handle ? { ...c, enabled } : c)));
}

/** Apply a {handle: boolean} on/off map (Settings save) to the stored list. Unknown handles are rejected. */
export async function applyChannelToggleMap(env: Env, map: Record<string, unknown>): Promise<ChannelConfig[]> {
  const list = await loadChannels(env);
  const next = list.map((c) => ({ ...c }));
  for (const [rawHandle, on] of Object.entries(map)) {
    const handle = rawHandle.trim().replace(/^@+/, '').toLowerCase();
    const match = next.find((c) => c.handle.toLowerCase() === handle);
    if (!match) throw new ActionError(`Unknown channel: ${rawHandle}. Add it first in Settings → Channels.`);
    if (typeof on !== 'boolean') throw new ActionError(`Channel ${match.handle} needs true or false`);
    match.enabled = on;
  }
  return saveChannels(env, next);
}
