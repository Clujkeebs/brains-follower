import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtTime, timeAgo } from '../lib/format';
import { bgStatus, MODEL_STATUS_LABEL, shortModel } from '../components/shared';
import { Badge, Dot, Facts, Section, type Tone } from '../components/ui';

function fmtBytes(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return 'None';
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Checks per day as bars. Each bar reads out on hover, focus or tap; the table holds the same numbers. */
function CheckBars({ state }: { state: AppState }) {
  const { days } = state.analytics;
  const [at, setAt] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => d.sync_runs));
  const shown = days[at ?? days.length - 1];
  const label = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return (
    <figure className="chart">
      <p className="bars-read">
        <b className="num">{shown.sync_runs.toLocaleString('en-US')}</b> channel checks {at === null || at === days.length - 1 ? 'today' : `on ${label(shown.day)}`}
        {shown.sync_failures > 0 && <span className="down">, {shown.sync_failures} failed</span>}
      </p>
      <div className="bars" onPointerLeave={() => setAt(null)}>
        {days.map((d, i) => (
          <button
            key={d.day}
            type="button"
            className="bar"
            aria-label={`${label(d.day)}: ${d.sync_runs} checks, ${d.sync_failures} failed`}
            onPointerEnter={() => setAt(i)}
            onFocus={() => setAt(i)}
            onBlur={() => setAt(null)}
          >
            <i style={{ height: d.sync_runs > 0 ? `${Math.max(3, (d.sync_runs / max) * 100)}%` : 0 }} />
          </button>
        ))}
      </div>
      <figcaption>
        <span>{label(days[0].day)}</span>
        <span>Today (UTC)</span>
      </figcaption>
      <details className="more">
        <summary>Show daily numbers</summary>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                {['Day', 'Checks', 'Failed', 'Signals', 'Page views', 'Errors', 'Backups'].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((d) => (
                <tr key={d.day}>
                  <td>{label(d.day)}</td>
                  {[d.sync_runs, d.sync_failures, d.signals_new, d.page_views, d.api_errors, d.backups_created].map((n, i) => (
                    <td key={i} className="num">
                      {n.toLocaleString('en-US')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

export function SystemView({ state, now, busy, onAct, go }: { state: AppState; now: number; busy: boolean; onAct: Act; go: (to: string) => void }) {
  const { sync, backups, ai } = state;
  const bg = bgStatus(sync.background, now);
  const bgTone: Tone = bg.state === 'ok' ? 'up' : bg.state === 'error' || bg.state === 'off' ? 'down' : 'warn';
  const [copied, setCopied] = useState(false);
  const url = `${window.location.origin}/api/cron`;
  const problems = [
    sync.last_poll_error && `Reading signals: ${sync.last_poll_error}`,
    sync.background.last_error && `Round-the-clock checks: ${sync.background.last_error}`,
    sync.last_position_check_error && `Checking prices: ${sync.last_position_check_error}`,
    backups.last_error && `Backup: ${backups.last_error}`,
    ...state.channels.filter((c) => c.enabled && c.last_watch_error).map((c) => `Watching @${c.handle} for deleted posts: ${c.last_watch_error}`),
  ].filter((x): x is string => !!x);

  return (
    <div className="reading">
      <h1>System</h1>
      {problems.length === 0 ? (
        <p className="lede with-dot">
          <Dot tone={bgTone} /> {bg.state === 'ok' ? 'Everything is working.' : `Round-the-clock checks: ${bg.main.toLowerCase()}. ${bg.sub}.`}
        </p>
      ) : (
        <div className="notice down" role="alert">
          <b>{problems.length === 1 ? 'One problem needs attention' : `${problems.length} problems need attention`}</b>
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      <Section
        title="Round-the-clock checks"
        aside={
          <span className="with-dot">
            <Dot tone={bgTone} /> {bg.main}
          </span>
        }
      >
        <CheckBars state={state} />
        <Facts
          rows={[
            ['Last check', sync.background.last_ping_at ? timeAgo(sync.background.last_ping_at, now) : 'Never'],
            ['Channels read', timeAgo(sync.last_poll_at, now)],
            ['Reads every', `${sync.poll_interval_sec} seconds`],
            ['Prices checked', state.positions.length > 0 ? timeAgo(sync.last_position_check_at, now) : 'No open trades'],
          ]}
        />
        <div className="actions">
          <button className="btn" disabled={busy} onClick={() => onAct('bg-run', '/api/background/run', {}, 'Check finished')}>
            Run a check now
          </button>
        </div>
        <details className="more">
          <summary>How checks run when this page is closed</summary>
          <p className="note">
            A scheduler calls the address below about once a minute. Your GitHub repository does this now. GitHub sometimes starts late, and it stops after 60 days without a change to the repository. For stricter timing, add a second scheduler such as
            cron-job.org. It must send your scheduler key in the <code>x-cron-key</code> header.
          </p>
          <div className="input-row">
            <input className="input" readOnly value={url} aria-label="Scheduler address" onFocus={(e) => e.currentTarget.select()} />
            <button
              className="btn"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(url);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 2000);
                } catch {
                  /* Clipboard can be blocked. The address can be selected by hand. */
                }
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </details>
      </Section>

      <Section title="Sources">
        <ul className="rows">
          {state.channels.map((c) => (
            <li key={c.handle}>
              <Dot tone={!c.enabled ? 'quiet' : c.last_poll_ok === false ? 'down' : 'up'} />
              <div>
                <b>@{c.handle}</b>
                <span className="meta">
                  {!c.enabled ? 'Switched off' : c.last_poll_ok === false ? c.last_poll_error : `Read ${timeAgo(c.last_poll_at, now)}`} · {c.signal_count} posts
                  {c.deleted_count > 0 && `, ${c.deleted_count} later deleted`}
                  {c.edited_count > 0 && `, ${c.edited_count} ${c.edited_count === 1 ? 'edit' : 'edits'}`}
                </span>
              </div>
            </li>
          ))}
          {state.terminals.map((t) => (
            <li key={t.id}>
              <Dot tone={!t.enabled ? 'quiet' : t.last_webhook_ok === false || t.last_poll_ok === false ? 'down' : 'up'} />
              <div>
                <b>{t.name}</b>
                <span className="meta">
                  {!t.enabled ? 'Switched off' : t.last_webhook_error || t.last_poll_error || (t.last_event_at ? `Last call ${timeAgo(t.last_event_at, now)}` : 'No calls yet')} · {t.signal_count} calls
                </span>
              </div>
            </li>
          ))}
        </ul>
        <button className="text-btn" onClick={() => go('settings/channels')}>
          Add or change sources
        </button>
      </Section>

      <Section title="AI models">
        <p className="lede">The desk asks the first model that is available. If none answers, it opens no trade.</p>
        <ul className="rows">
          {ai.models.map((m) => (
            <li key={`${m.provider}-${m.name}`}>
              <Dot tone={m.status === 'active' || m.status === 'ready' ? 'up' : m.status === 'cooldown' ? 'warn' : 'quiet'} />
              <div>
                <b>{m.name}</b>
                <span className="meta">
                  {m.model ? shortModel(m.model) : 'No model set'}
                  {m.vision ? ' · reads images' : ''}
                  {m.keyEnv && m.status !== 'active' && m.status !== 'ready' && !m.keySet ? ` · add ${m.keyEnv} to use it` : ''}
                </span>
              </div>
              <Badge tone={m.status === 'active' ? 'up' : m.status === 'cooldown' ? 'warn' : 'quiet'}>{MODEL_STATUS_LABEL[m.status]}</Badge>
            </li>
          ))}
        </ul>
        {!ai.ready && <p className="warn">{ai.note}</p>}
      </Section>

      <Section title="Backups">
        {backups.available ? (
          <>
            <Facts
              rows={[
                ['Last backup', backups.last_at ? `${timeAgo(backups.last_at, now)}, ${fmtTime(backups.last_at)}` : 'None yet'],
                ['Size', fmtBytes(backups.last_bytes)],
                ['Saved', `${backups.count} of ${backups.keep}`],
              ]}
            />
            <p className="meta">Made once a day by itself. The oldest is removed when {backups.keep} are saved.</p>
          </>
        ) : (
          <p className="warn">{backups.note}</p>
        )}
        <div className="actions">
          <button className="btn" disabled={busy || !backups.available} onClick={() => onAct('backup', '/api/backups', { action: 'create' }, 'Backup saved')}>
            Back up now
          </button>
          {backups.available && backups.last_key && (
            <a className="btn" href="/api/backups/latest">
              Download latest
            </a>
          )}
        </div>
      </Section>
    </div>
  );
}
