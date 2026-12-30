import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtPct, fmtR, fmtSignedPct, fmtSignedUsd, fmtUsd } from '../lib/format';
import { Alerts } from '../components/Alerts';
import { BalanceDialog } from '../components/BalanceDialog';
import { EquityChart } from '../components/EquityChart';
import { FirstSteps } from '../components/FirstSteps';
import { PositionCard } from '../components/PositionCard';
import { Relay } from '../components/Relay';
import { RiskControls } from '../components/RiskControls';
import { shadowCall } from '../components/ShadowBook';
import { SignalCard } from '../components/SignalCard';
import { TradeTicket } from '../components/TradeTicket';
import { Empty, Section, signTone } from '../components/ui';
import { sourceName, totalOpenPnl } from '../components/shared';

/** One plain sentence that answers "what is my desk doing right now?" */
function headline(state: AppState): string {
  const open = state.positions.filter((p) => p.status === 'open');
  if (open.length === 1) return `Holding ${open[0].pair}.`;
  if (open.length > 1) return `Holding ${open.length} trades: ${open.map((p) => p.pair).join(', ')}.`;
  const sources = [...state.channels.filter((c) => c.enabled).map((c) => sourceName(c.handle, state.terminals)), ...state.terminals.filter((t) => t.enabled).map((t) => t.name)];
  if (sources.length === 0) return 'No signal source is on, so nothing can trade.';
  const where = sources.length > 2 ? `${sources.length} sources` : sources.join(' and ');
  return state.settings.follow_new ? `Watching ${where} for the next trade.` : `Watching ${where}. You approve each trade.`;
}

export function DeskView({ state, now, busy, onAct, go, refresh }: { state: AppState; now: number; busy: boolean; onAct: Act; go: (to: string) => void; refresh: () => Promise<void> }) {
  const { stats } = state;
  const live = state.settings.mode === 'live';
  const openPnl = totalOpenPnl(state);
  const equity = stats.equity + openPnl;
  const change = equity - stats.startingEquity;
  const changePct = stats.startingEquity > 0 ? (change / stats.startingEquity) * 100 : 0;
  const review = state.signals.filter((s) => s.follow_status === 'needs_review');
  const latest = state.signals.filter((s) => s.kind === 'signal' && s.follow_status !== 'needs_review').slice(0, 2);
  const free = live ? state.exchange.cash?.total ?? null : state.account.freePaperCash;
  const shadowLine = state.shadow && state.shadow.closed > 0 ? shadowCall(state.shadow) : null;
  const [balanceOpen, setBalanceOpen] = useState(false);
  // Realized result of trades closed today (UTC), so the hero answers "how did today go?".
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const todayPnl = state.trades
    .filter((t) => t.status === 'closed' && t.closed_at !== null && Date.parse(t.closed_at) >= dayStart.getTime())
    .reduce((sum, t) => sum + t.realized_pnl, 0);
  const todayCount = state.trades.filter((t) => t.status === 'closed' && t.closed_at !== null && Date.parse(t.closed_at) >= dayStart.getTime()).length;

  return (
    <div className="desk">
      <div className="hero">
        <div className="hero-figure">
          <p className="hero-label">{live ? 'Live results' : state.viewer.role === 'member' ? 'Practice account' : 'Paper account'}</p>
          <p className="hero-value num">{fmtUsd(equity)}</p>
          <p className="hero-change num">
            <span className={signTone(change)}>
              {fmtSignedUsd(change)} ({fmtSignedPct(changePct)})
            </span>{' '}
            since {fmtUsd(stats.startingEquity)}
            {todayCount > 0 && (
              <>
                {' '}
                · today <span className={signTone(todayPnl)}>{fmtSignedUsd(todayPnl)}</span>
              </>
            )}
          </p>
          {!live && (
            <button className="text-btn hero-balance" type="button" onClick={() => setBalanceOpen(true)}>
              Change practice balance
            </button>
          )}
          <p className="hero-line">{headline(state)}</p>
        </div>
        <dl className="scores">
          <div>
            <dt>Free cash</dt>
            <dd className="num">{fmtUsd(free)}</dd>
          </div>
          <div>
            <dt>Open profit</dt>
            <dd className={`num ${signTone(openPnl)}`}>{fmtSignedUsd(openPnl)}</dd>
          </div>
          <div>
            <dt>Win rate</dt>
            <dd className="num">{stats.winRate === null ? 'No trades' : fmtPct(stats.winRate, 0)}</dd>
          </div>
          <div>
            <dt>Average trade</dt>
            <dd className={`num ${signTone(stats.avgR)}`}>{stats.avgR === null ? 'No trades' : fmtR(stats.avgR)}</dd>
          </div>
        </dl>
      </div>

      {state.viewer.role === 'member' && <FirstSteps state={state} go={go} />}

      <Relay state={state} now={now} />

      <RiskControls state={state} go={go} />

      {shadowLine && (
        <button type="button" className="shadow-teaser" onClick={() => go('trades')}>
          <span className="shadow-teaser-kicker">Shadow book</span>
          <span className="shadow-teaser-call">
            <b className={shadowLine.tone}>{shadowLine.text}</b> <span className="meta">See the trades the desk skipped</span>
          </span>
        </button>
      )}

      {review.length > 0 && (
        <Section title={`Needs your review (${review.length})`}>
          <div className="feed">
            {review.map((s) => (
              <SignalCard key={s.id} sig={s} state={state} busy={busy} onAct={onAct} onOpenTrades={() => go('trades')} />
            ))}
          </div>
        </Section>
      )}

      <div className="split">
        <Section title="Open trades">
          {state.positions.length === 0 ? (
            <Empty title="Nothing open right now">
              {state.settings.follow_new
                ? 'When a clear signal arrives and the AI agrees, the trade opens here by itself. You can also open one yourself with the trade ticket.'
                : 'Automatic trading is off. Approve a signal or open a trade yourself with the trade ticket.'}
            </Empty>
          ) : (
            <div className="stack">
              {state.positions.map((p) => (
                <PositionCard key={p.id} pos={p} state={state} busy={busy} onAct={onAct} />
              ))}
            </div>
          )}
          {state.equityCurve.length > 1 && (
            <div className="curve">
              <h2>Equity</h2>
              <EquityChart points={state.equityCurve} starting={state.settings.starting_equity} />
            </div>
          )}
        </Section>

        <div className="stack-sections">
        <TradeTicket state={state} busy={busy} refresh={refresh} />
        <Section
          title="Latest signals"
          aside={
            <button className="text-btn" onClick={() => go('signals')}>
              See all
            </button>
          }
        >
          {latest.length === 0 ? (
            <Empty title="No trade signals yet">The desk has read {state.signals.length} posts. Trade signals appear here as soon as one is posted.</Empty>
          ) : (
            <div className="feed">
              {latest.map((s) => (
                <SignalCard key={s.id} sig={s} state={state} busy={busy} onAct={onAct} onOpenTrades={() => go('trades')} />
              ))}
            </div>
          )}
        </Section>
        <Alerts state={state} busy={busy} onAct={onAct} />
        </div>
      </div>
      {balanceOpen && <BalanceDialog state={state} busy={busy} onAct={onAct} onClose={() => setBalanceOpen(false)} />}
    </div>
  );
}
