import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppState } from './lib/types';
import { fmtPct, fmtR, fmtSignedPct, fmtSignedUsd, fmtTime, fmtUsd, timeAgo } from './lib/format';
import { BrandMark } from './components/BrandMark';
import { LockScreen } from './components/LockScreen';
import { EquityChart } from './components/EquityChart';
import { BotStatus } from './components/BotStatus';
import { ChangesPanel } from './components/ChangesPanel';
import { PositionCard } from './components/PositionCard';
import { TradeRow } from './components/TradeRow';
import { SignalCard } from './components/SignalCard';
import { SettingsDrawer } from './components/SettingsDrawer';
import { OpsPanel } from './components/OpsPanel';
import { bgStatus, providerLabel, shortModel } from './components/shared';

const POLL_MS = 15_000;

interface ApiError extends Error {
  locked?: boolean;
  status?: number;
}

async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    headers: {
      ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401) {
    const err = new Error('locked') as ApiError;
    err.locked = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(String(data.error || `Request failed (HTTP ${res.status})`)) as ApiError;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

type Toast = { msg: string; kind: 'ok' | 'err' } | null;

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: 'plain' | 'good' | 'bad' }) {
  return (
    <div className={`stat tone-${tone}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value num">{value}</div>
      <div className="stat-sub">{sub}</div>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [locked, setLocked] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [feedFilter, setFeedFilter] = useState<'all' | 'trades' | 'review' | 'other'>('all');
  const [editId, setEditId] = useState<number | null>(null);
  const [editSl, setEditSl] = useState('');
  const [editTps, setEditTps] = useState('');
  const toastTimer = useRef<number | null>(null);
  const viewTracked = useRef(false);

  const flash = useCallback((msg: string, kind: 'ok' | 'err' = 'ok') => {
    setToast({ msg, kind });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 5000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await api<AppState>('/api/state');
      setState(next);
      setLocked(false);
      setBootError(null);
    } catch (e) {
      const err = e as ApiError;
      if (err.locked) setLocked(true);
      else if (!state) setBootError(err.message || 'Could not load the dashboard');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    refresh();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [refresh]);

  // Count one dashboard page load for the private D1 analytics (never stored per user or IP).
  useEffect(() => {
    if (!state || viewTracked.current) return;
    viewTracked.current = true;
    fetch('/api/analytics/view', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  }, [state]);

  const act = useCallback(
    async (label: string, path: string, body: unknown = {}, flashOk?: string) => {
      setBusy(label);
      try {
        const res = await api<{ state?: AppState; error?: string; ok?: boolean; message?: string }>(path, { method: 'POST', body });
        if (res.state) setState(res.state);
        const serverMessage = typeof res.message === 'string' && res.message ? res.message : '';
        if (res.ok === false) {
          flash(serverMessage || flashOk || 'Action failed', 'err');
          return false;
        }
        flash(serverMessage || flashOk || 'Done', 'ok');
        return true;
      } catch (e) {
        const err = e as ApiError;
        if (err.locked) setLocked(true);
        else flash(err.message || 'Action failed', 'err');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [flash],
  );

  const onLogin = async (password: string, remember: boolean): Promise<string | null> => {
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password, remember }),
      });
      let data: Record<string, unknown> = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }
      if (!res.ok) return String(data.error || `Could not unlock (HTTP ${res.status})`);
    } catch (e) {
      return e instanceof Error ? e.message : 'Network error';
    }
    setState(null);
    setBootError(null);
    setLocked(false);
    await refresh();
    return null;
  };

  const onLock = async () => {
    try {
      await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      /* the local UI still locks */
    }
    setSettingsOpen(false);
    setState(null);
    setLocked(true);
  };

  if (locked) return <LockScreen onSubmit={onLogin} />;
  if (!state) {
    return (
      <div className="boot">
        <BrandMark />
        <div className="boot-title">SIGNALDESK</div>
        {bootError ? <div className="boot-error">{bootError}</div> : <div className="boot-sub">Loading the desk…</div>}
      </div>
    );
  }

  const isLive = state.settings.mode === 'live';
  const now = Date.parse(state.now);
  const open = state.positions.filter((p) => p.status === 'open');
  const pending = state.positions.filter((p) => p.status === 'pending');
  const reviewCount = state.signals.filter((s) => s.follow_status === 'needs_review').length;
  const bg = bgStatus(state.sync.background, now);
  const channels = state.channels ?? [];
  const enabledChannels = channels.filter((c) => c.enabled);
  const terminals = state.terminals ?? [];
  const enabledTerminals = terminals.filter((t) => t.enabled);
  const changes = state.changes ?? [];
  const deletedTotal = channels.reduce((n, c) => n + (c.deleted_count ?? 0), 0);
  const editedTotal = channels.reduce((n, c) => n + (c.edited_count ?? 0), 0);
  const sizePct = state.settings.position_size_pct ?? 100;
  const closedCount = state.trades.filter((t) => t.status === 'closed').length;

  const filteredSignals = state.signals.filter((s) => {
    if (feedFilter === 'trades') return s.kind === 'signal';
    if (feedFilter === 'review') return s.follow_status === 'needs_review';
    if (feedFilter === 'other') return s.kind !== 'signal';
    return true;
  });

  return (
    <div className={`app ${isLive ? 'is-live' : 'is-paper'}`}>
      <header className="topbar">
        <div className="brand">
          <BrandMark />
          <div className="brand-text">
            <div className="brand-title">SIGNALDESK</div>
            <div className="brand-sub">
              {enabledChannels.length === 0 && enabledTerminals.length === 0 ? (
                <span>no source on</span>
              ) : (
                <>
                  {enabledChannels.map((c, i) => (
                    <span key={c.handle}>
                      {i > 0 ? ' · ' : ''}
                      <a href={`https://t.me/s/${c.handle}`} target="_blank" rel="noreferrer noopener">
                        @{c.handle}
                      </a>
                    </span>
                  ))}
                  {enabledTerminals.map((t, i) => (
                    <span key={t.id}>
                      {enabledChannels.length > 0 || i > 0 ? ' · ' : ''}
                      <span title={`Memecoin terminal: ${t.feedUrl ?? 'webhook only'}`}>{t.name} (terminal)</span>
                    </span>
                  ))}
                </>
              )}{' '}
              · self-hosted signal desk · Kraken cash account
            </div>
          </div>
        </div>
        <div className="topbar-right">
          <div className={`mode-badge ${isLive ? 'live' : 'paper'}`} title={isLive ? 'Real orders are enabled' : 'Simulated account only'}>
            <span className="mode-dot" />
            {isLive ? 'LIVE' : 'PAPER'}
          </div>
          <div className="sync-box">
            <span className={`sync-dot ${state.sync.last_poll_ok === false ? 'bad' : 'ok'}`} />
            <div>
              <div className="sync-main">Synced {timeAgo(state.sync.last_poll_at, now)}</div>
              <div className="sync-sub" title={`AI trader: ${providerLabel(state.ai.provider)} · ${state.ai.model}`}>
                every {state.sync.poll_interval_sec}s · price: Kraken · AI: {shortModel(state.ai.model)}
              </div>
            </div>
          </div>
          <div className={`sync-box bg-box ${bg.state}`} title={`Background sync: ${bg.text}`}>
            <span className={`sync-dot ${bg.dot}`} />
            <div>
              <div className="sync-main">{bg.main}</div>
              <div className="sync-sub">{bg.sub}</div>
            </div>
          </div>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => act('sync', '/api/sync', {}, 'Synced channels, terminal feeds and positions')}>
            {busy === 'sync' ? 'Syncing…' : 'Sync now'}
          </button>
          <button className="btn btn-ghost" onClick={() => setSettingsOpen(true)} aria-label="Open settings">
            Settings
          </button>
        </div>
      </header>

      {isLive && (
        <div className="live-banner" role="alert">
          <div className="live-banner-icon">!</div>
          <div className="live-banner-text">
            <strong>LIVE MODE IS ON.</strong> New clean LONG signals place REAL market buys on Kraken with the cash in your account. Cash account only: buys, no borrowing, max leverage 1x, no shorting. Each trade uses{' '}
            {sizePct >= 100 ? 'all free USD/USDT/USDC cash' : `${sizePct}% of the largest free USD/USDT/USDC cash balance`} minus its fee.{' '}
            {state.exchange.cash ? `Kraken cash now: ${fmtUsd(state.exchange.cash.total)}. ` : ''}The desk sends a Kraken market sell when a stop or target is hit. Short signals, signals with no free cash, and coins not listed on Kraken
            are skipped. The AI trader makes each call: it locks EXECUTE or SKIP, re-checks the call with fresh Kraken facts, and the desk applies the final call (no AI answer = no trade).
          </div>
          <button className="btn btn-danger" disabled={busy !== null} onClick={() => act('disableLive', '/api/live/disable', {}, 'Live mode is OFF. Back to paper mode.')}>
            Switch to paper
          </button>
        </div>
      )}

      {channels.length === 0 && terminals.length === 0 && (
        <div className="mini-banner" role="status">
          No channels or terminals yet. Open Settings and add a public Telegram channel (for example @channelname) or a memecoin terminal.
        </div>
      )}

      {(state.exchange.configured || state.liveLog.length > 0) && !isLive && (
        <div className="mini-banner">
          Kraken keys detected. Live mode is OFF. Paper mode stays on until you enable live in Settings.
          {state.exchange.cash ? ` Kraken cash: ${fmtUsd(state.exchange.cash.total)}.` : ''}
        </div>
      )}

      {bg.state === 'off' && (
        <div className="mini-banner" role="status">
          Background sync is OFF (no scheduler key). Signals are checked only while this tab is open.
        </div>
      )}
      {bg.state === 'slow' && (
        <div className="mini-banner" role="status">
          Background pings are late: {bg.text}. This tab still checks signals while it is open. Closed-tab checks resume when the scheduler pings /api/cron again.
        </div>
      )}
      {bg.state === 'error' && (
        <div className="mini-banner" role="status">
          Background sync error: {bg.text}. Signals are checked only while this tab is open until pings resume. Check the scheduler that calls /api/cron.
        </div>
      )}

      <main className="wrap">
        <h1 className="sr-only">SignalDesk — Signal Desk</h1>
        <div className="rule-strip" aria-label="Desk rules">
          <span className="rule-pill strong">Kraken cash account</span>
          <span className="rule-pill">Buys only</span>
          <span className="rule-pill">Max leverage 1x (cash)</span>
          <span className="rule-pill">{sizePct >= 100 ? 'All free cash per trade' : `Position size ${sizePct}% of cash`}</span>
          <span className="rule-pill">AI executes: lock in + re-check</span>
          {isLive
            ? state.exchange.cash && <span className="rule-pill cash live">Kraken cash {fmtUsd(state.exchange.cash.total)}</span>
            : <span className="rule-pill cash" title="Paper cash minus open positions and pending limit orders">Free paper cash {fmtUsd(state.account.freePaperCash)}</span>}
        </div>
        <section className="stats">
          <Stat label="Equity" value={fmtUsd(state.stats.equity)} sub={`start ${fmtUsd(state.settings.starting_equity)} + closed PnL`} tone="plain" />
          <Stat
            label="Total PnL (closed)"
            value={fmtSignedUsd(state.stats.totalPnl)}
            sub={`${fmtSignedPct(state.stats.totalPnlPct)} on starting equity`}
            tone={state.stats.totalPnl > 0 ? 'good' : state.stats.totalPnl < 0 ? 'bad' : 'plain'}
          />
          <Stat
            label="Open PnL (live mark)"
            value={fmtSignedUsd(state.stats.unrealizedPnl ?? 0)}
            sub={`${open.length} open · ${pending.length} pending`}
            tone={(state.stats.unrealizedPnl ?? 0) > 0 ? 'good' : (state.stats.unrealizedPnl ?? 0) < 0 ? 'bad' : 'plain'}
          />
          <Stat label="Win rate" value={state.stats.winRate === null ? '—' : fmtPct(state.stats.winRate)} sub={`${state.stats.wins}W / ${state.stats.losses}L · ${state.stats.closedTrades} closed`} tone="plain" />
          <Stat
            label="Average R"
            value={state.stats.avgR === null ? '—' : fmtR(state.stats.avgR)}
            sub={`total ${state.stats.totalR === null ? '—' : fmtR(state.stats.totalR)}`}
            tone={(state.stats.avgR ?? 0) > 0 ? 'good' : (state.stats.avgR ?? 0) < 0 ? 'bad' : 'plain'}
          />
          <Stat label="Fees paid" value={fmtUsd(state.stats.feesPaid)} sub={`${state.settings.fee_pct}% per side · Kraken cash account`} tone="plain" />
        </section>

        <section className="panel curve-panel">
          <div className="panel-head">
            <h2>Equity curve</h2>
            <span className="panel-meta">
              {isLive ? 'LIVE' : 'PAPER'} ledger · {state.stats.closedTrades} closed trade{state.stats.closedTrades === 1 ? '' : 's'}
            </span>
          </div>
          <EquityChart points={state.equityCurve} starting={state.settings.starting_equity} />
        </section>

        <div className="columns">
          <div className="col-main">
            <section className="panel">
              <div className="panel-head">
                <h2>
                  Open positions <span className="count">{open.length}</span>
                  {pending.length > 0 && (
                    <>
                      {' '}
                      <span className="count muted">pending {pending.length}</span>
                    </>
                  )}
                </h2>
                <span className="panel-meta">SL first when one candle touches stop and target</span>
              </div>
              {state.positions.length === 0 ? (
                <div className="empty">
                  No open positions. A clean long signal opens a trade here when the AI call is EXECUTE and cash is free.
                </div>
              ) : (
                <div className="pos-list">
                  {state.positions.map((p) => (
                    <PositionCard
                      key={p.id}
                      pos={p}
                      events={state.events[p.id] ?? []}
                      settings={state.settings}
                      terminals={terminals}
                      busy={busy !== null}
                      editing={editId === p.id}
                      editSl={editSl}
                      editTps={editTps}
                      setEditSl={setEditSl}
                      setEditTps={setEditTps}
                      onStartEdit={() => {
                        setEditId(p.id);
                        setEditSl(String(p.stop_loss));
                        setEditTps(p.take_profits.filter((t) => !t.hitAt).map((t) => t.price).join(', '));
                      }}
                      onCancelEdit={() => setEditId(null)}
                      onSaveEdit={async () => {
                        const tps = editTps
                          .split(/[,\s/]+/)
                          .map((x) => Number(x))
                          .filter((x) => Number.isFinite(x) && x > 0);
                        const ok = await act(`edit-${p.id}`, `/api/positions/${p.id}/edit`, { stopLoss: Number(editSl), takeProfits: tps }, `Position #${p.id} updated`);
                        if (ok) setEditId(null);
                      }}
                      onClose={(percent) => act(`close-${p.id}`, `/api/positions/${p.id}/close`, { percent }, percent >= 100 ? `Position #${p.id} closed` : `Closed ${percent}% of #${p.id}`)}
                      onCancel={() => act(`cancel-${p.id}`, `/api/positions/${p.id}/cancel`, {}, `Pending order #${p.id} cancelled`)}
                    />
                  ))}
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>
                  Trade log <span className="count">{state.trades.length}</span>
                  {closedCount !== state.trades.length && <span className="count muted">{closedCount} closed</span>}
                </h2>
                <span className="panel-meta">closed, cancelled and rejected positions · net PnL after fees · R = PnL / risk at entry</span>
              </div>
              {state.trades.length === 0 ? (
                <div className="empty">No trades yet. A trade closes here when a position hits its stop or target, is cancelled, or is closed manually. Each row shows the source channel and the AI model.</div>
              ) : (
                <div className="trades">
                  <div className="trade-row trade-head">
                    <span>Position</span>
                    <span>Entry → exit</span>
                    <span>Risk</span>
                    <span>R</span>
                    <span className="right">PnL</span>
                  </div>
                  {state.trades.map((t) => (
                    <TradeRow key={t.id} t={t} events={state.events[t.id] ?? []} terminals={terminals} />
                  ))}
                </div>
              )}
            </section>

            <OpsPanel state={state} now={now} busy={busy !== null} onAct={act} />
          </div>

          <div className="col-side">
            <BotStatus state={state} now={now} />
            <ChangesPanel changes={changes} deletedTotal={deletedTotal} editedTotal={editedTotal} now={now} />
            <section className="panel feed-panel">
              <div className="panel-head">
                <h2>Signals feed</h2>
                <div className="tabs">
                  {(
                    [
                      ['all', 'All'],
                      ['trades', 'Trades'],
                      ['review', `Review${reviewCount ? ` ${reviewCount}` : ''}`],
                      ['other', 'Other'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={feedFilter === key}
                      className={`tab ${feedFilter === key ? 'on' : ''}`}
                      onClick={() => setFeedFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {filteredSignals.length === 0 ? (
                <div className="empty">Nothing here yet.</div>
              ) : (
                <div className="feed">
                  {filteredSignals.map((s) => (
                    <SignalCard
                      key={s.id}
                      sig={s}
                      busy={busy !== null}
                      live={isLive}
                      terminals={terminals}
                      linkedPosition={
                        s.post?.reply_to_message_id
                          ? state.positions.find((p) => p.message_id === s.post?.reply_to_message_id && p.channel === s.channel && p.status === 'open') ??
                            state.positions.find((p) => p.message_id === s.post?.reply_to_message_id && p.status === 'open') ??
                            null
                          : null
                      }
                      onApprove={() => {
                        if (isLive) {
                          const ai = s.ai_review;
                          const prev = s.ai_call;
                          const aiLine = !ai
                            ? 'AI research has not reviewed this signal.'
                            : ai.verdict === 'take'
                              ? `AI research says TAKE (${Math.round(ai.confidence * 100)}%).`
                              : ai.verdict === 'skip'
                                ? `AI research says SKIP: ${ai.summary}`
                                : `AI research was unavailable: ${ai.error || 'no review'}.`;
                          const callLine = prev
                            ? ` Earlier AI call: ${prev.final.toUpperCase()}${prev.reversed ? ' (re-check reversed the locked call)' : ''}.`
                            : ' No AI call ran on this signal yet.';
                          if (!window.confirm(`LIVE MODE: this sends a real market buy to Kraken with the free cash size set in Settings (default: all free cash; max leverage 1x). ${aiLine}${callLine} Continue?`)) return;
                        }
                        act(`follow-${s.id}`, `/api/signals/${s.id}/follow`, {}, `Signal #${s.message_id} followed`);
                      }}
                      onIgnore={() => act(`ignore-${s.id}`, `/api/signals/${s.id}/ignore`, {}, `Signal #${s.message_id} ignored`)}
                      onAskAi={() => act(`ai-${s.id}`, `/api/signals/${s.id}/ai-review`, {}, `AI review updated for #${s.message_id}`)}
                      onApply={(action, percent) =>
                        act(`apply-${s.id}`, `/api/signals/${s.id}/apply`, { action, percent }, `Applied to position #${s.post?.reply_to_message_id ? 'from #' + s.post.reply_to_message_id : ''}`)
                      }
                    />
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>

        <footer className="foot">
          <div className="foot-row">
            Last poll {fmtTime(state.sync.last_poll_at)} ({timeAgo(state.sync.last_poll_at, now)}) · positions checked {timeAgo(state.sync.last_position_check_at, now)} · interval {state.sync.poll_interval_sec}s
            {channels.length > 0 ? ` · channels ${channels.map((c) => `@${c.handle}${c.enabled ? '' : ' (off)'}`).join(', ')}` : ''}
            {terminals.length > 0 ? ` · terminals ${terminals.map((t) => `${t.name}${t.enabled ? '' : ' (off)'}`).join(', ')}` : ''}
            {state.sync.bootstrapped_at ? ` · history loaded ${fmtTime(state.sync.bootstrapped_at)}` : ''}
          </div>
          <div className={`foot-bg ${bg.state}`}>
            <span className="bg-dot" />
            <span>
              Background sync: <b>{bg.text}</b>
            </span>
          </div>
          {state.sync.last_poll_error && <div className="foot-err">Sync error: {state.sync.last_poll_error}</div>}
          {state.sync.background.configured && state.sync.background.last_error && (
            <div className="foot-err">Background sync error: {state.sync.background.last_error}</div>
          )}
          {state.sync.last_position_check_error && <div className="foot-err">Price check note: {state.sync.last_position_check_error}</div>}
          <div className="foot-dim">
            Paper mode needs no keys. It buys at the Kraken price after the signal and walks 1-minute Kraken candles for stop and target hits. Kraken cash account rules: buys only, no shorting, max leverage 1x (a spot cash account cannot borrow). Every new long
            trade uses the position size from Settings (default 100% = all free cash): notional = cash used ÷ (1 + fee). Short signals, coins not listed on Kraken, and signals without free cash are skipped. Signals flagged for review are never auto-followed.
            Management posts ("close 50%", "break even") are shown but not applied automatically. The AI trader makes the call on every clean long signal: pass 1 locks EXECUTE or SKIP, pass 2 re-checks that call with fresh Kraken market facts, and the desk applies the final call (EXECUTE = market order, SKIP = no trade). If no AI model answers, no trade is taken. Manual Approve is your override. Paper mode runs the same AI calls with paper cash until you add Kraken keys and enable live.
          </div>
        </footer>
      </main>

      {settingsOpen && (
        <SettingsDrawer
          state={state}
          busy={busy !== null}
          onClose={() => setSettingsOpen(false)}
          onAct={act}
          onLock={onLock}
        />
      )}
      {toast && (
        <div className={`toast ${toast.kind}`} role={toast.kind === 'err' ? 'alert' : 'status'} aria-live={toast.kind === 'err' ? 'assertive' : 'polite'}>
          {toast.msg}
        </div>
      )}
    </div>
  );
}
