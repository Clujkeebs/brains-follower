import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { tradesCsv } from '../lib/csv';
import { fmtPct, fmtR, fmtSignedUsd, fmtUsd } from '../lib/format';
import { Board } from '../components/Board';
import { EquityChart } from '../components/EquityChart';
import { Performance } from '../components/Performance';
import { PositionCard } from '../components/PositionCard';
import { ShadowBook } from '../components/ShadowBook';
import { TradeRow } from '../components/TradeRow';
import { Empty, Facts, Section } from '../components/ui';

export function TradesView({ state, busy, onAct }: { state: AppState; busy: boolean; onAct: Act }) {
  const { stats, trades, positions } = state;
  const download = () => {
    const url = URL.createObjectURL(new Blob([tradesCsv(trades)], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `signaldesk-trades-${state.now.slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="ledger">
      <h1>Trades</h1>
      <div className="ledger-side">
        {stats.closedTrades === 0 ? (
          <Empty title="No finished trades yet">Your results, win rate and equity chart start with the first trade that closes.</Empty>
        ) : (
          <>
            <EquityChart points={state.equityCurve} starting={state.settings.starting_equity} />
            <Facts
              rows={[
                ['Total profit', fmtSignedUsd(stats.totalPnl)],
                ['Won / lost', `${stats.wins} / ${stats.losses}`],
                ['Win rate', stats.winRate === null ? 'None' : fmtPct(stats.winRate, 0)],
                ['Average trade', fmtR(stats.avgR)],
                ['Won per $1 lost', stats.profitFactor === null ? 'No losses' : fmtUsd(stats.profitFactor)],
                ['Fees paid', fmtUsd(stats.feesPaid)],
              ]}
            />
            <p className="meta">R compares a result with the amount risked: +2R means the trade made twice what it could have lost.</p>
          </>
        )}
        <Performance state={state} />
        {state.calibration && state.calibration.length > 0 && (
          <Section title="AI calibration">
            <p className="meta">How often the AI's calls at each confidence level actually won. An honest AI wins about as often as it claimed.</p>
            <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Confidence</th>
                  <th>Calls</th>
                  <th>Wins</th>
                  <th>Win rate</th>
                  <th>Avg R</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {state.calibration.map((b) => (
                  <tr key={b.bucket}>
                    <td>{b.bucket}</td>
                    <td>{b.calls}</td>
                    <td>{b.wins}</td>
                    <td>{fmtPct(b.winRatePct, 0)}</td>
                    <td>{b.avgR === null ? '—' : fmtR(b.avgR)}</td>
                    <td className={b.totalUsd >= 0 ? 'up' : 'down'}>{fmtSignedUsd(b.totalUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </Section>
        )}
        <ShadowBook shadow={state.shadow} />
        {(state.viewer.role === 'member' || state.people?.available) && <Board state={state} busy={busy} onAct={onAct} />}
      </div>
      <div className="ledger-main">
        {positions.length > 0 && (
          <Section title="Open">
            <div className="stack">
              {positions.map((p) => (
                <PositionCard key={p.id} pos={p} state={state} busy={busy} onAct={onAct} />
              ))}
            </div>
          </Section>
        )}
        {trades.length > 0 && (
          <Section
            title="Finished"
            aside={
              <button className="text-btn" onClick={download}>
                Download as CSV
              </button>
            }
          >
            <div className="trades">
              {trades.map((t) => (
                <TradeRow key={t.id} t={t} state={state} />
              ))}
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}
