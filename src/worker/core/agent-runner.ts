// Runs automations: scheduled agent work such as a morning briefing, a trade check or signal triage.
// Called from the cron/background endpoints (runDueAutomations) and from "Run now" (runAutomationNow).
//
// Safety rules:
//  - A due automation is claimed (next_run_at moved forward) BEFORE any AI work starts, so two
//    schedulers or an overlapping ping can never run the same one twice, and a timeout or error
//    never leaves it stuck due.
//  - One due automation per background call keeps each cron ping short; the next ping, about a
//    minute later, takes the next due one.
//  - Every run is bounded by daily AI limits (owner and members) and by the agent on/off switch.
//  - A failing automation never breaks the background sync. Its error is saved on the run and shown
//    to the person.
//  - Changes only happen when allow_changes is on. In live mode those changes are real orders on
//    the desk's own Kraken account (the owner's for the owner desk, the member's own keys for a member).

import type { AgentRun, AppState, Automation } from '../../lib/types';
import type { Env } from '../env';
import { ensureSchema } from '../db';
import { OWNER_ID } from './alerts';
import type { AgentScope } from './agent-tools';
import { ActionError } from './common';
import { agentOn, loadMember, type Member } from './people';
import { buildState } from './state';
import { buildMemberState } from './members';
import { AGENT_MAX_STEPS, runAgentLoop } from './agent';
import {
  AUTOMATION_MEMBER_RUNS_PER_DAY,
  AUTOMATION_RUNS_PER_DAY,
  claimDueAutomation,
  countAutomationRuns,
  dueAutomations,
  finishAutomationRun,
  getAutomation,
  saveAgentRun,
} from './automations';

/** AI turns per automation run (tool steps plus the final answer). Short on purpose. */
export const AUTOMATION_MAX_STEPS = AGENT_MAX_STEPS;
/** Most automations one background call runs. One keeps every cron ping short. */
export const AUTOMATION_BATCH = 1;

const dayStart = (nowIso: string) => `${nowIso.slice(0, 10)}T00:00:00.000Z`;

function syntheticRun(auto: Automation, status: AgentRun['status'], summary: string, at: string): AgentRun {
  return { id: 0, automation_id: auto.id, title: auto.name, status, summary, steps: [], created_at: at };
}

