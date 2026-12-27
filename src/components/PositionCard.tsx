import { useState } from 'react';
import type { AppState, PositionRow } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtPrice, fmtQty, fmtR, fmtSignedPct, fmtSignedUsd, fmtUsd, shortTime } from '../lib/format';
import { PriceLadder } from './PriceLadder';
import { Badge, Facts, signTone } from './ui';
import { openPnl, shortModel, sourceIsTerminal, sourceName } from './shared';

export function PositionCard({ pos, state, busy, onAct }: { pos: PositionRow; state: AppState; busy: boolean; onAct: Act }) {
  const [editing, setEditing] = useState(false);
  const [sl, setSl] = useState('');
  const [tps, setTps] = useState('');
  const events = state.events[pos.id] ?? [];
  const live = pos.mode === 'live';
  const venue = pos.price_source === 'bybit' ? 'Bybit' : state.exchange.kind === 'perp' && live ? state.exchange.name : 'Kraken';
  const perp = live && (pos.price_source === 'bybit' || state.exchange.kind === 'perp');
  const filled = pos.status === 'open' && pos.entry_price !== null;
  const lev = Math.max(1, Math.floor(Number(pos.leverage_used ?? pos.leverage ?? 1) || 1));
  const levLabel = lev > 1 ? `${lev}x` : !live || perp ? '1x' : 'Cash 1x';
  const short = pos.direction === 'short';
  const pnl = openPnl(pos, state.settings.fee_pct);
  const r = pos.risk_amount > 0 && filled ? pnl / pos.risk_amount : null;
  const openPct = pos.initial_qty > 0 ? (pos.qty / pos.initial_qty) * 100 : 100;
  const channel = pos.channel || 'unknown';
  const fromTerminal = sourceIsTerminal(pos.channel, state.terminals);

  const close = (percent: number) => {
    const what = percent >= 100 ? `Close all of ${pos.pair}` : `Close ${percent}% of ${pos.pair}`;
    const liveNote = ` This sends a real ${venue} ${short ? 'buy order (closes the short)' : 'sell order'}.`;
    if ((live || percent >= 100) && !window.confirm(`${what} at the current price?${live ? liveNote : ''}`)) return;
    void onAct(`close-${pos.id}`, `/api/positions/${pos.id}/close`, { percent }, percent >= 100 ? `${pos.pair} closed` : `Closed ${percent}% of ${pos.pair}`);
  };

  const save = async () => {
    const takeProfits = tps
      .split(/[,\s/]+/)
      .map(Number)
      .filter((x) => Number.isFinite(x) && x > 0);
    if (await onAct(`edit-${pos.id}`, `/api/positions/${pos.id}/edit`, { stopLoss: Number(sl), takeProfits }, `${pos.pair} updated`)) setEditing(false);
  };

  return (
    <article className={`card position ${live ? 'is-live' : ''}`}>
      <header className="card-head">
        <div>
          <h3>
            {pos.pair} <span className={short ? 'down' : 'up'}>{short ? 'Short' : 'Long'}</span>{' '}
            <Badge tone={lev > 1 ? 'info' : 'quiet'}>{levLabel}</Badge>
          </h3>
          <p className="meta">
            {sourceName(pos.channel, state.terminals)} · {shortTime(pos.filled_at ?? pos.created_at)}
            {live && ` · real ${venue} order`}
          </p>
        </div>
        {filled ? (
          <div className="pnl">
            <b className={`num ${signTone(pnl)}`}>{fmtSignedUsd(pnl)}</b>
            <span className="num">
              {fmtSignedPct(pos.notional ? (pnl / pos.notional) * 100 : 0, 2)}
              {r !== null && ` · ${fmtR(r)}`}
            </span>
          </div>
        ) : (
          <Badge tone="warn">Waiting to fill</Badge>
        )}
      </header>

      <PriceLadder pos={pos} />

      <Facts
        rows={[
          [filled ? 'Entry' : 'Limit price', fmtPrice(pos.entry_price ?? pos.planned_entry)],
          ['Now', fmtPrice(pos.current_price)],
          ['Size', pos.notional ? fmtUsd(pos.notional) : 'Not filled'],
          ['Margin', pos.margin ? fmtUsd(pos.margin) : '—'],
          ['Leverage', levLabel],
          ['Lost if stopped', fmtUsd(pos.risk_amount)],
        ]}
      />

      <ul className="targets" aria-label="Targets">
        {pos.take_profits.map((t, i) => (
          <li key={i} className={t.hitAt ? 'hit' : ''}>
            <span>Target {i + 1}</span>
            <b className="num">{fmtPrice(t.price)}</b>
            <span className="num">{t.hitAt ? `${short ? 'Bought back' : 'Sold'} ${t.allocation}%, ${shortTime(t.hitAt)}` : `${short ? 'Buy back' : 'Sell'} ${t.allocation}%`}</span>
          </li>
        ))}
      </ul>

      {editing ? (
        <form
          className="edit"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="field">
            <span>Stop loss</span>
            <input className="input num" value={sl} onChange={(e) => setSl(e.target.value)} inputMode="decimal" />
          </label>
          <label className="field">
            <span>Targets, nearest first</span>
            <input className="input num" value={tps} onChange={(e) => setTps(e.target.value)} placeholder="68000, 70000" />
          </label>
          <div className="actions">
            <button className="btn primary" type="submit" disabled={busy}>
              Save levels
            </button>
            <button className="btn" type="button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {pos.status === 'open' && (
            <>
              <button className="btn" disabled={busy} onClick={() => close(50)}>
                Close half
              </button>
              <button className="btn" disabled={busy} onClick={() => close(100)}>
                Close all
              </button>
              <button
                className="btn"
                disabled={busy}
                onClick={() => {
                  setSl(String(pos.stop_loss));
                  setTps(
                    pos.take_profits
                      .filter((t) => !t.hitAt)
                      .map((t) => t.price)
                      .join(', '),
                  );
                  setEditing(true);
                }}
              >
                Edit levels
              </button>
            </>
          )}
          {pos.status === 'pending' && (
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                if (live && !window.confirm(`Cancel this real ${venue} limit order for ${pos.pair}?`)) return;
                void onAct(`cancel-${pos.id}`, `/api/positions/${pos.id}/cancel`, {}, `${pos.pair} order cancelled`);
              }}
            >
              Cancel order
            </button>
          )}
        </div>
      )}

      <details className="more">
        <summary>Trade details</summary>
        <Facts
          rows={[
            ['Quantity', `${fmtQty(pos.qty)} ${pos.pair}${openPct < 99.9 ? ` (${openPct.toFixed(0)}% still open)` : ''}`],
            ['Fees so far', fmtUsd(pos.fees)],
            ['Opened by', pos.ai_model ? `AI (${shortModel(pos.ai_model)})` : 'You'],
            ['Position', `#${pos.id}`],
          ]}
        />
        {pos.note && <p className="note">{pos.note}</p>}
        {events.length > 0 && (
          <ul className="log">
            {events.map((ev) => (
              <li key={ev.id}>
                <time>{shortTime(ev.ts)}</time>
                <span>{ev.message ?? ev.type.replace(/_/g, ' ')}</span>
              </li>
            ))}
          </ul>
        )}
        {pos.message_id && !fromTerminal && (
          <a href={`https://t.me/${channel}/${pos.message_id}`} target="_blank" rel="noreferrer noopener">
            Open the original post in Telegram
          </a>
        )}
      </details>
    </article>
  );
}
