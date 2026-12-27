// Database backups to the site's private R2 bucket (Freebuff Sites binding FILES).
//
// A backup is one JSON file with every table and the non-session meta rows (settings,
// channels, terminals, custom AI models). Login rate-limit keys and the sync lock are left
// out. Backups stay private: the bucket is only reachable through the owner-protected API.
// The newest 14 snapshots are kept; a daily backup runs from the background sync (cron).

import type { BackupInfo, BackupStatus } from '../../lib/types';
import { TERMINALS_KEY } from '../../config/terminals';
import { getJsonMeta, getMeta, setMeta } from '../db';
import type { Env, R2ObjectInfo } from '../env';
import { bumpAnalytics } from './analytics';
import { CHANNELS_KEY } from './channels';
import { ActionError } from './common';

export const BACKUP_KEEP = 14;
export const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BACKUP_PREFIX = 'backups/';
const BACKUP_LAST_META = 'backup:last';
const BACKUP_ERROR_META = 'backup:last_error';
const BACKUP_COUNT_META = 'backup:count';
const PAGE_SIZE = 500;

/** Fixed table list, in restore-friendly order. Never built from user input. */
const BACKUP_TABLES = ['posts', 'post_revisions', 'post_changes', 'signals', 'positions', 'shadow_trades', 'events', 'live_log', 'analytics_daily', 'members', 'member_positions', 'member_signals', 'shared_calls', 'price_alerts', 'leaderboard', 'agent_automations', 'agent_runs', 'bots', 'bot_runs'] as const;

interface BackupMeta {
  at: number;
  key: string;
  bytes: number;
  source: string;
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}

