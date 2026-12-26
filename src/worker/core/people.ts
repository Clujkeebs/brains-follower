// Who may use the site: sign-up switch, member limit, joining, blocking and leaving.
//
// The owner is whoever knows the password (OWNER_TOKEN). Members sign in with Freebuff and are
// identified only by `sub`, the stable id Freebuff gives this site. No email is stored.

import type { PeopleStatus, Settings, SignupStatus } from '../../lib/types';
import { PRESETS } from '../../config/presets';
import { SETTING_LIMITS } from '../../config/settings';
import type { Env } from '../env';
import { cleanSettings, getJsonMeta, safeJson, setMeta } from '../db';
import { OWNER_ID } from './alerts';
import { ActionError } from './common';
import { hasUserExchange } from './keys';

export const SIGNUP_KEY = 'signup';
export const DEFAULT_MAX_MEMBERS = 100;
/** Every member adds database writes and price checks, so the limit has a hard top. */
export const MAX_MEMBERS_LIMIT = 200;
/** Changes one member may make per UTC day. Stops one account from using up the site's database limit. */
export const MEMBER_ACTIONS_PER_DAY = 200;

/** Starting settings of a new member: the Balanced preset and $1,000 of practice money. */
export const MEMBER_DEFAULTS: Partial<Settings> = {
  follow_new: true,
  position_size_pct: 35,
  risk_cap_pct: 2.5,
  min_ai_confidence_pct: 60,
  min_reward_risk: 1,
  max_open_positions: 3,
  max_trades_per_day: 5,
  starting_equity: 1000,
};

export interface Member {
  user_id: string;
  name: string;
  settings: Settings;
  joined_at: string;
  /** True when the member has saved their own Kraken API key (Settings → My keys). */
  hasKeys?: boolean;
}

export function authConfigured(env: Env): boolean {
  return !!(env.FREEBUFF_CLIENT_ID && env.APP_ORIGIN);
}

async function limits(env: Env): Promise<{ open: boolean; max: number; chat: boolean }> {
  const saved = await getJsonMeta<{ open?: boolean; max?: number; chat?: boolean }>(env, SIGNUP_KEY);
  const max = Number(saved?.max ?? DEFAULT_MAX_MEMBERS);
  return { open: saved?.open !== false, max: Number.isFinite(max) ? max : DEFAULT_MAX_MEMBERS, chat: saved?.chat !== false };
}

/** True when the desk agent (chat and automations) may be used. The owner can switch it off for members. */
export async function agentOn(env: Env, userId: string): Promise<boolean> {
  return userId === OWNER_ID || (await getJsonMeta<{ chat?: boolean }>(env, SIGNUP_KEY))?.chat !== false;
}

