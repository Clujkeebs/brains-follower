import type { ShadowGroup, ShadowReason, ShadowSummary, ShadowTrade } from '../lib/types';
import { fmtPrice, fmtSignedUsd, fmtUsd, shortTime } from '../lib/format';
import { Empty, Facts, Section, type Tone } from './ui';

/** Plain words for each skip reason. */
const SHADOW_REASON: Record<ShadowReason, { label: string; tone: Tone }> = {
  ai_skip: { label: 'AI said skip', tone: 'down' },
  ai_unavailable: { label: 'No AI answer', tone: 'warn' },
  rule_max_open: { label: 'Max open trades', tone: 'info' },
  rule_max_day: { label: 'Daily trade limit', tone: 'info' },
  rule_min_rr: { label: 'Reward:risk rule', tone: 'info' },
  rule_min_confidence: { label: 'AI confidence rule', tone: 'info' },
  rule_daily_loss: { label: 'Daily loss limit', tone: 'info' },
  rule_channel_cooldown: { label: 'Channel cooldown', tone: 'info' },
  rule_coin_blocked: { label: 'Coin blocked', tone: 'info' },
  rule_coin_not_allowed: { label: 'Coin not on the allowlist', tone: 'info' },
  rule_trading_hours: { label: 'Outside trading hours', tone: 'info' },
  rule_signal_old: { label: 'Signal too old', tone: 'info' },
};

const SHADOW_CLOSE: Record<string, string> = {
  take_profit: 'All targets hit',
  stop_loss: 'Stop hit',
  stop_after_partial: 'Target hit, then stop',
  expired: 'Window ended',
};

const GROUPS: Array<{ key: keyof ShadowSummary['groups']; label: string; hint: string }> = [
  { key: 'ai', label: 'AI said skip', hint: 'The AI chose not to take the trade.' },
  { key: 'rules', label: 'Your desk rules', hint: 'A rule you set blocked the trade.' },
  { key: 'no_ai', label: 'No AI answer', hint: 'No model gave a usable answer.' },
];

function shadowReasonLabel(reason: ShadowReason): string {
  return SHADOW_REASON[reason]?.label ?? String(reason).replace(/_/g, ' ');
}

/**
 * Tone for a shadow amount. A negative result means the skipped trade would have lost money,
 * so the skip did well (green); a positive result means the skip missed a gain (amber).
 */
export function shadowTone(pnl: number): string {
  return pnl < 0 ? 'up' : pnl > 0 ? 'warn' : '';
}

/**
 * One sentence that says what the skips did on paper, the line under it, and the tone for the
 * amount. It always starts with "On paper", so the Desk teaser cannot be read as real money.
 */
export function shadowCall(s: Pick<ShadowSummary, 'closed' | 'pnl'>): { text: string; sub: string; tone: Tone } {
  if (s.closed === 0) {
    return { text: 'On paper, no shadow trade has closed yet.', sub: 'Open shadow trades show what they would be worth if they closed now.', tone: 'quiet' };
  }
  if (s.pnl < 0) {
    return {
      text: `On paper, skipped signals would have lost ${fmtUsd(-s.pnl)}.`,
      sub: 'At the size the desk would have used. The skips kept that money.',
      tone: 'up',
    };
  }
  if (s.pnl > 0) {
    return {
      text: `On paper, skipped signals would have made ${fmtUsd(s.pnl)}.`,
      sub: 'At the size the desk would have used. The skips cost that much.',
      tone: 'warn',
    };
  }
  return { text: 'On paper, skipped signals broke even.', sub: 'At the size the desk would have used.', tone: 'quiet' };
}

function windowEnd(shadow: ShadowSummary, r: ShadowTrade): string {
  const t = Date.parse(r.opened_at);
  if (!Number.isFinite(t)) return '—';
  return shortTime(new Date(t + shadow.max_age_days * 86_400_000).toISOString());
}

