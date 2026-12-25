import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtPrice, fmtTime } from '../lib/format';
import { Dot, Section } from './ui';

/** "Tell me when BTC reaches 70,000." The server checks the price, also with the page closed. */
export function Alerts({ state, busy, onAct }: { state: AppState; busy: boolean; onAct: Act }) {
  const [coin, setCoin] = useState('');
  const [price, setPrice] = useState('');
  const add = async () => {
    const pair = coin.trim().toUpperCase();
    if (await onAct('alert', '/api/alerts', { action: 'add', pair, price: Number(price) }, `Alert set for ${pair}`)) {
      setCoin('');
      setPrice('');
    }
  };
  return (
    <Section title="Price alerts">
      {state.alerts.length > 0 && (
        <ul className="rows">
          {state.alerts.map((a) => (
            <li key={a.id}>
              <Dot tone={a.hit_at ? 'up' : 'quiet'} />
              <div>
                <b className="num">
                  {a.pair} {a.direction} {fmtPrice(a.price)}
                </b>
                <span className="meta">{a.hit_at ? `Reached ${fmtTime(a.hit_at)}` : 'Waiting'}</span>
              </div>
              <button className="text-btn" disabled={busy} aria-label={`Remove the ${a.pair} alert`} onClick={() => void onAct('alert', '/api/alerts', { action: 'remove', id: a.id }, 'Alert removed')}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="alert-form"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label className="field">
          <span>Coin</span>
          <input id="alert-coin" className="input" value={coin} maxLength={15} autoCapitalize="characters" autoComplete="off" placeholder="BTC" onChange={(e) => setCoin(e.target.value)} />
        </label>
        <label className="field">
          <span>Price in $</span>
          <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={price} placeholder="70000" onChange={(e) => setPrice(e.target.value)} />
        </label>
        <button className="btn" type="submit" disabled={busy || !coin.trim() || !(Number(price) > 0)}>
          Add alert
        </button>
      </form>
      <p className="meta">Checked day and night. You see it here when the price is reached.</p>
    </Section>
  );
}
