// Automations: scheduled tasks the desk agent runs by itself (briefing, trade check, signal triage).
// This file holds storage, checks and schedules only. Running an automation lives in agent-runner.ts.
// Every query is scoped by user_id (OWNER_ID for the owner's desk).

import { scheduleText } from '../../config/automations';
import type { AgentRun, AgentStep, Automation } from '../../lib/types';
import type { Env } from '../env';
import { safeJson } from '../db';
import { ActionError } from './common';

export const MAX_AUTOMATIONS = 10;
export const MIN_EVERY_MINUTES = 15;
export const MAX_EVERY_MINUTES = 7 * 24 * 60;
/** AI runs an automation may make per UTC day. Kept low: background checks share the free AI. */
export const AUTOMATION_RUNS_PER_DAY = { owner: 48, member: 6 } as const;
/** All members together, so automations cannot use up the shared free AI. */
export const AUTOMATION_MEMBER_RUNS_PER_DAY = 120;
/** Runs kept per desk. Older runs are pruned when a new one is saved. */
export const MAX_AUTOMATION_RUNS_KEPT = 60;

export { scheduleText };

export interface AutomationDraft {
  name: string;
  instruction: string;
  every_minutes: number;
  daily_at: string;
  weekdays_only: boolean;
  allow_changes: boolean;
  enabled: boolean;
}

/** An automation row with its owner, for the background runner only. Never sent to the browser. */
export type DueAutomation = Automation & { user_id: string };

const SCHEDULE_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function mapAutomation(r: Record<string, unknown>): Automation {
  const status = r.last_status === 'ok' || r.last_status === 'error' || r.last_status === 'skipped' ? r.last_status : null;
  return {
    id: Number(r.id),
    name: String(r.name),
    instruction: String(r.instruction),
    every_minutes: Number(r.every_minutes ?? 0),
    daily_at: String(r.daily_at ?? ''),
    weekdays_only: !!r.weekdays_only,
    allow_changes: !!r.allow_changes,
    enabled: !!r.enabled,
    next_run_at: String(r.next_run_at),
    last_run_at: (r.last_run_at as string | null) ?? null,
    last_status: status,
    last_summary: String(r.last_summary ?? ''),
    run_count: Number(r.run_count ?? 0),
    created_at: String(r.created_at),
  };
}

/** Next run time (ISO) for a schedule, after `fromMs`. */
export function nextAutomationRun(a: Pick<Automation, 'every_minutes' | 'daily_at' | 'weekdays_only'>, fromMs = Date.now()): string {
  if (a.every_minutes > 0) return new Date(fromMs + a.every_minutes * 60_000).toISOString();
  const [hh, mm] = (SCHEDULE_TIME.test(a.daily_at) ? a.daily_at : '08:00').split(':').map(Number);
  const next = new Date(fromMs);
  next.setUTCHours(hh, mm, 0, 0);
  if (next.getTime() <= fromMs) next.setUTCDate(next.getUTCDate() + 1);
  if (a.weekdays_only) {
    while (next.getUTCDay() === 0 || next.getUTCDay() === 6) next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.toISOString();
}

/** Check a full automation draft. Throws an ActionError a person can read. */
export function checkAutomationDraft(raw: Record<string, unknown>): AutomationDraft {
  const name = typeof raw.name === 'string' ? raw.name.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new ActionError('Give the automation a name');
  if (name.length > 60) throw new ActionError('Keep the name under 60 letters');
  const instruction = typeof raw.instruction === 'string' ? raw.instruction.trim() : '';
  if (!instruction) throw new ActionError('Tell the agent what to do');
  if (instruction.length > 600) throw new ActionError('Keep the instruction under 600 letters');
  const every = Number(raw.every_minutes ?? 0);
  const dailyAt = typeof raw.daily_at === 'string' ? raw.daily_at.trim() : '';
  const allowChanges = raw.allow_changes === true;
  const enabled = raw.enabled !== false;
  if (Number.isFinite(every) && every > 0) {
    if (!Number.isInteger(every) || every < MIN_EVERY_MINUTES || every > MAX_EVERY_MINUTES) {
      throw new ActionError(`Choose a repeat between every ${MIN_EVERY_MINUTES} minutes and every ${MAX_EVERY_MINUTES / 60} hours`);
    }
    return { name, instruction, every_minutes: every, daily_at: '', weekdays_only: false, allow_changes: allowChanges, enabled };
  }
  if (!SCHEDULE_TIME.test(dailyAt)) throw new ActionError('Choose a time of day in UTC, for example 08:00');
  return { name, instruction, every_minutes: 0, daily_at: dailyAt, weekdays_only: raw.weekdays_only === true, allow_changes: allowChanges, enabled };
}

export async function listAutomations(env: Env, userId: string): Promise<Automation[]> {
  const rows = (await env.DB.prepare(`SELECT * FROM agent_automations WHERE user_id = ? ORDER BY id`).bind(userId).all<Record<string, unknown>>()).results;
  return rows.map(mapAutomation);
}

export async function getAutomation(env: Env, userId: string, id: number): Promise<Automation | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = await env.DB.prepare(`SELECT * FROM agent_automations WHERE id = ? AND user_id = ?`).bind(id, userId).first<Record<string, unknown>>();
  return row ? mapAutomation(row) : null;
}

