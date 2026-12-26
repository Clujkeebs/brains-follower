// Outbound tool connections: Discord, Slack and generic HTTPS webhooks.
// Every send is fail-safe: a slow or broken endpoint never blocks a trade, a bot or an alert.

import type { ToolStatus } from '../../lib/types';
import {
  MAX_TOOLS,
  TOOLS_KEY,
  normalizeToolInput,
  reviveTool,
  toolEventText,
  type ToolConfig,
  type ToolEvent,
  type ToolInput,
} from '../../config/tools';
import { getJsonMeta, setMeta } from '../db';
import type { Env } from '../env';
import { ActionError } from './common';

interface ToolState {
  last_at?: string;
  last_ok?: boolean;
  last_error?: string | null;
  sent?: number;
}

const stateKey = (id: string) => `tool_state:${id}`;

/** Stored tools, invalid rows dropped. Never throws. */
export async function loadTools(env: Env): Promise<ToolConfig[]> {
  try {
    const raw = await getJsonMeta<unknown[]>(env, TOOLS_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.map(reviveTool).filter((t): t is ToolConfig => t !== null).slice(0, MAX_TOOLS);
  } catch {
    return [];
  }
}

async function saveTools(env: Env, tools: ToolConfig[]): Promise<void> {
  await setMeta(env, TOOLS_KEY, JSON.stringify(tools.slice(0, MAX_TOOLS)));
}

/** Tools with their last send status, for the dashboard. Owner only. */
export async function buildToolStatuses(env: Env): Promise<ToolStatus[]> {
  const tools = await loadTools(env);
  return Promise.all(
    tools.map(async (t) => {
      const st = await getJsonMeta<ToolState>(env, stateKey(t.id)).catch(() => null);
      const last_ok = typeof st?.last_ok === 'boolean' ? st.last_ok : null;
      return {
        ...t,
        last_at: typeof st?.last_at === 'string' ? st.last_at : null,
        last_ok,
        last_error: last_ok === false ? (st?.last_error as string | null) ?? null : null,
        sent: Number.isFinite(Number(st?.sent)) ? Math.max(0, Math.round(Number(st?.sent))) : 0,
      };
    }),
  );
}

/** Add a tool, or update one when input.id matches an existing tool. */
export async function addDeskTool(env: Env, input: ToolInput): Promise<{ message: string; tool: ToolConfig }> {
  const tools = await loadTools(env);
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  const index = id ? tools.findIndex((t) => t.id === id) : -1;
  const existing = index >= 0 ? tools[index] : undefined;
  let tool: ToolConfig;
  try {
    tool = normalizeToolInput(input, existing);
  } catch (e) {
    throw new ActionError(e instanceof Error ? e.message : String(e), 400);
  }
  if (existing) tools[index] = tool;
  else {
    if (tools.length >= MAX_TOOLS) throw new ActionError(`You can connect ${MAX_TOOLS} tools. Remove one first.`);
    if (tools.some((t) => t.id === tool.id)) tool = { ...tool, id: normalizeToolInput({ ...input, id: '' }, existing).id };
    tools.push(tool);
  }
  await saveTools(env, tools);
  return { message: existing ? `Tool "${tool.name}" saved.` : `Tool "${tool.name}" added.`, tool };
}

export async function removeDeskTool(env: Env, rawId: unknown): Promise<void> {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  const tools = await loadTools(env);
  if (!tools.some((t) => t.id === id)) throw new ActionError('Tool not found', 404);
  await saveTools(env, tools.filter((t) => t.id !== id));
  await env.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(stateKey(id)).run();
}

export async function setDeskToolEnabled(env: Env, rawId: unknown, enabled: unknown): Promise<void> {
  if (typeof enabled !== 'boolean') throw new ActionError('Send enabled: true or false');
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  const tools = await loadTools(env);
  const tool = tools.find((t) => t.id === id);
  if (!tool) throw new ActionError('Tool not found', 404);
  tool.enabled = enabled;
  await saveTools(env, tools);
}

async function recordToolResult(env: Env, id: string, ok: boolean, error?: string): Promise<void> {
  try {
    const prev = await getJsonMeta<ToolState>(env, stateKey(id));
    const next: ToolState = {
      last_at: new Date().toISOString(),
      last_ok: ok,
      last_error: ok ? null : (error || 'Send failed').slice(0, 200),
      sent: Math.max(0, Math.round(Number(prev?.sent) || 0)) + (ok ? 1 : 0),
    };
    await setMeta(env, stateKey(id), JSON.stringify(next));
  } catch {
    // A state write failure never changes the result of a send.
  }
}

/** Send one message to one tool. Never throws. */
async function sendTool(tool: ToolConfig, event: ToolEvent | 'test', data: Record<string, unknown>, text?: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const message = text?.trim() || toolEventText(event === 'test' ? 'trade_opened' : event, data);
    let body: string;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (tool.kind === 'discord') body = JSON.stringify({ content: message.slice(0, 1900) });
    else if (tool.kind === 'slack') body = JSON.stringify({ text: message.slice(0, 3000) });
    else {
      body = JSON.stringify({ event, at: new Date().toISOString(), desk: 'SignalDesk', text: message, data });
      headers['x-signaldeck-event'] = event;
      if (tool.secret) headers['x-signaldeck-secret'] = tool.secret;
    }
    const res = await fetch(tool.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 120);
      return { ok: false, error: `HTTP ${res.status}${detail ? `: ${detail}` : ''}` };
    }
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: /timeout|abort/i.test(msg) ? 'The tool did not answer in time' : msg.slice(0, 200) };
  }
}

/** Send a test message to one tool and save the result. */
export async function testDeskTool(env: Env, rawId: unknown): Promise<{ ok: boolean; message: string; error?: string }> {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  const tool = (await loadTools(env)).find((t) => t.id === id);
  if (!tool) throw new ActionError('Tool not found', 404);
  const r = await sendTool(tool, 'test', { test: true, tool: tool.name }, `SignalDesk test message: "${tool.name}" is connected.`);
  await recordToolResult(env, tool.id, r.ok, r.error);
  return r.ok ? { ok: true, message: `Test sent to "${tool.name}".` } : { ok: false, message: `Test failed: ${r.error}`, error: r.error };
}

/**
 * Send one desk event to every enabled tool that subscribed to it. Never throws.
 * Calls run in parallel; each tool has an 8 second limit.
 */
export async function notifyTools(env: Env, event: ToolEvent, data: Record<string, unknown>, text?: string): Promise<void> {
  try {
    const tools = (await loadTools(env)).filter((t) => t.enabled && t.events.includes(event));
    if (tools.length === 0) return;
    await Promise.all(
      tools.map(async (tool) => {
        const r = await sendTool(tool, event, data, text);
        await recordToolResult(env, tool.id, r.ok, r.error);
      }),
    );
  } catch {
    // Notifications are best effort.
  }
}
