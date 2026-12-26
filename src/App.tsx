import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppState } from './lib/types';
import { api, type ApiError } from './lib/api';
import { fmtPrice, fmtSignedUsd, timeAgo } from './lib/format';
import { BrandMark } from './components/BrandMark';
import { signOut, Welcome, type Gate } from './components/Welcome';
import { markSignalsSeen, resetFirstSteps } from './components/FirstSteps';
import type { SetupChoices } from './components/Setup';
import { totalOpenPnl } from './components/shared';
import { Icon, type IconName } from './components/ui';
import { AgentView } from './views/AgentView';
import { DeskView } from './views/DeskView';
import { SignalsView } from './views/SignalsView';
import { TradesView } from './views/TradesView';
import { SystemView } from './views/SystemView';
import { SettingsView, type SettingsTab } from './views/SettingsView';
import type { Draft } from './views/TradingSettings';

const POLL_MS = 15_000;
/** Many members can be online at once, and their trades are checked on the server anyway. */
const MEMBER_POLL_MS = 30_000;
const VIEWS: Array<{ key: IconName & string; label: string }> = [
  { key: 'desk', label: 'Desk' },
  { key: 'agent', label: 'Agent' },
  { key: 'signals', label: 'Signals' },
  { key: 'trades', label: 'Trades' },
  { key: 'system', label: 'System' },
  { key: 'settings', label: 'Settings' },
];