function ShadowRow({ r, shadow }: { r: ShadowTrade; shadow: ShadowSummary }) {
  const closed = r.status === 'closed';
  const targets = r.take_profits.map((t) => `${fmtPrice(t.price)}${t.hitAt ? ' (hit)' : ''}`).join(', ');
  return (
    <details className="shadow-row">
      <summary>
        <span className="shadow-what">
          <b>
            {r.pair} {r.direction === 'long' ? 'Long' : 'Short'}
            <span className="meta"> · {r.leverage}x</span>
          </b>
          <span className="meta">
            {shadowReasonLabel(r.reason)} · {shortTime(r.opened_at)}
          </span>
        </span>
        <span className="trade-result num">
          <b className={shadowTone(r.mark_pnl)}>{fmtSignedUsd(r.mark_pnl)}</b>
          <span className="meta">{closed ? (SHADOW_CLOSE[r.close_reason ?? ''] ?? 'Closed') : 'Open, if closed now'}</span>
        </span>
      </summary>
      <div className="trade-body">
        {r.reason_note && <p className="note">{r.reason_note}</p>}
        <Facts
          rows={[
            ['Entry at skip', fmtPrice(r.entry_price)],
            ['Stop', fmtPrice(r.stop_loss)],
            ['Targets', targets],
            ['Size', `${fmtUsd(r.notional)} at ${r.leverage}x`],
            ['Fees', fmtUsd(r.fees)],
            [closed ? 'Closed' : 'Window ends', closed ? shortTime(r.closed_at ?? r.opened_at) : windowEnd(shadow, r)],
          ]}
        />
      </div>
    </details>
  );
}

const VISIBLE_ROWS = 6;

/** Shadow book: clean signals the desk skipped, followed on paper. Owner desk only. */
export function ShadowBook({ shadow }: { shadow: ShadowSummary | null }) {
  if (!shadow) return null;
  const call = shadowCall(shadow);
  const shown = shadow.rows.slice(0, VISIBLE_ROWS);
  const rest = shadow.rows.slice(VISIBLE_ROWS);
  const groups = GROUPS.filter((g) => shadow.groups[g.key].count > 0);
  const decided = shadow.wins + shadow.losses;
  return (
    <Section title="Shadow book" aside={<span className="meta">What the skips would have done</span>}>
      {shadow.rows.length === 0 ? (
        <Empty title="No skipped signals yet">
          When the AI, one of your desk rules, or a missing AI answer skips a clean signal, the shadow book follows it on paper. You see what each skip saved you, or cost you.
        </Empty>
      ) : (
        <>
          <div className="shadow-head">
            <b className={call.tone}>{call.text}</b>
            <p className="note">{call.sub}</p>
            <p className="meta">
              {shadow.rows.length} skipped signal{shadow.rows.length === 1 ? '' : 's'} tracked · {shadow.closed} closed · {shadow.open} open
              {decided > 0 ? ` · ${shadow.wins} would have won, ${shadow.losses} would have lost` : ''}
            </p>
          </div>
          {groups.length > 0 && (
            <dl className="shadow-groups">
              {groups.map((g) => {
                const v: ShadowGroup = shadow.groups[g.key];
                return (
                  <div key={g.key} title={g.hint}>
                    <dt>{g.label}</dt>
                    <dd>
                      {v.count} skipped
                    </dd>
                    <dd className={`num ${v.closed > 0 ? shadowTone(v.pnl) : ''}`}>{v.closed > 0 ? fmtSignedUsd(v.pnl) : 'open'}</dd>
                  </div>
                );
              })}
            </dl>
          )}
          {shadow.open > 0 && <p className="meta">Open shadow trades: {fmtSignedUsd(shadow.open_pnl)} if closed now.</p>}
          <div className="shadow-list">
            {shown.map((r) => (
              <ShadowRow key={r.id} r={r} shadow={shadow} />
            ))}
          </div>
          {rest.length > 0 && (
            <details className="more">
              <summary>Show all {shadow.rows.length} skipped signals</summary>
              <div className="shadow-list">
                {rest.map((r) => (
                  <ShadowRow key={r.id} r={r} shadow={shadow} />
                ))}
              </div>
            </details>
          )}
          <p className="meta">
            Paper only. Each shadow trade uses the price when the desk skipped, the paper fee, the signal's stop and targets, and a {shadow.max_age_days}-day window. Open trades use the latest price.
          </p>
        </>
      )}
    </Section>
  );
}
