// Owner only: send desk events to other apps (Discord, Slack, HTTPS webhooks).
import { useState, type FormEvent } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { timeAgo } from '../lib/format';
import { TOOL_EVENTS, TOOL_KINDS, type ToolKind } from '../config/tools';
import { Badge, Empty, Section, Switch } from '../components/ui';

const KIND_LABEL: Record<ToolKind, string> = { discord: 'Discord', slack: 'Slack', webhook: 'Webhook' };
const URL_HINT: Record<ToolKind, string> = {
  discord: 'https://discord.com/api/webhooks/...',
  slack: 'https://hooks.slack.com/services/...',
  webhook: 'https://your-app.example/hook',
};

export function ToolsSettings({ state, now, busy, onAct }: { state: AppState; now: number; busy: boolean; onAct: Act }) {
  const allEvents = TOOL_EVENTS.map((e) => e.id);
  const blank = { name: '', kind: 'discord' as ToolKind, url: '', secret: '', events: [...allEvents] as string[] };
  const [f, setF] = useState(blank);
  const [copied, setCopied] = useState<string | null>(null);

  const copy = (text: string, key: string) => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(key);
        window.setTimeout(() => setCopied((p) => (p === key ? null : p)), 2000);
      })
      .catch(() => undefined);
  };
  const toggleEvent = (id: string, on: boolean) => setF((p) => ({ ...p, events: on ? [...new Set([...p.events, id])] : p.events.filter((e) => e !== id) }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const payload = {
      action: 'add',
      name: f.name.trim(),
      kind: f.kind,
      url: f.url.trim(),
      events: f.events,
      ...(f.kind === 'webhook' && f.secret.trim() ? { secret: f.secret.trim() } : {}),
    };
    if (await onAct('add-tool', '/api/tools', payload, `${f.name.trim() || KIND_LABEL[f.kind]} connected. Press Test to check it.`)) setF(blank);
  };

  return (
    <>
      <p className="lede">
        Send desk events to other apps. Connect Discord, Slack or any HTTPS webhook. Inbound calls from memecoin terminals and your own scripts are set up in the Terminals tab. Tool messages follow the owner desk only.
      </p>

      {state.tools.length === 0 ? (
        <Empty title="No tools connected yet">Add Discord, Slack or a webhook below to get your trades and alerts in another app.</Empty>
      ) : (
        <div className="stack">
          {state.tools.map((t) => (
            <div className="card" key={t.id}>
              <header className="card-head">
                <div>
                  <h3>
                    {t.name} <Badge tone="quiet">{KIND_LABEL[t.kind]}</Badge>
                  </h3>
                  <p className="meta">{TOOL_EVENTS.filter((e) => t.events.includes(e.id)).map((e) => e.label).join(' · ')}</p>
                </div>
                <Switch
                  checked={t.enabled}
                  disabled={busy}
                  label={`Send events to ${t.name}`}
                  onChange={(enabled) => onAct('toggle-tool', '/api/tools', { action: 'toggle', id: t.id, enabled }, `${t.name} ${enabled ? 'switched on' : 'switched off'}`)}
                />
              </header>
              <p className="meta" style={{ wordBreak: 'break-all' }}>
                {t.url}
              </p>
              {t.last_at ? (
                <p className={t.last_ok === false ? 'warn' : 'meta'}>
                  Last message {timeAgo(t.last_at, now)} · {t.last_ok === false ? `Failed: ${t.last_error || 'send failed'}` : 'OK'} · {t.sent} sent
                </p>
              ) : (
                <p className="meta">No messages sent yet. Press Test to send one.</p>
              )}
              <div className="actions">
                <button className="btn" disabled={busy} onClick={() => onAct('test-tool', '/api/tools', { action: 'test', id: t.id })}>
                  Test
                </button>
                {t.kind === 'webhook' && t.secret && (
                  <button className="btn" onClick={() => copy(t.secret, `secret-${t.id}`)}>
                    {copied === `secret-${t.id}` ? 'Copied' : 'Copy secret'}
                  </button>
                )}
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remove ${t.name}? It stops getting desk messages.`)) void onAct('remove-tool', '/api/tools', { action: 'remove', id: t.id }, `${t.name} removed`);
                  }}
                >
                  Remove
                </button>
              </div>
              {t.kind === 'webhook' && t.secret && (
                <details className="more">
                  <summary>Signing secret</summary>
                  <p className="note">
                    Sent in the <code>x-signaldeck-secret</code> header. Check it in your receiver before you trust a call.
                  </p>
                  <code style={{ wordBreak: 'break-all' }}>{t.secret}</code>
                </details>
              )}
            </div>
          ))}
        </div>
      )}

      <Section title="Connect a tool">
        <form className="form" onSubmit={submit}>
          <div className="grid">
            <label className="field">
              <span>Name</span>
              <input className="input" value={f.name} maxLength={40} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="My alerts" />
              <small>Shown here only. Empty = the kind name.</small>
            </label>
            <label className="field">
              <span>Tool</span>
              <select
                className="input"
                value={f.kind}
                onChange={(e) => {
                  const kind = e.target.value as ToolKind;
                  setF({ ...f, kind, secret: '' });
                }}
              >
                {TOOL_KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Webhook URL</span>
              <input
                className="input"
                type="url"
                value={f.url}
                onChange={(e) => setF({ ...f, url: e.target.value })}
                placeholder={URL_HINT[f.kind]}
                autoComplete="off"
                spellCheck={false}
              />
              <small>{f.kind === 'discord' ? 'Channel settings → Integrations → Webhooks → Copy Webhook URL.' : f.kind === 'slack' ? 'Slack app → Incoming Webhooks → Add New Webhook.' : 'Your app or script receives a POST with JSON.'}</small>
            </label>
            {f.kind === 'webhook' && (
              <label className="field">
                <span>Signing secret (optional)</span>
                <input className="input" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} placeholder="Empty = make one for me" autoComplete="off" spellCheck={false} />
                <small>Sent as the x-signaldeck-secret header. 16 to 128 letters, digits, dots, dashes or underscores.</small>
              </label>
            )}
          </div>
          <fieldset>
            <legend>Events to send</legend>
            <div className="grid">
              {TOOL_EVENTS.map((e) => (
                <label className="check" key={e.id}>
                  <input type="checkbox" checked={f.events.includes(e.id)} onChange={(ev) => toggleEvent(e.id, ev.target.checked)} />
                  <span>{e.label}</span>
                </label>
              ))}
            </div>
            <small>Choose at least one event. Bot trades open on the owner desk send both a bot trade and a trade opened message.</small>
          </fieldset>
          <button className="btn primary" type="submit" disabled={busy || !f.url.trim() || f.events.length === 0}>
            Add tool
          </button>
        </form>
        <details className="more">
          <summary>What a webhook receives</summary>
          <p className="note">
            A POST request with JSON: <code>{'{ "event": "trade_opened", "at": "...", "desk": "SignalDesk", "text": "...", "data": { ... } }'}</code>
          </p>
          <p className="note">
            The <code>x-signaldeck-event</code> header holds the event name. Discord and Slack get a plain text message.
          </p>
        </details>
      </Section>
    </>
  );
}
