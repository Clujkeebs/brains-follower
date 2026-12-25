import type { PositionRow, TerminalStatus, TradeEvent } from '../lib/types';
import { fmtPrice, fmtR, fmtSignedUsd, fmtUsd, shortTime } from '../lib/format';
import { providerLabel, sourceIsTerminal, sourceLabel } from './shared';

/** One line of the trade log: closed, cancelled and rejected positions with their source channel and AI model. */
export function TradeRow({ t, events, terminals = [] }: { t: PositionRow; events: TradeEvent[]; terminals?: TerminalStatus[] }) {
  const r = t.risk_amount > 0 ? t.realized_pnl / t.risk_amount : null;
  const exitPrice = t.take_profits.filter((x) => x.hitPrice !== null).map((x) => x.hitPrice as number).pop() ?? t.current_price;
  const closedOnly = t.status === 'closed';
  const label =
    t.close_reason === 'take_profit'
      ? 'All targets hit'
      : t.close_reason === 'stop_loss'
        ? 'Stop loss'
        : t.close_reason === 'stop_after_partial'
          ? 'Partial TP, then stop'
          : t.close_reason === 'expired'
            ? 'Order expired'
            : t.close_reason === 'cancelled_manual'
              ? 'Cancelled'
              : t.close_reason === 'cancelled_ai'
                ? 'Cancelled by AI fill rescue'
                : t.close_reason === 'live_rejected'
                ? 'Live order rejected'
                : t.close_reason === 'manual'
                  ? 'Manual close'
                  : (t.close_reason ?? t.status).replace(/_/g, ' ');
  const hits = events.filter((e) => e.type === 'tp_hit' || e.type === 'sl_hit').length;
  const channel = t.channel || 'unknown';
  const fromTerminal = sourceIsTerminal(t.channel, terminals);
  const source = sourceLabel(channel, terminals);
  const sourceText = fromTerminal ? `terminal · ${source}` : `@${source}`;
  const ai = t.ai_model ? `${providerLabel(t.ai_provider)} · ${t.ai_model}` : 'no AI model';
  return (
    <div className={`trade-row ${closedOnly ? '' : 'inactive'}`}>
      <span className="trade-pos">
        <b>{t.pair}</b> <span className={`dir-text ${t.direction}`}>{t.direction.toUpperCase()}</span> <span className="trade-id">#{t.id}</span>
        <small>
          {label}
          {hits > 0 ? ` · ${hits} level${hits === 1 ? '' : 's'}` : ''}
          {t.closed_at ? ` · ${shortTime(t.closed_at)}` : ''}
        </small>
        <small className="trade-src" title={`Signal from ${fromTerminal ? `memecoin terminal ${source}` : `@${channel}`} · AI call: ${ai}`}>
          {sourceText} · AI: {t.ai_model ?? 'no AI model'}
        </small>
      </span>
      <span className="num">
        {fmtPrice(t.entry_price)} → {exitPrice !== null ? fmtPrice(exitPrice) : '—'}
      </span>
      <span className="num">{fmtUsd(t.risk_amount)}</span>
      <span className={`num ${r !== null && r > 0 ? 'good' : r !== null && r < 0 ? 'bad' : ''}`}>{closedOnly ? fmtR(r) : '—'}</span>
      <span className={`right num ${t.realized_pnl > 0 ? 'good' : t.realized_pnl < 0 ? 'bad' : ''}`}>
        {closedOnly || t.realized_pnl !== 0 ? fmtSignedUsd(t.realized_pnl) : '—'}
        {closedOnly && <small>fees {fmtUsd(t.fees)}</small>}
      </span>
    </div>
  );
}