export async function createAutomation(env: Env, userId: string, raw: Record<string, unknown>, nowMs = Date.now()): Promise<Automation> {
  const d = checkAutomationDraft(raw);
  const count = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM agent_automations WHERE user_id = ?`).bind(userId).first<{ n: number }>())?.n ?? 0);
  if (count >= MAX_AUTOMATIONS) throw new ActionError(`You can keep ${MAX_AUTOMATIONS} automations. Delete one first.`);
  const now = new Date(nowMs).toISOString();
  const next = nextAutomationRun(d, nowMs);
  const res = await env.DB.prepare(
    `INSERT INTO agent_automations (user_id, name, instruction, every_minutes, daily_at, weekdays_only, allow_changes, enabled, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(userId, d.name, d.instruction, d.every_minutes, d.daily_at, d.weekdays_only ? 1 : 0, d.allow_changes ? 1 : 0, d.enabled ? 1 : 0, next, now, now)
    .run();
  const saved = await getAutomation(env, userId, Number(res.meta?.last_row_id ?? 0));
  if (!saved) throw new ActionError('The automation was not saved. Try again.');
  return saved;
}

export async function updateAutomation(env: Env, userId: string, id: number, raw: Record<string, unknown>, nowMs = Date.now()): Promise<Automation> {
  const current = await getAutomation(env, userId, id);
  if (!current) throw new ActionError('Automation not found', 404);
  // Switching schedule type: a new repeat clears the daily time, and a new daily time clears the repeat.
  const patch: Record<string, unknown> = { ...raw };
  const wantsRepeat = raw.every_minutes !== undefined && raw.every_minutes !== null && raw.every_minutes !== '' && Number(raw.every_minutes) > 0;
  if (wantsRepeat) {
    patch.daily_at = '';
    patch.weekdays_only = false;
  } else if (typeof raw.daily_at === 'string' && raw.daily_at.trim() !== '') {
    patch.every_minutes = 0;
  }
  const d = checkAutomationDraft({
    name: patch.name !== undefined ? patch.name : current.name,
    instruction: patch.instruction !== undefined ? patch.instruction : current.instruction,
    every_minutes: patch.every_minutes !== undefined ? patch.every_minutes : current.every_minutes,
    daily_at: patch.daily_at !== undefined ? patch.daily_at : current.daily_at,
    weekdays_only: patch.weekdays_only !== undefined ? patch.weekdays_only : current.weekdays_only,
    allow_changes: patch.allow_changes !== undefined ? patch.allow_changes : current.allow_changes,
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
  });
  const scheduleChanged = d.every_minutes !== current.every_minutes || d.daily_at !== current.daily_at || d.weekdays_only !== current.weekdays_only || (!current.enabled && d.enabled);
  const next = scheduleChanged ? nextAutomationRun(d, nowMs) : current.next_run_at;
  const now = new Date(nowMs).toISOString();
  await env.DB.prepare(
    `UPDATE agent_automations SET name = ?, instruction = ?, every_minutes = ?, daily_at = ?, weekdays_only = ?, allow_changes = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
  )
    .bind(d.name, d.instruction, d.every_minutes, d.daily_at, d.weekdays_only ? 1 : 0, d.allow_changes ? 1 : 0, d.enabled ? 1 : 0, next, now, id, userId)
    .run();
  const saved = await getAutomation(env, userId, id);
  if (!saved) throw new ActionError('Automation not found', 404);
  return saved;
}

export async function deleteAutomation(env: Env, userId: string, id: number): Promise<void> {
  if (!Number.isInteger(id) || id <= 0) throw new ActionError('Automation not found', 404);
  const res = await env.DB.prepare(`DELETE FROM agent_automations WHERE id = ? AND user_id = ?`).bind(id, userId).run();
  if (Number(res.meta?.changes ?? 0) === 0) throw new ActionError('Automation not found', 404);
}

export const mapAgentRun = (r: Record<string, unknown>): AgentRun => ({
  id: Number(r.id),
  automation_id: r.automation_id === null || r.automation_id === undefined ? null : Number(r.automation_id),
  title: String(r.title),
  status: r.status === 'error' || r.status === 'skipped' ? r.status : 'ok',
  summary: String(r.summary ?? ''),
  steps: safeJson<AgentStep[]>(r.steps as string, []),
  created_at: String(r.created_at),
});

export async function listAgentRuns(env: Env, userId: string, limit = 12): Promise<AgentRun[]> {
  const n = Math.max(1, Math.min(50, Math.trunc(limit) || 12));
  const rows = (await env.DB.prepare(`SELECT * FROM agent_runs WHERE user_id = ? ORDER BY id DESC LIMIT ?`).bind(userId, n).all<Record<string, unknown>>()).results;
  return rows.map(mapAgentRun);
}

export interface AgentRunInput {
  automation_id: number | null;
  title: string;
  status: AgentRun['status'];
  summary: string;
  steps: AgentStep[];
}

export async function saveAgentRun(env: Env, userId: string, run: AgentRunInput, at: string): Promise<AgentRun> {
  const steps = run.steps.slice(0, 8);
  const res = await env.DB.prepare(`INSERT INTO agent_runs (user_id, automation_id, title, status, summary, steps, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(userId, run.automation_id, run.title.slice(0, 60), run.status, run.summary.slice(0, 1200), JSON.stringify(steps), at)
    .run();
  // Keep only the newest runs of each desk.
  await env.DB.prepare(`DELETE FROM agent_runs WHERE user_id = ? AND id NOT IN (SELECT id FROM agent_runs WHERE user_id = ? ORDER BY id DESC LIMIT ?)`)
    .bind(userId, userId, MAX_AUTOMATION_RUNS_KEPT)
    .run();
  return { id: Number(res.meta?.last_row_id ?? 0), automation_id: run.automation_id, title: run.title.slice(0, 60), status: run.status, summary: run.summary.slice(0, 1200), steps, created_at: at };
}

/** Enabled automations whose next run time has come, oldest first. */
export async function dueAutomations(env: Env, nowIso: string, limit = 3): Promise<DueAutomation[]> {
  const rows = (
    await env.DB.prepare(`SELECT * FROM agent_automations WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id LIMIT ?`).bind(nowIso, Math.max(1, Math.min(8, limit))).all<Record<string, unknown>>()
  ).results;
  return rows.map((r) => ({ ...mapAutomation(r), user_id: String(r.user_id) }));
}

/** AI runs (finished or failed) an automation made since `sinceIso`. Skipped runs do not count. */
export async function countAutomationRuns(env: Env, userId: string, sinceIso: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE user_id = ? AND automation_id IS NOT NULL AND status IN ('ok', 'error') AND created_at >= ?`)
    .bind(userId, sinceIso)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Claim a due automation before any AI work starts: move next_run_at to its next time, but only
 * when the row is still enabled and still has the exact next_run_at we read. Two schedulers (or
 * cron and a manual run) can race; only one UPDATE matches, so only one of them runs it. If a
 * request times out after this, the automation is simply scheduled for its next time, never stuck.
 */
export async function claimDueAutomation(
  env: Env,
  auto: Pick<Automation, 'id' | 'every_minutes' | 'daily_at' | 'weekdays_only' | 'next_run_at'>,
  nowMs = Date.now(),
): Promise<boolean> {
  const nowIso = new Date(nowMs).toISOString();
  const next = nextAutomationRun(auto, nowMs);
  const res = await env.DB.prepare(
    `UPDATE agent_automations SET next_run_at = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ? AND next_run_at <= ?`,
  )
    .bind(next, nowIso, auto.id, auto.next_run_at, nowIso)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

/** Save the result of a run. next_run_at is set by createAutomation, updateAutomation and claimDueAutomation only. */
export async function finishAutomationRun(env: Env, id: number, o: { status: NonNullable<Automation['last_status']>; summary: string; at: string }): Promise<void> {
  await env.DB.prepare(`UPDATE agent_automations SET last_run_at = ?, last_status = ?, last_summary = ?, run_count = run_count + 1, updated_at = ? WHERE id = ?`)
    .bind(o.at, o.status, o.summary.slice(0, 500), o.at, id)
    .run();
}