/** Do the work of one claimed (or manual) automation run. The schedule was already moved if it was due. */
async function executeRun(env: Env, userId: string, auto: Automation, opts: { manual: boolean; at: number }): Promise<AgentRun> {
  const nowMs = opts.at;
  const nowIso = new Date(nowMs).toISOString();

  if (!(await agentOn(env, userId))) {
    if (opts.manual) throw new ActionError('The owner of this site has switched the agent off.', 403);
    const summary = 'Skipped: the agent is switched off for members.';
    await finishAutomationRun(env, auto.id, { status: 'skipped', summary, at: nowIso });
    return syntheticRun(auto, 'skipped', summary, nowIso);
  }

  // Build the desk for this automation: only this person's desk, exactly like the dashboard.
  let scope: AgentScope;
  let state: AppState;
  if (userId === OWNER_ID) {
    scope = { userId: OWNER_ID, role: 'owner' };
    state = await buildState(env);
  } else {
    let member: Member | null = null;
    try {
      member = await loadMember(env, userId);
    } catch {
      member = null;
    }
    if (!member) {
      const summary = 'Skipped: this desk is not active.';
      if (opts.manual) throw new ActionError('This desk is not active.', 403);
      await finishAutomationRun(env, auto.id, { status: 'skipped', summary, at: nowIso });
      return syntheticRun(auto, 'skipped', summary, nowIso);
    }
    scope = { userId: member.user_id, role: 'member', member };
    state = await buildMemberState(env, member);
  }

  // Daily limits protect the shared free AI. Manual runs count too.
  const since = dayStart(nowIso);
  const cap = scope.role === 'owner' ? AUTOMATION_RUNS_PER_DAY.owner : AUTOMATION_RUNS_PER_DAY.member;
  let blocked = '';
  if ((await countAutomationRuns(env, userId, since)) >= cap) blocked = `This desk has used all ${cap} automation runs for today.`;
  if (!blocked && scope.role === 'member') {
    const all = Number(
      (
        await env.DB.prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE user_id <> ? AND automation_id IS NOT NULL AND status IN ('ok', 'error') AND created_at >= ?`)
          .bind(OWNER_ID, since)
          .first<{ n: number }>()
      )?.n ?? 0,
    );
    if (all >= AUTOMATION_MEMBER_RUNS_PER_DAY) blocked = 'All member automation runs for today are used up.';
  }
  if (blocked) {
    if (opts.manual) throw new ActionError(`${blocked} Try again tomorrow.`, 429);
    const summaryText = `Skipped: ${blocked}`;
    const run = await saveAgentRun(env, userId, { automation_id: auto.id, title: auto.name, status: 'skipped', summary: summaryText, steps: [] }, nowIso);
    await finishAutomationRun(env, auto.id, { status: 'skipped', summary: summaryText, at: nowIso });
    return run;
  }

  // Automations that allow changes may trade and change things, in paper and in live mode.
  const allowChanges = auto.allow_changes;
  const result = await runAgentLoop(env, scope, state, auto.instruction, { allowChanges, automation: auto, maxSteps: AUTOMATION_MAX_STEPS });
  const summary = (result.ok ? result.reply : result.error || 'The AI is not answering right now.') || 'Done.';
  const status: AgentRun['status'] = result.ok ? 'ok' : 'error';
  const run = await saveAgentRun(env, userId, { automation_id: auto.id, title: auto.name, status, summary, steps: result.steps }, nowIso);
  await finishAutomationRun(env, auto.id, { status, summary, at: nowIso });
  return run;
}

/**
 * Run one automation now for its desk. `manual` = the person pressed "Run now" (throws on problems
 * they can fix, like a daily limit). If the automation was already due, the manual run claims it
 * the same way cron does, so it cannot also run from the next cron ping. A future schedule is kept.
 */
export async function runAutomationNow(env: Env, userId: string, id: number, opts: { manual?: boolean; at?: number } = {}): Promise<AgentRun> {
  await ensureSchema(env.DB);
  const nowMs = opts.at ?? Date.now();
  const auto = await getAutomation(env, userId, id);
  if (!auto) throw new ActionError('Automation not found', 404);
  // No-op unless the automation is enabled and already due.
  await claimDueAutomation(env, auto, nowMs);
  return executeRun(env, userId, auto, { manual: opts.manual === true, at: nowMs });
}

/** Run the next due automation (at most AUTOMATION_BATCH). Never throws for one bad automation. */
export async function runDueAutomations(env: Env, nowMs = Date.now(), limit = AUTOMATION_BATCH): Promise<{ ran: number; ok: number }> {
  await ensureSchema(env.DB);
  const nowIso = new Date(nowMs).toISOString();
  let due: Array<Automation & { user_id: string }>;
  try {
    due = await dueAutomations(env, nowIso, limit);
  } catch {
    // The database is not reachable; the next background call tries again.
    return { ran: 0, ok: 0 };
  }
  let ran = 0;
  let ok = 0;
  for (const auto of due) {
    // Claim first. If another scheduler already took it, this one does nothing.
    if (!(await claimDueAutomation(env, auto, nowMs))) continue;
    ran++;
    try {
      const run = await executeRun(env, auto.user_id, auto, { manual: false, at: nowMs });
      if (run.status === 'ok') ok++;
    } catch (e) {
      // Keep the background call healthy. The schedule already moved, so record what went wrong.
      try {
        const summary = `Failed: ${e instanceof ActionError ? e.message : 'the run could not start'}`.slice(0, 240);
        await saveAgentRun(env, auto.user_id, { automation_id: auto.id, title: auto.name, status: 'error', summary, steps: [] }, nowIso);
        await finishAutomationRun(env, auto.id, { status: 'error', summary, at: nowIso });
      } catch {
        // Even saving failed (for example the database went away); nothing more to do here.
      }
    }
  }
  return { ran, ok };
}