export async function signupStatus(env: Env): Promise<SignupStatus> {
  if (!authConfigured(env)) return 'off';
  const { open, max } = await limits(env);
  if (!open) return 'closed';
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members WHERE status = 'active'`).first<{ n: number }>();
  return Number(row?.n ?? 0) >= max ? 'full' : 'open';
}

/** The member behind a verified sign-in. Null = has not joined yet. */
export async function loadMember(env: Env, sub: string): Promise<Member | null> {
  const row = await env.DB.prepare(`SELECT * FROM members WHERE user_id = ?`).bind(sub).first<Record<string, unknown>>();
  if (!row) return null;
  if (row.status !== 'active') throw new ActionError('The owner of this site has paused your account.', 403);
  return mapMember(env, row, await hasUserExchange(env, sub));
}

/**
 * Build a member from their stored row. A member desk can be live ONLY when the member has their
 * own Kraken keys saved and confirmed the keys are trade-only. The owner's keys are never reachable.
 */
export function mapMember(env: Env, row: Record<string, unknown>, hasKeys = false): Member {
  const stored = safeJson<Partial<Settings>>(row.settings as string, {});
  const clean = cleanSettings(env, stored);
  const live = hasKeys && stored.live_confirmed_trade_only === true && !!stored.live_enabled_at && clean.mode === 'live';
  return {
    user_id: String(row.user_id),
    name: String(row.name),
    settings: {
      ...clean,
      mode: live ? 'live' : 'paper',
      custom_rules: '',
      channels: {},
      live_confirmed_trade_only: live,
      live_confirmed_at: live ? clean.live_confirmed_at : null,
      live_enabled_at: live ? clean.live_enabled_at : null,
    },
    joined_at: String(row.joined_at),
    hasKeys,
  };
}

/** Settings from the sign-up questions. Anything not answered keeps the default. */
function setupChoices(body: Record<string, unknown>): Partial<Settings> {
  const chosen: Partial<Settings> = { ...MEMBER_DEFAULTS };
  if (body.starting_equity !== undefined) {
    const { min, max } = SETTING_LIMITS.starting_equity;
    const cash = body.starting_equity;
    if (typeof cash !== 'number' || !(cash >= min && cash <= max)) throw new ActionError(`Practice money must be between $${min} and $${max.toLocaleString('en-US')}`);
    chosen.starting_equity = cash;
  }
  if (body.preset !== undefined) {
    const preset = PRESETS.find((p) => p.name === body.preset);
    if (!preset) throw new ActionError('Choose how much to risk');
    Object.assign(chosen, Object.fromEntries(Object.entries(preset.values).map(([k, v]) => [k, Number(v)])));
  }
  if (body.follow_new !== undefined) {
    if (typeof body.follow_new !== 'boolean') throw new ActionError('Choose who opens the trades');
    chosen.follow_new = body.follow_new;
  }
  return chosen;
}

/** Make a desk. Joining twice keeps the first desk and its settings. */
export async function joinDesk(env: Env, user: { sub: string; name?: string }, body: Record<string, unknown> = {}): Promise<void> {
  const settings = setupChoices(body);
  const { open, max } = await limits(env);
  if (!open) throw new ActionError('New sign-ups are closed right now.', 403);
  const name = (user.name ?? '').trim().slice(0, 60) || 'Member';
  // The limit is checked inside the insert, so two people joining at once cannot both take the last place.
  const res = await env.DB.prepare(
    `INSERT INTO members (user_id, name, status, settings, joined_at)
     SELECT ?, ?, 'active', ?, ? WHERE (SELECT COUNT(*) FROM members WHERE status = 'active') < ?
     ON CONFLICT(user_id) DO NOTHING`,
  )
    .bind(user.sub, name, JSON.stringify(settings), new Date().toISOString(), max)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0 && !(await loadMember(env, user.sub))) throw new ActionError('Every place is taken right now. Ask the owner to add more.', 403);
}

/** Count one change against the member's daily allowance. */
export async function countMemberAction(env: Env, member: Member): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const res = await env.DB.prepare(
    `UPDATE members SET actions_n = CASE WHEN actions_day = ? THEN actions_n + 1 ELSE 1 END, actions_day = ?
     WHERE user_id = ? AND NOT (actions_day = ? AND actions_n >= ?)`,
  )
    .bind(day, day, member.user_id, day, MEMBER_ACTIONS_PER_DAY)
    .run();
  if (Number(res.meta?.changes ?? 0) === 0) throw new ActionError('You have reached the limit of changes for today. Your trades are still being checked.', 429);
}

/** Remove a member's account and everything stored about them. */
export async function leaveDesk(env: Env, member: Member): Promise<void> {
  if (member.settings.mode === 'live') throw new ActionError('Switch your desk back to paper before you delete your account.');
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = ? AND mode = 'live' AND status IN ('open', 'pending')`).bind(member.user_id).first<{ n: number }>();
  if (Number(open?.n ?? 0) > 0) throw new ActionError('You still have live positions or live limit orders open. Close or cancel them before you delete your account.');
  await env.DB.batch(
    ['member_positions', 'member_signals', 'price_alerts', 'leaderboard', 'agent_chats', 'agent_automations', 'agent_runs', 'user_ai', 'user_exchange', 'bots', 'bot_runs', 'members'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(member.user_id)),
  );
}

// ---------------------------------------------------------------------------
// Owner controls
// ---------------------------------------------------------------------------

export async function buildPeople(env: Env): Promise<PeopleStatus> {
  const { open, max, chat } = await limits(env);
  const rows = (
    await env.DB.prepare(
      `SELECT m.user_id, m.name, m.status, m.joined_at,
              (SELECT COUNT(*) FROM member_positions p WHERE p.user_id = m.user_id AND p.status = 'open') AS open_trades
       FROM members m ORDER BY m.joined_at LIMIT 200`,
    ).all<Record<string, unknown>>()
  ).results;
  return {
    available: authConfigured(env),
    open,
    max,
    max_limit: MAX_MEMBERS_LIMIT,
    chat,
    members: rows.map((r) => ({ id: String(r.user_id), name: String(r.name), active: r.status === 'active', joined_at: String(r.joined_at), open_trades: Number(r.open_trades) })),
  };
}

export async function updatePeople(env: Env, body: Record<string, unknown>): Promise<void> {
  if (body.action === 'limits') {
    const max = Number(body.max);
    if (typeof body.open !== 'boolean') throw new ActionError('Sign-up needs to be on or off');
    if (!Number.isInteger(max) || max < 1 || max > MAX_MEMBERS_LIMIT) throw new ActionError(`The number of people must be between 1 and ${MAX_MEMBERS_LIMIT}`);
    await setMeta(env, SIGNUP_KEY, JSON.stringify({ open: body.open, max, chat: typeof body.chat === 'boolean' ? body.chat : (await limits(env)).chat }));
  } else if (body.action === 'access') {
    if (typeof body.active !== 'boolean') throw new ActionError('Access needs to be on or off');
    const res = await env.DB.prepare(`UPDATE members SET status = ? WHERE user_id = ?`).bind(body.active ? 'active' : 'blocked', String(body.id ?? '')).run();
    if (Number(res.meta?.changes ?? 0) === 0) throw new ActionError('That person was not found', 404);
  } else throw new ActionError('Send {"action":"limits"|"access", ...}');
}
