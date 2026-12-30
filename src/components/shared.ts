import type { AiModelStatus, AppState, PositionRow, TerminalStatus } from '../lib/types';
import { isTerminalChannel, terminalIdFromChannel } from '../config/terminals';
import { feeFor, pnlForQty } from '../lib/engine';
import { timeAgo } from '../lib/format';

/** Human label for an AI provider id. */
export const PROVIDER_LABEL: Record<string, string> = {
  gemini: 'Gemini',
  kilo: 'Kilo (free)',
  pollinations: 'Pollinations (free)',
  'openai-compatible': 'OpenAI-compatible',
  heuristic: 'Rule fallback',
};

export function providerLabel(provider: string | null | undefined): string {
  if (!provider) return 'AI';
  return PROVIDER_LABEL[provider] ?? provider;
}

/** Short model label for tight spots: "nvidia/nemotron-3.5-lightning:free" -> "nemotron-3.5-lightning". */
export function shortModel(model: string | null | undefined): string {
  if (!model) return 'no AI model';
  return (model.split('/').pop() || model).replace(/:free$/, '');
}

export const MODEL_STATUS_LABEL: Record<AiModelStatus['status'], string> = {
  active: 'In use',
  ready: 'Ready',
  cooldown: 'Resting',
  needs_key: 'Needs a key',
  disabled: 'Off',
};

export type BgState = 'ok' | 'slow' | 'error' | 'off' | 'wait';

/** Plain-language summary of the last background ping, shared by the Desk, System and Settings views. */
export function bgStatus(bg: AppState['sync']['background'], now: number): { state: BgState; main: string; sub: string } {
  if (!bg.configured) return { state: 'off', main: 'Off', sub: 'Signals are checked only while this page is open' };
  if (!bg.last_ping_at) return { state: 'wait', main: 'Waiting for the first check', sub: 'The scheduler has not called yet' };
  const ago = timeAgo(bg.last_ping_at, now);
  if (bg.last_ok === false) return { state: 'error', main: `Failed ${ago}`, sub: bg.last_error || 'See System for details' };
  if (now - Date.parse(bg.last_ping_at) > BG_STALE_MS) return { state: 'slow', main: `Late, last check ${ago}`, sub: 'Waiting for the scheduler' };
  return { state: 'ok', main: 'On', sub: `Checked ${ago}` };
}

const BG_STALE_MS = 5 * 60_000;

/** Connected terminal for a source channel (terminal:<id>), or null for a Telegram handle. */
export function terminalForChannel(channel: string | null | undefined, terminals: TerminalStatus[] | undefined): TerminalStatus | null {
  if (!channel) return null;
  const list = terminals ?? [];
  return list.find((t) => t.channel === channel) ?? (isTerminalChannel(channel) ? list.find((t) => t.id === terminalIdFromChannel(channel)) ?? null : null);
}

/** True when a source channel came from a memecoin terminal, not Telegram. */
export function sourceIsTerminal(channel: string | null | undefined, terminals: TerminalStatus[] | undefined): boolean {
  return isTerminalChannel(channel) || terminalForChannel(channel, terminals) !== null;
}

/** Short source label: @handle for Telegram, the terminal name for a terminal channel. */
export function sourceLabel(channel: string | null | undefined, terminals: TerminalStatus[] | undefined): string {
  const c = channel || 'unknown';
  if (isTerminalChannel(c)) {
    const t = terminalForChannel(c, terminals);
    return t ? t.name : terminalIdFromChannel(c) || 'terminal';
  }
  return c;
}

/** Display name of a source: @handle for Telegram, the terminal name otherwise. */
export function sourceName(channel: string | null | undefined, terminals: TerminalStatus[] | undefined): string {
  const label = sourceLabel(channel, terminals);
  return sourceIsTerminal(channel, terminals) ? label : `@${label}`;
}

/** Result of an open trade so far: sales already made, the entry fee, and the rest sold at the last price. */
export function openPnl(pos: PositionRow, feePct: number): number {
  if (pos.status !== 'open' || pos.entry_price === null) return 0;
  if (pos.current_price === null) return pos.realized_pnl;
  return pos.realized_pnl + pnlForQty(pos.direction, pos.entry_price, pos.current_price, pos.qty) - feeFor(pos.current_price * pos.qty, feePct);
}

export function totalOpenPnl(state: AppState): number {
  return state.positions.reduce((sum, p) => sum + openPnl(p, state.settings.fee_pct), 0);
}
