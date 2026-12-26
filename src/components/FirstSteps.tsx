import { useEffect, useState } from 'react';
import type { AppState } from '../lib/types';
import { Section } from './ui';

const KEY = 'signaldesk-first-steps';
type Step = 'signals' | 'agent' | 'alert' | 'trade';
interface Saved {
  done: Step[];
  hidden: boolean;
}

function read(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '') as Saved;
    return { done: Array.isArray(v.done) ? v.done : [], hidden: v.hidden === true };
  } catch {
    return { done: [], hidden: false };
  }
}
function write(v: Saved): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* Private windows can refuse storage. The list then starts again next time. */
  }
}

export function markSignalsSeen(): void {
  const v = read();
  if (!v.done.includes('signals')) write({ ...v, done: [...v.done, 'signals'] });
}
/** A new desk on this device starts with a fresh list. */
export function resetFirstSteps(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing was stored */
  }
}

/** Short list for a new member. Finished steps stay finished; the list goes away when all are done. */
export function FirstSteps({ state, go }: { state: AppState; go: (to: string) => void }) {
  const [saved, setSaved] = useState(read);
  const now: Step[] = [];
  if (state.asked_agent) now.push('agent');
  if (state.alerts.length > 0) now.push('alert');
  if (state.positions.length + state.trades.length > 0) now.push('trade');
  const done = new Set<Step>([...saved.done, ...now]);
  const missing = now.filter((s) => !saved.done.includes(s)).join();

  useEffect(() => {
    if (!missing) return;
    const next = { ...read(), done: [...new Set<Step>([...read().done, ...(missing.split(',') as Step[])])] };
    write(next);
    setSaved(next);
  }, [missing]);

  const steps: Array<{ id: Step; title: string; text: string; open?: () => void; label?: string }> = [
    { id: 'signals', title: 'See how signals are judged', text: 'Every post is listed with what the AI decided and why.', open: () => go('signals'), label: 'Open signals' },
    ...(state.agent ? [{ id: 'agent' as const, title: 'Put your agent to work', text: 'Ask about your trades, or set up a morning briefing.', open: () => go('agent'), label: 'Open agent' }] : []),
    {
      id: 'alert',
      title: 'Set a price alert',
      text: 'Pick a coin and a price to watch.',
      label: 'Set one',
      open: () => {
        const input = document.getElementById('alert-coin');
        input?.scrollIntoView({ block: 'center' });
        input?.focus({ preventScroll: true });
      },
    },
    {
      id: 'trade',
      title: 'Get your first trade',
      text: state.settings.follow_new
        ? 'Nothing to do. It opens by itself after the next clear signal. You can also open one yourself with the trade ticket on the Desk. Signals can take hours or days.'
        : 'When a new signal arrives, open it in Signals and approve it, or open a trade yourself with the ticket on the Desk. That can take hours or days.',
    },
  ];
  const count = steps.filter((s) => done.has(s.id)).length;
  if (saved.hidden || count === steps.length) return null;

  return (
    <Section
      title="First steps"
      aside={
        <button
          className="text-btn"
          onClick={() => {
            const next = { ...read(), hidden: true };
            write(next);
            setSaved(next);
          }}
        >
          Hide
        </button>
      }
    >
      <ul className="rows first-steps">
        {steps.map((s) => (
          <li key={s.id} className={done.has(s.id) ? 'done' : ''}>
            <span className="tick" aria-hidden="true">
              {done.has(s.id) ? '✓' : ''}
            </span>
            <div>
              <b>{s.title}</b>
              {done.has(s.id) ? <span className="sr-only"> (done)</span> : <span className="meta">{s.text}</span>}
            </div>
            {!done.has(s.id) && s.open && (
              <button className="btn" onClick={s.open}>
                {s.label}
              </button>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}