function readHash(): { view: string; sub: string } {
  const [view = '', sub = ''] = window.location.hash.replace(/^#\/?/, '').split('/');
  return VIEWS.some((v) => v.key === view) ? { view, sub } : { view: 'desk', sub: '' };
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; kind: 'ok' | 'err' } | null>(null);
  const [route, setRoute] = useState(readHash);
  // Unsaved settings live here, so a look at another view does not lose them.
  const [draft, setDraft] = useState<Draft | null>(null);
  const toastTimer = useRef<number | null>(null);
  const viewTracked = useRef(false);

  const flash = useCallback((msg: string, kind: 'ok' | 'err' = 'ok') => {
    setToast({ msg, kind });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), kind === 'err' ? 9000 : 4000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      setState(await api<AppState>('/api/state'));
      setGate(null);
      setLoadError(null);
    } catch (e) {
      const err = e as ApiError;
      if (err.gate) setGate(err.gate);
      else setLoadError(err.message || 'The desk did not answer');
    }
  }, []);

  const member = state?.viewer.role === 'member';
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const id = window.setInterval(tick, member ? MEMBER_POLL_MS : POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refresh, member]);

  useEffect(() => {
    const onHash = () => {
      setRoute(readHash());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Count one dashboard page load for the private analytics (never stored per user or IP).
  useEffect(() => {
    if (!state || viewTracked.current) return;
    viewTracked.current = true;
    fetch('/api/analytics/view', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  }, [state]);

  useEffect(() => {
    if (member && route.view === 'signals') markSignalsSeen();
  }, [member, route.view]);

  // Say it once when a price alert is reached while the page is open.
  const reached = useRef<Set<number> | null>(null);
  useEffect(() => {
    if (!state) return;
    const hits = state.alerts.filter((a) => a.hit_at);
    const fresh = reached.current ? hits.filter((a) => !reached.current?.has(a.id)) : [];
    reached.current = new Set(hits.map((a) => a.id));
    if (fresh.length > 0) flash(fresh.map((a) => `${a.pair} is ${a.direction} ${fmtPrice(a.price)}`).join('. '));
  }, [state, flash]);

  // The browser tab shows the open profit while a trade is running.
  useEffect(() => {
    document.title = state && state.stats.openCount > 0 ? `${fmtSignedUsd(totalOpenPnl(state))} open · SignalDesk` : 'SignalDesk';
  }, [state]);

  const act = useCallback(
    async (label: string, path: string, body: unknown = {}, okMsg?: string) => {
      setBusy(label);
      try {
        const res = await api<{ state?: AppState; ok?: boolean; message?: string }>(path, { method: 'POST', body });
        if (res.state) setState(res.state);
        if (res.ok === false) {
          flash(res.message || 'That did not work', 'err');
          return false;
        }
        flash(res.message || okMsg || 'Done');
        return true;
      } catch (e) {
        const err = e as ApiError;
        if (err.gate) setGate(err.gate);
        else flash(err.message || 'That did not work', 'err');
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
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        return data.error || `Could not unlock (HTTP ${res.status})`;
      }
    } catch {
      return 'Could not reach the desk. Check your connection and try again.';
    }
    setState(null);
    await refresh();
    return null;
  };

  const onJoin = async (choices: SetupChoices): Promise<string | null> => {
    try {
      const res = await api<{ state: AppState }>('/api/join', { method: 'POST', body: choices });
      resetFirstSteps();
      setState(res.state);
      setGate(null);
      window.location.hash = '/desk';
      return null;
    } catch (e) {
      return (e as ApiError).gate ? 'Your sign-in ended. Sign in again.' : (e as ApiError).message;
    }
  };

  const onLock = async () => {
    if (member) await signOut();
    else await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
    setDraft(null);
    setState(null);
    await refresh();
  };

  if (gate) return <Welcome gate={gate} onPassword={onLogin} onJoin={onJoin} onSignedOut={() => void refresh()} />;
  if (!state) {
    return (
      <main className="boot">
        <BrandMark />
        {loadError ? (
          <>
            <p className="error-text" role="alert">
              {loadError}
            </p>
            <button className="btn" onClick={() => void refresh()}>
              Try again
            </button>
          </>
        ) : (
          <p className="meta">Opening your desk…</p>
        )}
      </main>
    );
  }

  const live = state.settings.mode === 'live';
  const now = Date.parse(state.now);
  const reviewCount = state.signals.filter((s) => s.follow_status === 'needs_review').length;
  const isBusy = busy !== null;
  const go = (to: string) => {
    window.location.hash = `/${to}`;
  };
  const views = member ? VIEWS.filter((v) => v.key !== 'system') : VIEWS;
  const view = views.some((v) => v.key === route.view) ? route.view : 'desk';
  const common = { state, now, busy: isBusy, onAct: act, go };

  return (
    <div className={`app ${live ? 'live' : ''}`}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
        Skip to content
      </a>
      <header className="topbar">
        <a className="brand" href="#/desk">
          <BrandMark />
          <span>SignalDesk</span>
        </a>
        <span className={`mode ${live ? 'live' : ''}`} title={live ? 'Real orders are on' : 'Simulated trades. No real money moves.'}>
          {live ? 'Live money' : member ? 'Practice' : 'Paper'}
        </span>
        <button className="btn icon-btn" disabled={isBusy} onClick={() => act('sync', '/api/sync', {}, 'Checked for new signals')} title={`Last read ${timeAgo(state.sync.last_poll_at, now)}`}>
          <Icon name="sync" spin={busy === 'sync'} />
          <span>{busy === 'sync' ? 'Checking' : 'Check now'}</span>
        </button>
      </header>

      <nav className="nav" aria-label="Main">
        {views.map((v) => (
          <a key={v.key} href={`#/${v.key}`} aria-current={view === v.key ? 'page' : undefined}>
            <Icon name={v.key} />
            <span>{v.label}</span>
            {v.key === 'signals' && reviewCount > 0 && (
              <em className="num" aria-label={`${reviewCount} to review`}>
                {reviewCount}
              </em>
            )}
          </a>
        ))}
      </nav>

      <main id="main" className="main" tabIndex={-1}>
        {live && (
          <div className="notice live" role="status">
            <p>
              <b>Real money is on.</b> New signals that the AI approves open on {state.exchange.name} by themselves, long or short, at the most leverage {state.exchange.name} allows up to your cap. Higher leverage raises risk.
            </p>
            <button className="btn danger" disabled={isBusy} onClick={() => act('disableLive', '/api/live/disable', {}, 'Back on paper. No new real orders.')}>
              Switch to paper
            </button>
          </div>
        )}
        {loadError && (
          <div className="notice warn" role="status">
            <p>
              <b>Not updating.</b> {loadError}. These numbers are from {timeAgo(state.now)}.
            </p>
            <button className="btn" onClick={() => void refresh()}>
              Try again
            </button>
          </div>
        )}
        {view === 'desk' && <DeskView {...common} refresh={refresh} />}
        {view === 'agent' && <AgentView {...common} refresh={refresh} />}
        {view === 'signals' && <SignalsView {...common} />}
        {view === 'trades' && <TradesView {...common} />}
        {view === 'system' && <SystemView {...common} />}
        {view === 'settings' && <SettingsView {...common} tab={(route.sub || 'trading') as SettingsTab} draft={draft} setDraft={setDraft} onLock={onLock} />}
      </main>

      {toast && (
        <div className={`toast ${toast.kind}`} role={toast.kind === 'err' ? 'alert' : 'status'}>
          <span>{toast.msg}</span>
          <button className="text-btn" onClick={() => setToast(null)}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}
