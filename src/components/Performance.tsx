import type { AppState } from '../lib/types';
import { CALLER_LABEL, summarizeTrades, type PerfGroup } from '../lib/analytics';
import { fmtPct, fmtR, fmtSignedUsd } from '../lib/format';
import { Section } from './ui';
import { sourceName } from './shared';

function GroupTable({ title, column, groups, label }: { title: string; column: string; groups: PerfGroup[]; label: (key: string) => string }) {
  if (groups.length === 0) return null;
  return (
    <div className="perf-table">
      <h3>{title}</h3>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{column}</th>
              <th>Trades</th>
              <th>Win rate</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {groups.slice(0, 6).map((g) => (
              <tr key={g.key}>
                <td>{label(g.key)}</td>
                <td className="num">{g.trades}</td>
                <td className="num">{g.winRatePct === null ? '—' : fmtPct(g.winRatePct, 0)}</td>
                <td className={`num ${g.totalUsd >= 0 ? 'up' : 'down'}`}>{fmtSignedUsd(g.totalUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Results analytics of finished trades: profit factor, expectancy, average win and loss, max
 * drawdown, a 14-day result strip, and the split by channel, coin and caller (AI call, rule
 * fallback, manual or bot). Renders nothing until one trade has closed.
 */
export function Performance({ state }: { state: AppState }) {
  const perf = summarizeTrades(state.trades, { now: Date.parse(state.now), startingEquity: state.settings.starting_equity });
  if (perf.closed === 0) return null;
  const maxDay = Math.max(1, ...perf.days.map((d) => Math.abs(d.pnl)));
  const tile = (label: string, value: string, tone = '', sub?: string) => (
    <div>
      <dt>{label}</dt>
      <dd className={`num ${tone}`}>{value}</dd>
      {sub && <span className="perf-sub num">{sub}</span>}
    </div>
  );
  return (
    <Section title="Performance" aside={<span className="meta">Closed trades · after fees</span>}>
      <dl className="perf-tiles">
        {tile('Profit factor', perf.profitFactor === null ? 'No losses' : perf.profitFactor.toFixed(2), perf.profitFactor !== null && perf.profitFactor >= 1 ? 'up' : '', 'won per $1 lost')}
        {tile('Expectancy', perf.expectancyUsd === null ? '—' : fmtSignedUsd(perf.expectancyUsd), perf.expectancyUsd && perf.expectancyUsd > 0 ? 'up' : perf.expectancyUsd && perf.expectancyUsd < 0 ? 'down' : '', perf.expectancyR === null ? 'per trade' : `${fmtR(perf.expectancyR)} per trade`)}
        {tile('Won / lost', `${perf.wins} / ${perf.losses}`, '', perf.winRatePct === null ? undefined : `${fmtPct(perf.winRatePct, 0)} win rate`)}
        {tile('Average win / loss', `${perf.avgWinUsd === null ? '—' : fmtSignedUsd(perf.avgWinUsd)} / ${perf.avgLossUsd === null ? '—' : fmtSignedUsd(perf.avgLossUsd)}`)}
        {tile('Max drawdown', `−${fmtSignedUsd(perf.maxDrawdownUsd).replace('+', '')}`, perf.maxDrawdownUsd > 0 ? 'down' : '', perf.maxDrawdownPct === null ? 'peak to trough' : `${fmtPct(perf.maxDrawdownPct, 1)} of the start`)}
        {tile('Best / worst', `${perf.bestUsd === null ? '—' : fmtSignedUsd(perf.bestUsd)} / ${perf.worstUsd === null ? '—' : fmtSignedUsd(perf.worstUsd)}`)}
      </dl>

      <div className="perf-days-wrap">
        <h3>Last 14 days (UTC)</h3>
        <div className="perf-days" role="img" aria-label="Daily results for the last 14 days">
          {perf.days.map((d) => (
            <div key={d.date} className="perf-day" title={`${d.date}: ${d.trades > 0 ? fmtSignedUsd(d.pnl) : 'no closed trades'}${d.trades > 0 ? ` (${d.trades} trade${d.trades === 1 ? '' : 's'})` : ''}`}>
              {/* Profit grows up from the middle line, a loss grows down: the direction is honest. */}
              <span className={`perf-bar ${d.pnl > 0 ? 'up' : ''}`} style={{ height: d.pnl > 0 ? `${Math.max(8, Math.round((d.pnl / maxDay) * 100))}%` : '0%' }} />
              <span className={`perf-bar ${d.pnl < 0 ? 'down' : ''}`} style={{ height: d.pnl < 0 ? `${Math.max(8, Math.round((-d.pnl / maxDay) * 100))}%` : '0%' }} />
            </div>
          ))}
        </div>
        <div className="perf-days-axis meta">
          <span>{perf.days[0]?.date.slice(5)}</span>
          <span>Today</span>
        </div>
      </div>

      <div className="perf-grid">
        <GroupTable title="By source" column="Channel" groups={perf.byChannel} label={(c) => sourceName(c, state.terminals)} />
        <GroupTable title="By coin" column="Coin" groups={perf.byCoin} label={(c) => c} />
      </div>

      {perf.byCaller.length > 0 && (
        <div className="perf-callers">
          <h3>Opened by</h3>
          <ul>
            {perf.byCaller.map((g) => (
              <li key={g.key}>
                <span>{CALLER_LABEL[g.key as keyof typeof CALLER_LABEL] ?? g.key}</span>
                <span className="meta">
                  {g.trades} trade{g.trades === 1 ? '' : 's'}
                  {g.winRatePct !== null ? ` · ${fmtPct(g.winRatePct, 0)} won` : ''}
                </span>
                <b className={`num ${g.totalUsd >= 0 ? 'up' : 'down'}`}>{fmtSignedUsd(g.totalUsd)}</b>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
