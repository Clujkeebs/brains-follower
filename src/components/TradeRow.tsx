import type { AppState, PositionRow, TradeEvent } from '../lib/types';
import { fmtPrice, fmtR, fmtSignedUsd, fmtUsd, shortTime } from '../lib/format';
import { shortModel, sourceName } from './shared';
import { Facts, signTone } from './ui';

const REASON: Record<string, string> = {
  take_profit: 'All targets hit',
  stop_loss: 'Stopped out',
  stop_after_partial: 'Target hit, then stopped',
  expired: 'Order expired',
  cancelled_manual: 'You cancelled it',
  cancelled_ai: 'Cancelled by the AI',
  live_rejected: 'The exchange rejected it',
  manual: 'You closed it',
  management_notice: 'Closed on a channel update',
};

export function closeReason(t: PositionRow, venue = 'The exchange'): string {
  const key = t.close_reason ?? t.status;
  if (key === 'live_rejected') return `${venue} rejected it`;
  return REASON[key] ?? key.replace(/_/g, ' ');
}

/** The price of the last sale: from the event log, then the last hit target, then the last known price. */
export function exitPrice(t: PositionRow, events: TradeEvent[]): number | null {
  const sale = [...events].reverse().find((e) => ['sl_hit', 'tp_hit', 'manual_close'].includes(e.type) && e.price !== null);
  return sale?.price ?? t.take_profits.filter((x) => x.hitPrice !== null).pop()?.hitPrice ?? t.current_price;
}

/** One finished trade. Opens to show the full record. */
export function TradeRow({ t, state }: { t: PositionRow; state: AppState }) {
  const closed = t.status === 'closed';
  const events = state.events[t.id] ?? [];
  return (
    <details className="trade-row">
      <summary>
        <span className="trade-what">
          <b>{t.pair}</b>
          <span className="meta">
            {closeReason(t, state.exchange.name)} · {shortTime(t.closed_at ?? t.updated_at)}
          </span>
        </span>
        <span className="trade-result num">
          <b className={closed ? signTone(t.realized_pnl) : ''}>{closed ? fmtSignedUsd(t.realized_pnl) : 'No trade'}</b>
          {closed && t.risk_amount > 0 && <span className="meta">{fmtR(t.realized_pnl / t.risk_amount)}</span>}
        </span>
      </summary>
      <div className="trade-body">
        <Facts
          rows={[
            ['Entry', fmtPrice(t.entry_price ?? t.planned_entry)],
            ['Exit', closed ? fmtPrice(exitPrice(t, events)) : 'None'],
            ['Risked', fmtUsd(t.risk_amount)],
            ['Fees', fmtUsd(t.fees)],
            ['Source', sourceName(t.channel, state.terminals)],
            ['Opened by', t.ai_provider === 'heuristic' ? 'Rule fallback (AI offline)' : t.ai_provider || t.ai_model ? (t.ai_model ? `AI call (${shortModel(t.ai_model)})` : 'AI call') : 'You or a bot'],
            (t.trailing_stop_pct ?? 0) > 0 && ['Trailing stop', `Trail ${t.trailing_stop_pct}%`],
          ]}
        />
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
      </div>
    </details>
  );
}
