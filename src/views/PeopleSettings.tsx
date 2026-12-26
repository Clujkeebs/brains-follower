import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtTime } from '../lib/format';
import { Empty, Section, Switch } from '../components/ui';

/** Owner only: who can sign up, how many, and who has access. */
export function PeopleSettings({ state, busy, onAct }: { state: AppState; busy: boolean; onAct: Act }) {
  const people = state.people;
  const [copied, setCopied] = useState<boolean | null>(null);
  const [max, setMax] = useState(String(people?.max ?? ''));
  if (!people) return null;
  const active = people.members.filter((m) => m.active).length;
  const save = (open: boolean, limit: number, msg: string) => onAct('people', '/api/people', { action: 'limits', open, max: limit }, msg);
  return (
    <>
      <p className="lede">People sign up on the first screen and get their own practice account. They share your public Telegram channels. They cannot see your trades or settings, and they can never use your {state.exchange.name} account.</p>
      {!people.available && (
        <div className="notice warn">
          <p>Sign-up is not switched on for this site yet. Turn on Sign in with Freebuff in Sites, then deploy again.</p>
        </div>
      )}
      <Section title="Invite people">
        <p className="note">Send this address. The site guides them through sign-in and three short questions.</p>
        <span className="input-row">
          <input className="input" readOnly value={window.location.origin} aria-label="Address to share" onFocus={(e) => e.target.select()} />
          <button
            className="btn"
            type="button"
            onClick={() =>
              navigator.clipboard
                .writeText(window.location.origin)
                .then(() => setCopied(true))
                .catch(() => setCopied(false))
            }
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </span>
        {copied === false && <p className="meta">Copying is blocked here. Select the address and copy it yourself.</p>}
      </Section>
      <ul className="rows">
        <li>
          <Switch checked={people.open} disabled={busy} label="New people can sign up" onChange={(open) => void save(open, people.max, open ? 'Sign-up is open' : 'Sign-up is closed')} />
          <div>
            <b>New people can sign up</b>
            <span className="meta">When off, people who already joined can still sign in.</span>
          </div>
        </li>
        <li>
          <Switch
            checked={people.chat}
            disabled={busy}
            label="People can use the agent"
            onChange={(chat) => void onAct('people', '/api/people', { action: 'limits', open: people.open, max: people.max, chat }, chat ? 'The agent is on for everyone' : 'The agent is off for other people')}
          />
          <div>
            <b>People can use the agent</b>
            <span className="meta">Each person gets 20 questions and 6 automation runs a day. They use the same AI as your trades.</span>
          </div>
        </li>
      </ul>
      <form
        className="field"
        onSubmit={(e) => {
          e.preventDefault();
          void save(people.open, Number(max), 'Limit saved');
        }}
      >
        <label htmlFor="max-people">Most people at once</label>
        <span className="input-unit">
          <input id="max-people" className="input num" type="number" min={1} max={people.max_limit} value={max} onChange={(e) => setMax(e.target.value)} />
          <button className="btn" type="submit" disabled={busy || max === String(people.max)}>
            Save
          </button>
        </span>
        <small>Up to {people.max_limit}. Each person adds to your site's monthly database use.</small>
      </form>
      <Section title={`People (${active} of ${people.max})`}>
        {people.members.length === 0 ? (
          <Empty title="Nobody has joined yet">Copy the address above and send it to someone.</Empty>
        ) : (
          <ul className="rows">
            {people.members.map((m) => (
              <li key={m.id}>
                <div>
                  <b>{m.name}</b>
                  <span className="meta">
                    {m.active ? `${m.open_trades} open trade${m.open_trades === 1 ? '' : 's'}` : 'Paused'} · joined {fmtTime(m.joined_at)}
                  </span>
                </div>
                <button
                  className="text-btn"
                  disabled={busy}
                  aria-label={`${m.active ? 'Pause' : 'Let back in'} ${m.name}`}
                  onClick={() => {
                    if (m.active && !window.confirm(`Pause ${m.name}? They cannot open their desk, and their trades stop being checked until you let them back in.`)) return;
                    void onAct('people', '/api/people', { action: 'access', id: m.id, active: !m.active }, m.active ? `${m.name} is paused` : `${m.name} can sign in again`);
                  }}
                >
                  {m.active ? 'Pause' : 'Let back in'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
