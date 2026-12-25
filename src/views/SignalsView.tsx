import { Fragment, useState } from 'react';
import type { AppState, SignalRow } from '../lib/types';
import type { Act } from '../lib/api';
import { ChangesList } from '../components/ChangesList';
import { SignalCard } from '../components/SignalCard';
import { Empty } from '../components/ui';

type Filter = 'trades' | 'review' | 'all' | 'changes';

function dayLabel(iso: string | undefined, now: number): string {
  if (!iso) return 'Earlier';
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date(now)) - day(d)) / 86_400_000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

export function SignalsView({ state, now, busy, onAct, go }: { state: AppState; now: number; busy: boolean; onAct: Act; go: (to: string) => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const count = (f: (s: SignalRow) => boolean) => state.signals.filter(f).length;
  const tabs: Array<[Filter, string, number]> = [
    ['all', 'Everything', state.signals.length],
    ['trades', 'Trades only', count((s) => s.kind !== 'noise')],
    ['review', 'To review', count((s) => s.follow_status === 'needs_review')],
    ['changes', 'Edited or deleted', state.changes.length],
  ];
  const q = query.trim().toLowerCase();
  const shown = state.signals.filter((s) => {
    if (filter === 'trades' && s.kind === 'noise') return false;
    if (filter === 'review' && s.follow_status !== 'needs_review') return false;
    return !q || `${s.pair ?? ''} ${s.post?.text ?? ''} ${s.channel}`.toLowerCase().includes(q);
  });
  let lastDay = '';

  return (
    <div className="reading">
      <h1>Signals</h1>
      <div className="tabs" role="group" aria-label="Filter posts">
        {tabs.map(([key, label, n]) => (
          <button key={key} className="tab" aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {label} <span className="num">{n}</span>
          </button>
        ))}
      </div>
      {filter === 'changes' ? (
        <ChangesList state={state} now={now} />
      ) : (
        <>
          <input className="input search" type="search" placeholder="Search by coin or text" aria-label="Search posts" value={query} onChange={(e) => setQuery(e.target.value)} />
          {shown.length === 0 ? (
            <Empty title={q ? `Nothing matches "${query.trim()}"` : filter === 'review' ? 'Nothing to review' : 'No posts yet'}>
              {q ? 'Try a coin name such as BTC.' : filter === 'review' ? 'Unclear signals wait here for your decision.' : 'Posts from your channels appear here after the next check.'}
            </Empty>
          ) : (
            <div className="feed">
              {shown.map((s) => {
                const day = dayLabel(s.post?.posted_at, now);
                const fresh = day !== lastDay;
                lastDay = day;
                return (
                  <Fragment key={s.id}>
                    {fresh && <h2 className="day">{day}</h2>}
                    <SignalCard sig={s} state={state} busy={busy} onAct={onAct} onOpenTrades={() => go('trades')} />
                  </Fragment>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
