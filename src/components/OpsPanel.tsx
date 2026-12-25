import { useState } from 'react';
import type { AnalyticsMetric, AppState } from '../lib/types';
import { fmtTime, timeAgo } from '../lib/format';
import { bgStatus } from './shared';

const METRIC_LABEL: Record<AnalyticsMetric, string> = {
  page_views: 'Page views',
  sync_runs: 'Sync runs',
  sync_failures: 'Sync failures',
  signals_new: 'New signals',
  terminal_webhooks: 'Terminal webhooks',
  terminal_feed_polls: 'Terminal feed polls',
  api_errors: 'API errors',
  backups_created: 'Backups created',
};

const TODAY_METRICS: AnalyticsMetric[] = ['page_views', 'sync_runs', 'signals_new', 'api_errors'];
const TABLE_METRICS: AnalyticsMetric[] = ['page_views', 'sync_runs', 'signals_new', 'terminal_webhooks', 'api_errors', 'backups_created'];

function fmtCount(n: number | null | undefined): string {
  return Math.max(0, Number(n) || 0).toLocaleString('en-US');
}

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Math.max(0, Number(n));
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

/** Background sync, privacy-friendly usage counters and private R2 backups. */
export function OpsPanel({
  state,
  now,
  busy,
  onAct,
}: {
  state: AppState;
  now: number;
  busy: boolean;
  onAct: (label: string, path: string, body?: unknown, okMsg?: string) => Promise<boolean>;
}) {
  const [copied, setCopied] = useState(false);
  const bg = bgStatus(state.sync.background, now);
  const analytics = state.analytics;
  const backups = state.backups;
  const today = analytics.days[analytics.days.length - 1];
  const schedulerUrl = typeof window !== 'undefined' ? `${window.location.origin}/api/cron` : '/api/cron';

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(schedulerUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* Clipboard can be blocked: the URL is visible as text. */
    }
  };

  return (
    <section className="panel ops-panel" aria-label="Background, analytics and backups">
      <div className="panel-head">
        <h2>Background, analytics &amp; backups</h2>
        <span className="panel-meta">stored in your own site · no third-party tracking</span>
      </div>
      <div className="ops-grid">
        <div className={`ops-card ops-bg ${bg.state}`}>
          <div className="ops-card-head">
            <h3>Background sync</h3>
            <span className={`ops-chip ${bg.state === 'ok' ? 'ok' : bg.state === 'off' || bg.state === 'error' ? 'bad' : 'warn'}`}>{bg.main}</span>
          </div>
          <p className="ops-sub">{bg.sub}</p>
          <p className="fine">
            This site checks signals while the dashboard is open. Freebuff Sites has no timer of its own, so closed-tab checks need a scheduler to call the sync URL with the{' '}
            <code>x-cron-key</code> header. The included GitHub backup workflow calls it every minute (a poll runs when due, default 120s); GitHub pauses schedules after 60 days without repo activity. The key stays in Sites → Secrets and is never shown here.
          </p>
          <label className="ops-url-label" htmlFor="scheduler-url">
            Scheduler URL
          </label>
          <div className="reset-row">
            <input id="scheduler-url" className="input ops-url" readOnly value={schedulerUrl} onFocus={(e) => e.currentTarget.select()} autoComplete="off" spellCheck={false} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={copyUrl}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="ops-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => onAct('bg-run', '/api/background/run', {}, 'Background sync checked')}>
              Run background sync now
            </button>
          </div>
          {state.sync.background.last_error && <div className="ops-err">Last error: {state.sync.background.last_error}</div>}
        </div>

        <div className="ops-card">
          <div className="ops-card-head">
            <h3>Backups</h3>
            <span className={`ops-chip ${backups.available ? 'ok' : 'bad'}`}>{backups.available ? 'R2 connected' : 'R2 not connected'}</span>
          </div>
          {backups.available ? (
            <div className="ops-kv">
              <span>Last backup</span>
              <b>{backups.last_at ? `${timeAgo(backups.last_at, now)} (${fmtTime(backups.last_at)})` : 'none yet'}</b>
              <span>Size</span>
              <b>{fmtBytes(backups.last_bytes)}</b>
              <span>Kept</span>
              <b>
                {backups.count} of {backups.keep} snapshots{backups.last_source ? ` · last ${backups.last_source}` : ''}
              </b>
            </div>
          ) : (
            <p className="fine warn-text">{backups.note}</p>
          )}
          <div className="ops-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !backups.available}
              onClick={() => onAct('backup', '/api/backups', { action: 'create' }, 'Backup saved')}
            >
              Create backup now
            </button>
            {backups.available && backups.last_key && (
              <a className="btn btn-ghost btn-sm" href="/api/backups/latest">
                Download latest
              </a>
            )}
          </div>
          {backups.last_error && <div className="ops-err">Last error: {backups.last_error}</div>}
          {backups.available && <p className="fine">{backups.note}</p>}
        </div>

        <div className="ops-card ops-analytics">
          <div className="ops-card-head">
            <h3>Usage analytics</h3>
            <span className="ops-chip ok">Private · today (UTC)</span>
          </div>
          <div className="ops-metrics">
            {TODAY_METRICS.map((metric) => (
              <div key={metric} className="ops-metric">
                <span>{METRIC_LABEL[metric]}</span>
                <b className="num">{fmtCount(today?.[metric])}</b>
              </div>
            ))}
            <div className="ops-metric">
              <span>Backups · {analytics.days.length} days</span>
              <b className="num">{fmtCount(analytics.totals.backups_created)}</b>
            </div>
          </div>
          <details className="ops-details">
            <summary>Daily counts (last {analytics.days.length} UTC days)</summary>
            <div className="ops-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Day</th>
                    {TABLE_METRICS.map((metric) => (
                      <th key={metric}>{METRIC_LABEL[metric]}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...analytics.days].reverse().map((d) => (
                    <tr key={d.day}>
                      <th scope="row">{d.day}</th>
                      {TABLE_METRICS.map((metric) => (
                        <td key={metric} className="num">
                          {fmtCount(d[metric])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <p className="fine">{analytics.note}</p>
        </div>
      </div>
    </section>
  );
}
