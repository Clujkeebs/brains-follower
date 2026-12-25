import type { AppState, PositionRow, TerminalStatus, TradeEvent } from '../lib/types';
import { feeFor, pnlForQty, targetProgress } from '../lib/engine';
import { fmtPct, fmtPrice, fmtQty, fmtR, fmtSignedPct, fmtSignedUsd, fmtUsd, shortTime } from '../lib/format';
import { providerLabel, sourceIsTerminal, sourceLabel } from './shared';

export function PositionCard(props: {
  pos: PositionRow;
  events: TradeEvent[];
  settings: AppState['settings'];
  terminals?: TerminalStatus[];
  busy: boolean;
  editing: boolean;
  editSl: string;
  editTps: string;
  setEditSl: (v: string) => void;
  setEditTps: (v: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onClose: (percent: number) => void;
  onCancel: () => void;
}) {
  const { pos, events, settings, busy, editing } = props;
  const long = pos.direction === 'long';
  const filled = pos.status === 'open' && pos.entry_price !== null;
  const unreal = filled && pos.current_price !== null ? pnlForQty(pos.direction, pos.entry_price as number, pos.current_price, pos.qty) - feeFor(pos.current_price * pos.qty, settings.fee_pct) : 0;
  const totalPnl = filled ? pos.realized_pnl + unreal : 0;
  const progress = targetProgress(pos);
  const remainingPct = pos.initial_qty > 0 ? (pos.qty / pos.initial_qty) * 100 : 0;
  const riskPctNow = settings.starting_equity > 0 ? (pos.risk_amount / settings.starting_equity) * 100 : null;
  const rNow = pos.risk_amount > 0 && filled ? totalPnl / pos.risk_amount : null;
  const channel = pos.channel || 'brainssignals';
  const fromTerminal = sourceIsTerminal(pos.channel, props.terminals);
  const source = sourceLabel(channel, props.terminals);

  return (
    <article className={`pos ${pos.status} ${long ? 'long' : 'short'}`}>
      <div className="pos-top">
        <div className="pos-id">
          <span className="pos-pair">{pos.pair}</span>
          <span className={`pill dir ${pos.direction}`}>{pos.direction.toUpperCase()}</span>
          <span className={`pill status ${pos.status}`}>{pos.status === 'pending' ? 'PENDING ORDER' : 'OPEN'}</span>
          <span className="pill-mode">{pos.mode}</span>
          <span className={`pill chan ${fromTerminal ? 'terminal' : ''}`} title={fromTerminal ? `Memecoin terminal of the source signal: ${source}` : 'Telegram channel of the source signal'}>
            {fromTerminal ? `terminal · ${source}` : `@${channel}`}
          </span>
          <span className="pos-hash">#{pos.id}</span>
        </div>
        <div className={`pos-pnl num ${totalPnl > 0 ? 'good' : totalPnl < 0 ? 'bad' : ''}`}>
          {filled ? (
            <>
              <span className="pnl-main">{fmtSignedUsd(totalPnl)}</span>
              <span className="pnl-sub">
                {fmtSignedPct(pos.risk_amount > 0 ? (totalPnl / (pos.notional ?? pos.risk_amount * 10)) * 100 : 0, 2)} on notional · {rNow === null ? '' : fmtR(rNow)}
              </span>
            </>
          ) : (
            <>
              <span className="pnl-main muted">unfilled · AI fill rescue</span>
              <span className="pnl-sub">old limit {fmtPrice(pos.planned_entry)} · mark {fmtPrice(pos.current_price)}</span>
            </>
          )}
        </div>
      </div>

      <div className="pos-grid">
        <div>
          <span className="k">Entry</span>
          <span className="v num">{pos.entry_price !== null ? fmtPrice(pos.entry_price) : `old limit ${fmtPrice(pos.planned_entry)}`}</span>
        </div>
        <div>
          <span className="k">Mark</span>
          <span className="v num">{fmtPrice(pos.current_price)}</span>
        </div>
        <div>
          <span className="k">Stop loss</span>
          <span className="v num sl">{fmtPrice(pos.stop_loss)}</span>
        </div>
        <div>
          <span className="k">Size</span>
          <span className="v num">
            {fmtQty(pos.qty)} {pos.pair}
            <small> · {pos.notional ? fmtUsd(pos.notional) : 'not filled'}</small>
          </span>
        </div>
        <div>
          <span className="k">Risk at entry</span>
          <span className="v num">
            {fmtUsd(pos.risk_amount)}
            <small> · {riskPctNow === null ? '' : `${fmtPct(riskPctNow, 2)} of start`}</small>
          </span>
        </div>
        <div>
          <span className="k">Cash used</span>
          <span className="v num">
            {pos.margin !== null ? fmtUsd(pos.margin) : pos.notional !== null ? fmtUsd(pos.notional) : '—'}
            <small> · max 1x</small>
          </span>
        </div>
      </div>

      <div className="pos-targets">
        {pos.take_profits.map((tp, i) => (
          <span key={`${tp.price}-${i}`} className={`tp-chip ${tp.hitAt ? 'hit' : ''}`}>
            <b>TP{i + 1}</b> {fmtPrice(tp.price)} <em>{tp.allocation}%</em>
            {tp.hitAt ? ` ✓ ${shortTime(tp.hitAt)}` : ''}
          </span>
        ))}
        {pos.qty < pos.initial_qty && pos.initial_qty > 0 && (
          <span className="tp-chip partial">
            <b>{remainingPct.toFixed(0)}%</b> still open
          </span>
        )}
      </div>

      {filled && progress !== null && (
        <div className="progress" title="Progress from entry toward the next target">
          <div className="progress-track">
            <div className="progress-zero" />
            <div className={`progress-fill ${progress >= 0 ? 'up' : 'down'}`} style={{ width: `${Math.min(100, Math.abs(progress) * 100)}%`, left: progress >= 0 ? '50%' : `${50 - Math.min(100, Math.abs(progress) * 100)}%` }} />
          </div>
          <div className="progress-labels">
            <span>SL {fmtPrice(pos.stop_loss)}</span>
            <span>entry {fmtPrice(pos.entry_price)}</span>
            <span>next TP</span>
          </div>
        </div>
      )}

      <div className="pos-source">
        <span>
          {fromTerminal ? 'Terminal' : 'Channel'} <b>{fromTerminal ? source : `@${channel}`}</b>
        </span>
        <span title={pos.ai_model ?? undefined}>
          AI call <b title={pos.ai_model ? 'AI model of the execution call that opened this position' : 'Manually approved without an AI call'}>{pos.ai_model ? `${providerLabel(pos.ai_provider)} · ${pos.ai_model}` : 'manual / no AI model'}</b>
        </span>
      </div>

      {pos.note && <div className="pos-note">{pos.note}</div>}

      {events.length > 0 && (
        <ul className="events">
          {events.slice(-4).map((ev) => (
            <li key={ev.id}>
              <span className="ev-time num">{shortTime(ev.ts)}</span>
              <span className={`ev-type ${ev.type}`}>{ev.type.replace(/_/g, ' ')}</span>
              <span className="ev-msg">{ev.message}</span>
            </li>
          ))}
        </ul>
      )}

      {editing ? (
        <div className="edit-form">
          <label>
            Stop loss
            <input className="input num" value={props.editSl} onChange={(e) => props.setEditSl(e.target.value)} inputMode="decimal" />
          </label>
          <label>
            Take profits (comma separated, nearest first)
            <input className="input num" value={props.editTps} onChange={(e) => props.setEditTps(e.target.value)} inputMode="decimal" />
          </label>
          <div className="edit-actions">
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={props.onSaveEdit}>
              Save
            </button>
            <button className="btn btn-ghost btn-sm" onClick={props.onCancelEdit}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="pos-actions">
          {pos.status === 'open' && (
            <>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => props.onClose(50)}>
                Close 50%
              </button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => props.onClose(100)}>
                Close all
              </button>
            </>
          )}
          {pos.status === 'pending' && (
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={props.onCancel}>
              Cancel order
            </button>
          )}
          {pos.status === 'open' && (
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={props.onStartEdit}>
              Edit SL / TP
            </button>
          )}
          {pos.message_id && !fromTerminal && (
            <a className="link" href={`https://t.me/${channel}/${pos.message_id}`} target="_blank" rel="noreferrer noopener">
              source post ↗
            </a>
          )}
        </div>
      )}
    </article>
  );
}
