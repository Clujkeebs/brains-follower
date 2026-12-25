import type { PositionRow } from './types';

/** One CSV cell. Text that a spreadsheet would run as a formula is stored as plain text. */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v);
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function tradesCsv(trades: PositionRow[]): string {
  const head = ['id', 'mode', 'pair', 'direction', 'status', 'reason', 'opened_at', 'closed_at', 'entry_price', 'stop_loss', 'notional_usd', 'risk_usd', 'pnl_usd', 'fees_usd', 'source', 'ai_model'];
  const rows = trades.map((t) => [
    t.id, t.mode, t.pair, t.direction, t.status, t.close_reason, t.filled_at ?? t.created_at, t.closed_at, t.entry_price, t.initial_stop_loss, t.notional, t.risk_amount, t.realized_pnl, t.fees, t.channel, t.ai_model,
  ]);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}
