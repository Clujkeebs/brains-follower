import type { AiModelStatus, AppState, TerminalStatus } from '../lib/types';
import { isTerminalChannel, terminalIdFromChannel } from '../config/terminals';
import { fmtTime, timeAgo } from '../lib/format';

/** Human label for an AI provider id. */
export const PROVIDER_LABEL: Record<string, string> = {
  gemini: 'Gemini',
  kilo: 'Kilo (free)',
  pollinations: 'Pollinations (free)',
  'openai-compatible': 'OpenAI-compatible',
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
  active: 'ACTIVE',
  ready: 'READY',
  cooldown: 'COOLDOWN',
  needs_key: 'NEEDS KEY',
  disabled: 'OFF',
};

export type BgState = 'ok' | 'slow' | 'error' | 'off' | 'wait';

/** Plain-language summary of the last background ping, shared by the header, footer and Settings. */
export function bgStatus(
  bg: AppState['sync']['background'],
  now: number,
): { state: BgState; dot: string; main: string; sub: string; text: string } {
  if (!bg.configured) {
    return { state: 'off', dot: 'bad', main: 'Background: off', sub: 'tab must stay open', text: 'off — no scheduler key, so this tab must stay open' };
  }
  if (!bg.last_ping_at) {
    return { state: 'wait', dot: 'warn', main: 'Background: waiting for first ping', sub: 'no ping yet', text: 'on — waiting for the first ping' };
  }
  const ago = timeAgo(bg.last_ping_at, now);
  const at = fmtTime(bg.last_ping_at);
  if (bg.last_ok === false) {
    return {
      state: 'error',
      dot: 'bad',
      main: `Background: ping failed ${ago}`,
      sub: bg.last_error || 'see footer',
      text: `last ping failed ${ago} (${at})${bg.last_error ? ` — ${bg.last_error}` : ''}`,
    };
  }
  if (now - Date.parse(bg.last_ping_at) > BG_STALE_MS) {
    return {
      state: 'slow',
      dot: 'warn',
      main: `Background: last ping ${ago}`,
      sub: 'late — scheduler has not pinged',
      text: `last ping ${ago} (${at}) — waiting for the next scheduler ping`,
    };
  }
  return { state: 'ok', dot: '', main: `Background: last ping ${ago}`, sub: 'works with this tab closed', text: `on · last ping ${ago} (${at})` };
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
