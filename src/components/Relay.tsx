import type { AppState } from '../lib/types';
import { fmtUsd, timeAgo } from '../lib/format';
import { Dot, type Tone } from './ui';
import { bgStatus, shortModel } from './shared';

interface Stop {
  name: string;
  tone: Tone;
  value: string;
  detail: string;
}

/** The path every signal takes, in order: channel, scheduler, AI, account. A broken step shows here first. */
export function Relay({ state, now }: { state: AppState; now: number }) {
  const { sync, ai, exchange } = state;
  const live = state.settings.mode === 'live';
  const on = state.channels.filter((c) => c.enabled);
  const terminalsOn = state.terminals.filter((t) => t.enabled).length;
  const sources = on.length + terminalsOn;
  const bg = bgStatus(sync.background, now);

  const stops: Stop[] = [
    {
      name: 'Source',
      tone: sources === 0 || sync.last_poll_ok === false ? 'down' : 'up',
      value: sources === 0 ? 'Nothing switched on' : on.length === 1 && terminalsOn === 0 ? `@${on[0].handle}` : `${sources} sources on`,
      detail: sync.last_poll_ok === false ? sync.last_poll_error || 'Last read failed' : `Read ${timeAgo(sync.last_poll_at, now)}`,
    },
    {
      name: 'Round-the-clock checks',
      tone: bg.state === 'ok' ? 'up' : bg.state === 'error' || bg.state === 'off' ? 'down' : 'warn',
      value: bg.main,
      detail: bg.sub,
    },
    {
      name: 'AI trader',
      tone: ai.ready ? 'up' : 'down',
      value: ai.ready ? 'Ready' : 'Not ready',
      detail: ai.ready ? (state.viewer.role === 'member' ? 'One decision per signal' : shortModel(ai.model)) : 'No trades open until a model answers',
    },
    live
      ? {
          name: exchange.name,
          tone: exchange.cash ? 'up' : 'down',
          value: exchange.cash ? `${fmtUsd(exchange.cash.total)} free` : 'Balance unavailable',
          detail: exchange.cashError || 'Real orders',
        }
      : { name: state.viewer.role === 'member' ? 'Practice account' : 'Paper account', tone: 'up', value: `${fmtUsd(state.account.freePaperCash)} free`, detail: 'Real Kraken prices, no real money' },
  ];

  return (
    <ol className="relay" aria-label="Signal path">
      {stops.map((s) => (
        <li key={s.name}>
          <Dot tone={s.tone} />
          <span className="relay-name">{s.name}</span>
          <b className="relay-value">{s.value}</b>
          <span className="relay-detail">{s.detail}</span>
        </li>
      ))}
    </ol>
  );
}
