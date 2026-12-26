import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentMessage, AgentRun, AgentStep, AppState, Automation } from '../lib/types';
import { api, type Act, type ApiError } from '../lib/api';
import { AUTOMATION_PRESETS, scheduleText } from '../config/automations';
import { AutomationDialog, type AutomationForm } from '../components/AutomationDialog';
import { Section, Switch } from '../components/ui';
import { timeAgo } from '../lib/format';

const IDEAS = ['How is my account doing?', 'Review my open trades', 'Why was the last signal skipped?', 'How is Bitcoin today?', 'Make my trades safer', 'Set up a morning briefing'];
/** Tools that change the desk. Used only to word the step list (did / checked). */
const CHANGE_TOOLS = new Set([
  'close_trade',
  'move_stop',
  'open_trade',
  'place_limit_order',
  'cancel_order',
  'follow_signal',
  'ignore_signal',
  'update_settings',
  'set_practice_balance',
  'add_price_alert',
  'remove_price_alert',
  'create_automation',
  'update_automation',
  'delete_automation',
]);

function timeUntil(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'soon';
  const m = Math.max(0, Math.round((t - now) / 60000));
  if (m <= 1) return 'in 1m';
  if (m < 60) return `in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

const statusWord = (s: string | null) => (s === 'error' ? 'failed' : s === 'skipped' ? 'skipped' : s === 'ok' ? 'ok' : '');

/** The tools one agent reply (or run) used, with what each returned. */
function StepList({ steps }: { steps: AgentStep[] }) {
  const did = steps.some((s) => s.ok && CHANGE_TOOLS.has(s.tool));
  return (
    <div className="agent-steps-box">
      <p className="agent-steps-title">{did ? 'What the agent did' : 'What the agent checked'}</p>
      <ul className="agent-steps">
        {steps.map((s, i) => (
          <li key={i} className={s.ok ? 'ok' : 'fail'}>
            <span aria-hidden="true">{s.ok ? '✓' : '✗'}</span>
            <span>
              <b>{s.label}</b>
              {s.detail ? ` — ${s.detail}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AgentView({ state, busy, onAct, refresh, go }: { state: AppState; busy: boolean; onAct: Act; refresh: () => Promise<void>; go?: (to: string) => void }) {
  const live = state.settings.mode === 'live';
  const venue = state.exchange.name;
  const me = state.viewer;
  const member = me.role === 'member';
  const openKeys = () => {
    if (go) go('settings/keys');
    else window.location.hash = '#/settings/keys';
  };
  const [messages, setMessages] = useState<AgentMessage[] | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autos, setAutos] = useState<Automation[] | null>(null);
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [working, setWorking] = useState<number | null>(null);
  const [dialog, setDialog] = useState<{ initial: Automation | null; presetKey: string | null } | null>(null);
  const end = useRef<HTMLDivElement>(null);
  /** How many messages the screen already shows; used to scroll only for new ones. */
  const lastCount = useRef(0);

  const agentOn = state.agent;

  const loadAutomations = useCallback(async () => {
    try {
      const r = await api<{ automations: Automation[]; runs: AgentRun[] }>('/api/automations');
      setAutos(r.automations);
      setRuns(r.runs);
      setAutoError(null);
    } catch (e) {
      setAutos([]);
      setAutoError((e as ApiError).message);
    }
  }, []);

  useEffect(() => {
    if (!agentOn) return;
    let gone = false;
    api<{ messages: AgentMessage[]; left: number }>('/api/agent')
      .then((r) => {
        if (gone) return;
        // An old chat loads in place: do not jump past the agent header and automations.
        lastCount.current = r.messages.length;
        setMessages(r.messages);
        setLeft(r.left);
      })
      .catch((e: ApiError) => {
        if (gone) return;
        setMessages([]);
        setError(`Your earlier messages did not load. ${e.message}`);
      });
    void loadAutomations();
    return () => {
      gone = true;
    };
  }, [agentOn, loadAutomations]);

  const count = messages?.length ?? 0;
  // Scroll the chat into view only while the agent works, or when a new reply arrives.
  useEffect(() => {
    if (asking) {
      end.current?.scrollIntoView({ block: 'end' });
      return;
    }
    if (count > lastCount.current) {
      lastCount.current = count;
      end.current?.scrollIntoView({ block: 'end' });
    } else if (count < lastCount.current) {
      lastCount.current = count;
    }
  }, [count, asking]);

  const ask = async (question: string) => {
    const message = question.trim();
    if (!message || asking) return;
    setAsking(message);
    setText('');
    setError(null);
    try {
      const r = await api<{ messages: AgentMessage[]; left: number; changed?: number }>('/api/agent', { method: 'POST', body: { message } });
      setMessages((m) => [...(m ?? []), ...r.messages]);
      setLeft(r.left);
      // The agent changed the desk: bring the dashboard numbers and automations up to date.
      if (r.changed && r.changed > 0) await Promise.all([loadAutomations(), refresh()]);
    } catch (e) {
      const err = e as ApiError;
      setError(err.locked ? 'Your sign-in ended. Reload the page to sign in again.' : err.message);
      setText(message);
    } finally {
      setAsking(null);
    }
  };

  const clear = async () => {
    if (!window.confirm('Clear this chat? You cannot undo this.')) return;
    try {
      await api('/api/agent', { method: 'POST', body: { action: 'clear' } });
      lastCount.current = 0;
      setMessages([]);
      setError(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
  };

  const toggle = async (a: Automation) => {
    if (working !== null) return;
    setWorking(a.id);
    const ok = await onAct('automation', '/api/automations', { action: 'update', id: a.id, enabled: !a.enabled }, `"${a.name}" ${a.enabled ? 'switched off' : 'switched on'}`);
    if (ok) await loadAutomations();
    setWorking(null);
  };

  const runNow = async (a: Automation) => {
    if (working !== null) return;
    setWorking(a.id);
    await onAct('automation', '/api/automations', { action: 'run', id: a.id });
    await loadAutomations();
    setWorking(null);
  };

  const remove = async (a: Automation) => {
    if (working !== null) return;
    if (!window.confirm(`Delete "${a.name}"? Its past runs stay in the list.`)) return;
    setWorking(a.id);
    const ok = await onAct('automation', '/api/automations', { action: 'delete', id: a.id }, `Automation "${a.name}" deleted`);
    if (ok) await loadAutomations();
    setWorking(null);
  };

  const saveAutomation = async (form: AutomationForm): Promise<boolean> => {
    const editing = dialog?.initial ?? null;
    const payload = editing ? { action: 'update', id: editing.id, ...form } : { action: 'create', ...form };
    const ok = await onAct('automation', '/api/automations', payload, editing ? `Automation "${form.name}" saved` : `Automation "${form.name}" added`);
    if (ok) {
      await loadAutomations();
      setDialog(null);
    }
    return ok;
  };

  if (!agentOn) {
    return (
      <div className="reading">
        <h1>Agent</h1>
        <p className="lede">The owner of this site has switched the agent off.</p>
      </div>
    );
  }

  return (
    <div className="agent">
      <header className="agent-head">
        <div>
          <h1>Agent</h1>
          <p className="lede">
            {live
              ? `It works on your desk with real tools. Real money is on: any trade, limit order or change it makes is a real ${venue} order on ${member ? 'your own account' : `your ${venue} account`}.`
              : 'It works on your desk with real tools: it reads your trades, signals, alerts and automations, and can open trades, place limit orders, move stops and change settings for you, step by step.'}
          </p>
        </div>
        <dl className="agent-id" aria-label="Who this agent is and who it works for">
          <div>
            <dt>Agent</dt>
            <dd>SignalDesk Agent</dd>
          </div>
          <div>
            <dt>Works for</dt>
            <dd>{me.role === 'owner' ? 'Owner' : `${me.name} · Member`}</dd>
          </div>
          <div>
            <dt>Desk</dt>
            <dd>{live ? 'Real money · can make changes' : 'Practice money · can make changes'}</dd>
          </div>
        </dl>
      </header>

      {!state.ai.ready && (
        <div className="notice warn" role="status">
          <p>
            <b>{member ? 'Add your own AI key first.' : 'No AI model is answering.'}</b>{' '}
            {member ? 'Your agent and automations use your own AI key. It is stored encrypted and never shown again.' : 'Check the models and key secrets in Settings → AI models.'}
          </p>
          <button className="btn" type="button" onClick={() => (member ? openKeys() : go?.('settings/ai'))}>
            {member ? 'Open My keys' : 'Open AI models'}
          </button>
        </div>
      )}

      <Section
        title="Automations"
        aside={
          <button className="btn" type="button" disabled={busy || autos === null} onClick={() => setDialog({ initial: null, presetKey: null })}>
            New automation
          </button>
        }
      >
        <p className="meta agent-note">The agent works while you are away. Automations run with the background check (about every minute) and show what happened here.</p>
        {autoError && (
          <p className="error-text" role="alert">
            {autoError}
          </p>
        )}
        {autos === null ? (
          <p className="meta">Loading automations…</p>
        ) : autos.length === 0 ? (
          <div className="auto-empty">
            <p>No automations yet. Add a ready-made one, or make your own.</p>
            <div className="presets auto-presets">
              {AUTOMATION_PRESETS.map((p) => (
                <button key={p.key} type="button" className="preset auto-preset" onClick={() => setDialog({ initial: null, presetKey: p.key })}>
                  <b>{p.name}</b>
                  <span>{p.text}</span>
                  <i>{scheduleText(p)}</i>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="auto-list">
            {autos.map((a) => (
              <article key={a.id} className={`auto-card ${a.enabled ? '' : 'off'}`}>
                <div className="auto-top">
                  <div>
                    <h3>{a.name}</h3>
                    <p className="auto-when">
                      <span>{scheduleText(a)}</span>
                      {a.allow_changes ? (
                        <span className="badge warn">{live ? 'can make changes · real money' : 'can make changes'}</span>
                      ) : (
                        <span className="badge quiet">read only</span>
                      )}
                    </p>
                  </div>
                  <Switch checked={a.enabled} disabled={busy || working === a.id} label={`${a.name}: on or off`} onChange={() => void toggle(a)} />
                </div>
                <p className="auto-text">{a.instruction}</p>
                <div className="auto-foot">
                  <p className="meta">
                    {a.enabled ? `Next run: ${timeUntil(a.next_run_at)}` : 'Switched off'}
                    {a.last_run_at ? ` · Last run: ${timeAgo(a.last_run_at)}, ${statusWord(a.last_status)}` : ' · Not run yet'}
                  </p>
                  <div className="auto-actions">
                    <button className="btn" type="button" disabled={busy || working === a.id} onClick={() => void runNow(a)}>
                      {working === a.id ? 'Working…' : 'Run now'}
                    </button>
                    <button className="btn" type="button" disabled={busy || working === a.id} onClick={() => setDialog({ initial: a, presetKey: null })}>
                      Edit
                    </button>
                    <button className="btn" type="button" disabled={busy || working === a.id} onClick={() => void remove(a)}>
                      Delete
                    </button>
                  </div>
                </div>
                {a.last_run_at && a.last_summary && (
                  <p className="auto-last">
                    <b>Last result:</b> {a.last_summary}
                  </p>
                )}
              </article>
            ))}
          </div>
        )}

        {runs.length > 0 && (
          <div className="agent-runs">
            <h3>Recent runs</h3>
            <ul className="run-list">
              {runs.slice(0, 6).map((r) => (
                <li key={r.id} className={`run ${r.status}`}>
                  <div className="run-head">
                    <b>{r.title}</b>
                    <span className="meta">
                      {statusWord(r.status)} · {timeAgo(r.created_at)}
                    </span>
                  </div>
                  <p className="run-text">{r.summary}</p>
                  {r.steps.length > 0 && (
                    <details>
                      <summary>
                        {r.steps.length} step{r.steps.length === 1 ? '' : 's'}
                      </summary>
                      <StepList steps={r.steps} />
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <Section
        title="Work with your agent"
        aside={
          count > 0 ? (
            <button className="text-btn" type="button" disabled={asking !== null} onClick={() => void clear()}>
              Clear chat
            </button>
          ) : undefined
        }
      >
        <div className="chat">
          <div className="chat-log" role="log" aria-label="Chat with the agent" aria-live="polite" aria-busy={asking !== null}>
            {messages?.map((m, i) =>
              m.role === 'user' ? (
                <p key={`${m.at}-${i}`} className="bubble user">
                  <span className="sr-only">You: </span>
                  {m.text}
                </p>
              ) : (
                <div key={`${m.at}-${i}`} className="agent-reply">
                  <p className="bubble agent">
                    <span className="sr-only">Agent: </span>
                    {m.text}
                  </p>
                  {m.steps && m.steps.length > 0 && <StepList steps={m.steps} />}
                </div>
              ),
            )}
            {asking && (
              <>
                <p className="bubble user">{asking}</p>
                <p className="bubble agent waiting">Using your desk tools…</p>
              </>
            )}
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
          </div>

          {messages !== null && count === 0 && !asking && (
            <div className="ideas" aria-label="Tasks to try">
              {IDEAS.map((q) => (
                <button key={q} className="btn" type="button" onClick={() => void ask(q)}>
                  {q}
                </button>
              ))}
            </div>
          )}

          <form
            className="chat-form"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void ask(text);
            }}
          >
            <div className="input-row">
              <label className="sr-only" htmlFor="ask">
                Message your agent
              </label>
              <input id="ask" className="input" value={text} maxLength={500} autoComplete="off" placeholder="Ask or tell your agent what to do" onChange={(e) => setText(e.target.value)} />
              <button className="btn primary" type="submit" disabled={asking !== null || !text.trim()}>
                Send
              </button>
            </div>
            <p className="meta">
              {left !== null && `${left} question${left === 1 ? '' : 's'} left today. `}
              Your message, desk facts and tool results go to an AI service. It can be wrong, and this is not financial advice.
            </p>
          </form>
          <div ref={end} className="chat-end" />
        </div>
      </Section>

      {dialog && <AutomationDialog initial={dialog.initial} presetKey={dialog.presetKey} live={live} exchangeName={venue} busy={busy} onSave={saveAutomation} onClose={() => setDialog(null)} />}
    </div>
  );
}
