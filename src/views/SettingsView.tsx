import { useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { loadTheme, saveTheme, type ThemeChoice } from '../lib/theme';
import { fmtTime, fmtUsd, timeAgo } from '../lib/format';
import { bgStatus, MODEL_STATUS_LABEL, shortModel } from '../components/shared';
import { Badge, Dot, Empty, Section, Switch } from '../components/ui';
import { PeopleSettings } from './PeopleSettings';
import { matchPreset, toDraft, TradingSettings, type Draft } from './TradingSettings';

const TABS = [
  ['trading', 'Trading'],
  ['channels', 'Channels'],
  ['terminals', 'Terminals'],
  ['ai', 'AI models'],
  ['people', 'People'],
  ['live', 'Go live'],
  ['desk', 'This desk'],
] as const;
/** Everything else belongs to the owner. The server refuses it for members too. */
const MEMBER_TABS = ['trading', 'desk'];
export type SettingsTab = (typeof TABS)[number][0];

interface TabProps {
  state: AppState;
  now: number;
  busy: boolean;
  onAct: Act;
}

function useCopy(): [string | null, (text: string, key: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  return [
    copied,
    (text, key) => {
      navigator.clipboard
        ?.writeText(text)
        .then(() => {
          setCopied(key);
          window.setTimeout(() => setCopied((p) => (p === key ? null : p)), 2000);
        })
        .catch(() => undefined);
    },
  ];
}

function ChannelSettings({ state, now, busy, onAct }: TabProps) {
  const [handle, setHandle] = useState('');
  return (
    <>
      <p className="lede">The desk reads public Telegram channels. It cannot read private groups, and it never posts.</p>
      <form
        className="input-row"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await onAct('add-channel', '/api/channels', { action: 'add', handle, name: '' }, 'Channel added. Its old posts load as history.')) setHandle('');
        }}
      >
        <input className="input" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@channel or t.me link" aria-label="Telegram channel to add" />
        <button className="btn primary" type="submit" disabled={busy || !handle.trim()}>
          Add
        </button>
      </form>
      {state.channels.length === 0 ? (
        <Empty title="No channels yet">Add the one you follow to start reading signals.</Empty>
      ) : (
        <ul className="rows">
          {state.channels.map((c) => (
            <li key={c.handle}>
              <Switch
                checked={c.enabled}
                disabled={busy}
                label={`Read @${c.handle}`}
                onChange={(enabled) => onAct('toggle-channel', '/api/channels', { action: 'toggle', handle: c.handle, enabled }, enabled ? `Reading @${c.handle}` : `Stopped reading @${c.handle}`)}
              />
              <div>
                <b>@{c.handle}</b>
                <span className="meta">
                  {c.signal_count} posts · {c.last_poll_at ? `read ${timeAgo(c.last_poll_at, now)}` : 'not read yet'}
                </span>
              </div>
              <button
                className="text-btn"
                disabled={busy}
                aria-label={`Remove @${c.handle}`}
                onClick={() => {
                  if (window.confirm(`Stop following @${c.handle}? Its saved posts and trades stay.`)) void onAct('remove-channel', '/api/channels', { action: 'remove', handle: c.handle }, `@${c.handle} removed`);
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function TerminalSettings({ state, busy, onAct }: TabProps) {
  const blank = { name: '', feedUrl: '', keyEnv: '', secret: '' };
  const [f, setF] = useState(blank);
  const [copied, copy] = useCopy();
  const url = `${window.location.origin}/api/terminal/webhook`;
  return (
    <>
      <p className="lede">
        Take calls from a memecoin terminal or your own script, such as GMGN, Axiom, Photon or BullX. The desk can only buy coins that Kraken lists. It shows the rest and skips them.
      </p>
      <div className="notice warn">
        <p>Never enter a wallet seed phrase or private key here. The desk does not need one.</p>
      </div>
      {state.terminals.map((t) => (
        <div className="card" key={t.id}>
          <header className="card-head">
            <div>
              <h3>{t.name}</h3>
              <p className="meta">
                {t.signal_count} calls · {t.feedUrl ? 'webhook and feed' : 'webhook'}
              </p>
            </div>
            <Switch
              checked={t.enabled}
              disabled={busy}
              label={`Accept calls from ${t.name}`}
              onChange={(enabled) => onAct('toggle-terminal', '/api/terminals', { action: 'toggle', id: t.id, enabled }, `${t.name} ${enabled ? 'switched on' : 'switched off'}`)}
            />
          </header>
          {(t.last_webhook_error || t.last_poll_error) && <p className="warn">{t.last_webhook_error || t.last_poll_error}</p>}
          {t.keyEnv && !t.keySet && <p className="warn">Add {t.keyEnv} in Sites, Secrets to read the feed.</p>}
          <div className="actions">
            <button className="btn" onClick={() => copy(url, 'url')}>
              {copied === 'url' ? 'Copied' : 'Copy webhook address'}
            </button>
            <button className="btn" onClick={() => copy(t.webhookSecret, t.id)}>
              {copied === t.id ? 'Copied' : 'Copy secret'}
            </button>
            <button className="btn" disabled={busy} onClick={() => onAct('test-terminal', '/api/terminals', { action: 'test', id: t.id })}>
              Test
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Remove ${t.name}? Its saved calls stay, but its secret stops working.`)) void onAct('remove-terminal', '/api/terminals', { action: 'remove', id: t.id }, `${t.name} removed`);
              }}
            >
              Remove
            </button>
          </div>
        </div>
      ))}
      <Section title="Connect a terminal">
        <form
          className="form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await onAct('add-terminal', '/api/terminals', { action: 'add', ...f, enabled: true }, `${f.name.trim()} connected`)) setF(blank);
          }}
        >
          <label className="field">
            <span>Name</span>
            <input className="input" value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="GMGN calls" />
            <small>Use an existing name to update that terminal.</small>
          </label>
          <details className="more">
            <summary>Feed address and custom secret</summary>
            <label className="field">
              <span>JSON feed address</span>
              <input className="input" type="url" value={f.feedUrl} onChange={(e) => setF({ ...f, feedUrl: e.target.value })} placeholder="https://example.com/signals" />
              <small>Read at every channel check. Leave empty to use only the webhook.</small>
            </label>
            <label className="field">
              <span>Name of the feed key secret</span>
              <input className="input" value={f.keyEnv} onChange={(e) => setF({ ...f, keyEnv: e.target.value })} placeholder="TERMINAL_API_KEY" />
              <small>Only the name. Save the key itself in Sites, Secrets.</small>
            </label>
            <label className="field">
              <span>Webhook secret</span>
              <input className="input" value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} autoComplete="off" spellCheck={false} />
              <small>Leave empty and the desk makes a strong one.</small>
            </label>
          </details>
          <button className="btn primary" type="submit" disabled={busy || !f.name.trim()}>
            Connect
          </button>
        </form>
        <details className="more">
          <summary>What to send to the webhook</summary>
          <p className="note">
            Send a POST request to <code>{url}</code> with your secret in the <code>x-terminal-secret</code> header.
          </p>
          <pre>{`{
  "symbol": "BTC",
  "side": "buy",
  "entry": 68000,
  "stopLoss": 66000,
  "takeProfits": [70000, 72000]
}`}</pre>
          <p className="note">Calls older than 15 minutes are saved but not traded.</p>
        </details>
      </Section>
    </>
  );
}

function AiSettings({ state, busy, onAct }: TabProps) {
  const blank = { name: '', baseUrl: '', model: '', keyEnv: '', vision: false };
  const [f, setF] = useState(blank);
  return (
    <>
      <p className="lede">Free models work without a key. The desk tries the list from the top and uses the first one that answers. The AI decides to buy or skip. It cannot change your stop, targets or trade size.</p>
      <ul className="rows">
        {state.ai.models.map((m) => (
          <li key={`${m.provider}-${m.name}`}>
            <Dot tone={m.status === 'active' || m.status === 'ready' ? 'up' : m.status === 'cooldown' ? 'warn' : 'quiet'} />
            <div>
              <b>{m.name}</b>
              <span className="meta">
                {m.model ? shortModel(m.model) : 'No model set'}
                {m.keyEnv && m.status !== 'active' && m.status !== 'ready' && !m.keySet ? ` · add ${m.keyEnv} in Sites, Secrets` : ''}
              </span>
            </div>
            {m.custom ? (
              <button className="text-btn" disabled={busy} aria-label={`Remove ${m.name}`} onClick={() => onAct('remove-model', '/api/ai/models', { action: 'remove', name: m.name }, `${m.name} removed`)}>
                Remove
              </button>
            ) : (
              <Badge tone={m.status === 'active' ? 'up' : 'quiet'}>{MODEL_STATUS_LABEL[m.status]}</Badge>
            )}
          </li>
        ))}
      </ul>
      <Section title="Add your own model">
        <form
          className="form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await onAct('add-model', '/api/ai/models', { action: 'add', ...f }, `${f.name.trim()} added. It is now asked first.`)) setF(blank);
          }}
        >
          <div className="grid">
            <label className="field">
              <span>Name</span>
              <input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="My model" />
            </label>
            <label className="field">
              <span>Model id</span>
              <input className="input" value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} placeholder="llama3.1" />
            </label>
            <label className="field">
              <span>Address</span>
              <input className="input" value={f.baseUrl} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} placeholder="https://api.example.com/v1" />
              <small>Any OpenAI-compatible service. This site must be able to reach it.</small>
            </label>
            <label className="field">
              <span>Name of the key secret</span>
              <input className="input" value={f.keyEnv} onChange={(e) => setF({ ...f, keyEnv: e.target.value })} placeholder="MY_MODEL_API_KEY" />
              <small>Only the name. Save the key itself in Sites, Secrets.</small>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={f.vision} onChange={(e) => setF({ ...f, vision: e.target.checked })} />
            <span>This model can read images</span>
          </label>
          <button className="btn primary" type="submit" disabled={busy || !f.name.trim() || !f.baseUrl.trim() || !f.model.trim()}>
            Add model
          </button>
        </form>
      </Section>
    </>
  );
}

function LiveSettings({ state, now, busy, onAct, go }: TabProps & { go: (to: string) => void }) {
  const [confirmed, setConfirmed] = useState(false);
  const { exchange, stats, settings } = state;
  const live = settings.mode === 'live';
  const bg = bgStatus(state.sync.background, now);
  const allIn = matchPreset(toDraft(settings)) === 'All in';
  const steps: Array<{ ok: boolean; title: string; text: string; to?: [string, string] }> = [
    {
      ok: exchange.configured,
      title: 'Connect Kraken',
      text: exchange.configured
        ? 'Your API key is saved.'
        : 'Make a Kraken API key that can query funds and create orders, but not withdraw. Save it in Freebuff under Sites, Secrets as KRAKEN_API_KEY and KRAKEN_API_SECRET, then deploy again.',
    },
    { ok: exchange.cash !== null, title: 'See your balance', text: exchange.cash ? `${fmtUsd(exchange.cash.total)} is free to trade.` : exchange.cashError || 'Your cash shows here once Kraken is connected.' },
    { ok: state.ai.ready, title: 'AI is answering', text: state.ai.ready ? `Using ${shortModel(state.ai.model)}.` : state.ai.note },
    { ok: bg.state === 'ok', title: 'Round-the-clock checks', text: bg.state === 'ok' ? 'Running, even with this page closed.' : `${bg.main}. Without them, stops are only checked while this page is open.`, to: ['System', 'system'] },
    { ok: !allIn, title: 'Set your limits', text: allIn ? 'One trade can use all your cash, with no limits.' : 'You have set your own risk limits.', to: ['Change risk', 'settings/trading'] },
    {
      ok: live || stats.closedTrades >= 20,
      title: 'See it work on paper',
      text: live ? 'Paper results are kept separately.' : `${stats.closedTrades} paper trade${stats.closedTrades === 1 ? '' : 's'} finished. About 20 gives a first idea of whether this channel makes money.`,
    },
  ];
  const canEnable = exchange.configured && state.liveAvailable;
  return (
    <>
      <p className="lede">{live ? 'The desk is trading with real money.' : 'The desk is on paper. Work through this list before you use real money.'}</p>
      <ol className="steps">
        {steps.map((s) => (
          <li key={s.title} className={s.ok ? 'ok' : ''}>
            <b>
              {s.title}
              <span className="sr-only">{s.ok ? ' (done)' : ' (not done)'}</span>
            </b>
            <p>{s.text}</p>
            {s.to && !s.ok && (
              <button className="text-btn" onClick={() => go(s.to![1])}>
                {s.to[0]}
              </button>
            )}
          </li>
        ))}
      </ol>
      <div className="notice warn">
        <p>
          <b>Know the risks.</b> {state.liveLog.length === 0 ? 'This desk has not placed a real Kraken order yet. ' : ''}It sells at a stop only when a check runs, so a late check can lose more than planned. Only use money you can afford to lose.
        </p>
      </div>
      {live ? (
        <button className="btn danger" disabled={busy} onClick={() => onAct('disableLive', '/api/live/disable', {}, 'Back on paper. No new real orders.')}>
          Switch to paper
        </button>
      ) : (
        <>
          <label className="check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>My Kraken key cannot withdraw money</span>
          </label>
          <button
            className="btn danger"
            disabled={busy || !confirmed || !canEnable}
            onClick={async () => {
              if (!window.confirm(`Trade with real money? New signals the AI approves will each buy with ${settings.position_size_pct}% of your free Kraken cash, without asking you.`)) return;
              if (await onAct('enableLive', '/api/live/enable', { confirmTradeOnly: true }, 'Live trading is on')) setConfirmed(false);
            }}
          >
            Start live trading
          </button>
          {!canEnable && <p className="meta">{exchange.configured ? 'Set the OWNER_TOKEN password secret first.' : 'Connect Kraken first.'}</p>}
        </>
      )}
      {state.liveLog.length > 0 && (
        <Section title="Kraken activity">
          <ul className="log">
            {state.liveLog.map((l) => (
              <li key={l.id}>
                <time>{fmtTime(l.ts)}</time>
                <span className={l.ok ? '' : 'down'}>
                  {l.ok ? '' : 'Failed: '}
                  {l.action}. {l.detail}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

function DeskSettings({ state, busy, onAct, onLock }: TabProps & { onLock: () => void }) {
  const [theme, setTheme] = useState<ThemeChoice>(loadTheme);
  const [reset, setReset] = useState('');
  const [remove, setRemove] = useState('');
  const member = state.viewer.role === 'member';
  return (
    <>
      <Section title="Appearance">
        <div className="tabs" role="group" aria-label="Appearance">
          {(
            [
              ['dark', 'Dark'],
              ['light', 'Light'],
              ['auto', 'Match device'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              className="tab"
              aria-pressed={theme === key}
              onClick={() => {
                setTheme(key);
                saveTheme(key);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </Section>
      <Section title={member ? 'Your account' : 'Lock'}>
        {member ? (
          <>
            <p className="lede">Signed in as {state.viewer.name}. Your trades keep being checked while you are signed out.</p>
            <button className="btn" onClick={onLock}>
              Sign out
            </button>
          </>
        ) : state.liveAvailable ? (
          <>
            <p className="lede">Locking asks for the password again on this device.</p>
            <button className="btn" onClick={onLock}>
              Lock this device
            </button>
          </>
        ) : (
          <p className="warn">No password is set. Add the OWNER_TOKEN secret in Sites, Secrets.</p>
        )}
      </Section>
      <Section title={member ? 'Start over' : 'Start paper trading over'}>
        <p className="lede">Deletes every {member ? 'practice' : 'paper'} trade and its history. Signals and settings stay. You cannot undo this.</p>
        <form
          className="input-row"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await onAct('reset', '/api/paper/reset', { confirm: 'RESET' }, 'Paper account reset')) setReset('');
          }}
        >
          <input className="input" value={reset} onChange={(e) => setReset(e.target.value)} placeholder="Type RESET" aria-label="Type RESET to confirm" autoComplete="off" />
          <button className="btn danger" type="submit" disabled={busy || reset !== 'RESET' || state.settings.mode === 'live'}>
            Delete {member ? 'my' : 'paper'} trades
          </button>
        </form>
      </Section>
      {member && (
        <Section title="Delete my account">
          <p className="lede">Removes your name, settings and trades from this site at once. The owner's daily backups can keep a copy for about two weeks. You cannot undo this.</p>
          <form
            className="input-row"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await onAct('leave', '/api/account/delete', { confirm: 'DELETE' }, 'Your account is deleted')) onLock();
            }}
          >
            <input className="input" value={remove} onChange={(e) => setRemove(e.target.value)} placeholder="Type DELETE" aria-label="Type DELETE to confirm" autoComplete="off" />
            <button className="btn danger" type="submit" disabled={busy || remove !== 'DELETE'}>
              Delete account
            </button>
          </form>
        </Section>
      )}
    </>
  );
}

export function SettingsView(props: TabProps & { tab: SettingsTab; draft: Draft | null; setDraft: (d: Draft | null) => void; onLock: () => void; go: (to: string) => void }) {
  const member = props.state.viewer.role === 'member';
  const tabs = TABS.filter(([k]) => !member || MEMBER_TABS.includes(k));
  const tab = tabs.some(([k]) => k === props.tab) ? props.tab : 'trading';
  const { state, now, busy, onAct, draft, setDraft, onLock, go } = props;
  const p = { state, now, busy, onAct };
  return (
    <div className="reading">
      <h1>Settings</h1>
      <nav className="tabs" aria-label="Settings sections">
        {tabs.map(([key, label]) => (
          <a key={key} className="tab" href={`#/settings/${key}`} aria-current={tab === key ? 'page' : undefined}>
            {member && key === 'desk' ? 'Account' : label}
          </a>
        ))}
      </nav>
      {tab === 'trading' && <TradingSettings {...p} draft={draft} setDraft={setDraft} />}
      {tab === 'channels' && <ChannelSettings {...p} />}
      {tab === 'terminals' && <TerminalSettings {...p} />}
      {tab === 'ai' && <AiSettings {...p} />}
      {tab === 'people' && <PeopleSettings {...p} />}
      {tab === 'live' && <LiveSettings {...p} go={go} />}
      {tab === 'desk' && <DeskSettings {...p} onLock={onLock} />}
    </div>
  );
}
