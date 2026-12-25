import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtR } from '../lib/format';
import { Empty, Section, signTone } from './ui';

export function Board({ state, busy, onAct }: { state: AppState; busy: boolean; onAct: Act }) {
  const { nick, rows } = state.board;
  const [name, setName] = useState('');
  const member = state.viewer.role === 'member';
  return (
    <Section title="Leaderboard">
      {rows.length === 0 ? (
        <Empty title="Nobody is ranked yet">People appear here after they join the board and finish a trade.</Empty>
      ) : (
        <div className="table-scroll">
          <table className="table board">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Won</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={r.nick}>
                  <td>
                    <span className="num meta">{i + 1}</span> <b>{r.nick}</b>
                    {r.you && ' (you)'}
                  </td>
                  <td className="num">
                    {r.wins} of {r.trades}
                  </td>
                  <td className={`num ${signTone(r.total_r)}`}>{fmtR(r.total_r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {member && nick && (
        <p className="note">
          You are listed as <b>{nick}</b>.{' '}
          <button className="text-btn" disabled={busy} onClick={() => void onAct('board', '/api/board', { action: 'leave' }, 'You left the leaderboard')}>
            Leave the board
          </button>
        </p>
      )}
      {member && !nick && (
        <form
          className="field"
          onSubmit={(e) => {
            e.preventDefault();
            void onAct('board', '/api/board', { action: 'join', nick: name }, 'You joined the leaderboard');
          }}
        >
          <label htmlFor="nick">Join with a public name</label>
          <span className="input-row">
            <input id="nick" className="input" value={name} maxLength={20} autoComplete="off" onChange={(e) => setName(e.target.value)} />
            <button className="btn" type="submit" disabled={busy || name.trim().length < 2}>
              Join
            </button>
          </span>
          <small>Other members see this name, your number of trades and your total. They cannot see the trades.</small>
        </form>
      )}
    </Section>
  );
}