function uploadedIso(v: string | Date | undefined, fallbackKey: string): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  // Key shape: backups/2026-12-24T19-45-00-000Z-manual.json
  const m = fallbackKey.match(/^backups\/(.+)-(manual|auto)\.json$/);
  if (m) {
    const t = Date.parse(m[1].replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return new Date(0).toISOString();
}

async function readTable(env: Env, table: (typeof BACKUP_TABLES)[number]): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < 200_000; offset += PAGE_SIZE) {
    const res = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid LIMIT ? OFFSET ?`).bind(PAGE_SIZE, offset).all<Record<string, unknown>>();
    const batch = res.results ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return rows;
}

/** Build the full backup snapshot. Login rate-limit rows and the sync lock are excluded. */
export async function buildBackupSnapshot(env: Env, nowMs = Date.now()): Promise<Record<string, unknown>> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const table of BACKUP_TABLES) tables[table] = await readTable(env, table);
  const metaRows = (
    await env.DB.prepare(`SELECT key, value FROM meta ORDER BY key`).all<{ key: string; value: string }>()
  ).results.filter((r) => !r.key.startsWith('login_fail:') && r.key !== 'sync_lock' && r.key !== BACKUP_ERROR_META);
  return {
    app: 'signaldeck',
    backup_version: 1,
    created_at: new Date(nowMs).toISOString(),
    tables,
    meta: metaRows,
  };
}

function requireBucket(env: Env) {
  if (!env.FILES) {
    throw new ActionError('Backup storage (R2) is not connected. Add R2 storage with the name FILES in Freebuff Sites, then deploy again.', 503);
  }
  return env.FILES;
}

/** List stored backups, newest first. Reads every page so old leftovers cannot hide the newest file. */
export async function listBackups(env: Env): Promise<BackupInfo[]> {
  const bucket = env.FILES;
  if (!bucket) return [];
  const objects: R2ObjectInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const list = await bucket.list({ prefix: BACKUP_PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
    objects.push(...(list.objects ?? []));
    if (!list.truncated || !list.cursor) break;
    cursor = list.cursor;
  }
  return objects
    .filter((o) => o.key.endsWith('.json'))
    .map((o) => ({
      key: o.key,
      bytes: Number(o.size) || 0,
      at: uploadedIso(o.uploaded, o.key),
      source: /-auto\.json$/.test(o.key) ? 'auto' : 'manual',
    }))
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
}

/** Create one backup in R2, prune old snapshots and remember the latest. */
export async function createBackup(env: Env, source: 'manual' | 'auto' = 'manual'): Promise<BackupInfo> {
  const bucket = requireBucket(env);
  const at = Date.now();
  const snapshot = await buildBackupSnapshot(env, at);
  const json = JSON.stringify(snapshot);
  const bytes = new TextEncoder().encode(json).length;
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  const key = `${BACKUP_PREFIX}${stamp}-${source}.json`;
  await bucket.put(key, json, { httpMetadata: { contentType: 'application/json' } });

  const all = await listBackups(env);
  const remove = all.slice(BACKUP_KEEP);
  if (remove.length > 0) {
    try {
      await bucket.delete(remove.map((b) => b.key));
    } catch {
      // The new backup is saved; pruning old snapshots can retry next time.
    }
  }
  const count = Math.min(BACKUP_KEEP, all.length);
  const info: BackupInfo = { key, bytes, at: new Date(at).toISOString(), source };
  await setMeta(env, BACKUP_LAST_META, JSON.stringify({ at, key, bytes, source } satisfies BackupMeta));
  await setMeta(env, BACKUP_COUNT_META, String(count));
  await setMeta(env, BACKUP_ERROR_META, '');
  await bumpAnalytics(env, { backups_created: 1 }, at);
  return info;
}

/** Newest backup as a JSON string. Throws 404 when there is none yet. */
export async function getLatestBackup(env: Env): Promise<{ key: string; body: string; bytes: number }> {
  const bucket = env.FILES;
  if (!bucket) throw new ActionError('Backup storage (R2) is not connected. Add R2 storage with the name FILES in Freebuff Sites, then deploy again.', 503);
  const all = await listBackups(env);
  const latest = all[0];
  if (!latest) throw new ActionError('No backup yet. Press Back up now in System.', 404);
  const obj = await bucket.get(latest.key);
  if (!obj) throw new ActionError('The latest backup could not be read from storage', 404);
  const body = await obj.text();
  return { key: latest.key, body, bytes: latest.bytes };
}

/** True when at least one Telegram channel or memecoin terminal is switched on. */
async function hasEnabledSource(env: Env): Promise<boolean> {
  const channels = await getJsonMeta<Array<{ enabled?: boolean }>>(env, CHANNELS_KEY);
  if (Array.isArray(channels) && channels.some((c) => c && c.enabled !== false)) return true;
  const terminals = await getJsonMeta<Array<{ enabled?: boolean }>>(env, TERMINALS_KEY);
  return Array.isArray(terminals) && terminals.some((t) => t && t.enabled !== false);
}

/** Create a backup when the newest one is at least 24 hours old and a source is on. Returns whether it ran. */
export async function maybeRunDailyBackup(env: Env): Promise<{ ran: boolean; backup?: BackupInfo }> {
  if (!env.FILES) return { ran: false };
  // Do not spend the daily automatic backup on an empty desk before any channel or terminal is added.
  if (!(await hasEnabledSource(env))) return { ran: false };
  const last = await getJsonMeta<BackupMeta>(env, BACKUP_LAST_META);
  if (last && Number.isFinite(last.at) && Date.now() - last.at < BACKUP_INTERVAL_MS) return { ran: false };
  try {
    const backup = await createBackup(env, 'auto');
    return { ran: true, backup };
  } catch (e) {
    await setMeta(env, BACKUP_ERROR_META, errMsg(e));
    throw e;
  }
}

/** Backup status for the dashboard (no R2 calls on every state read). */
export async function buildBackupStatus(env: Env): Promise<BackupStatus> {
  const available = !!env.FILES;
  const last = await getJsonMeta<BackupMeta>(env, BACKUP_LAST_META);
  // Saved as plain text, not JSON.
  const lastError = await getMeta(env, BACKUP_ERROR_META);
  const countRaw = Number((await getJsonMeta<string | number>(env, BACKUP_COUNT_META)) ?? 0);
  return {
    available,
    last_at: last?.at ? new Date(last.at).toISOString() : null,
    last_key: last?.key ?? null,
    last_bytes: last ? Number(last.bytes) || 0 : null,
    last_source: last?.source ?? null,
    last_error: lastError || null,
    count: Number.isFinite(countRaw) ? countRaw : 0,
    keep: BACKUP_KEEP,
    note: available
      ? `Private R2 bucket. Automatic daily backup from the background sync; the newest ${BACKUP_KEEP} snapshots are kept.`
      : 'Backup storage is not connected. Add R2 storage with the name FILES in Freebuff Sites, then deploy again.',
  };
}
