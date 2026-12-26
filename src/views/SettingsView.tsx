import { useState, type FormEvent } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { loadTheme, saveTheme, type ThemeChoice } from '../lib/theme';
import { fmtTime, fmtUsd, timeAgo } from '../lib/format';
import { bgStatus, MODEL_STATUS_LABEL, shortModel } from '../components/shared';
import { Badge, Dot, Empty, Section, Switch } from '../components/ui';
import { PeopleSettings } from './PeopleSettings';
import { ToolsSettings } from './ToolsSettings';
import { BotSettings } from './BotSettings';
import { matchPreset, toDraft, TradingSettings, type Draft } from './TradingSettings';

const TABS = [
  ['trading', 'Trading'],
  ['channels', 'Channels'],
  ['terminals', 'Terminals'],
  ['tools', 'Tools'],
  ['bots', 'Bots'],
  ['ai', 'AI models'],
  ['people', 'People'],
  ['keys', 'Keys'],
  ['live', 'Go live'],
  ['desk', 'This desk'],
] as const;
/** Everything else belongs to the owner. The server refuses it for members too. */
const MEMBER_TABS = ['trading', 'bots', 'keys', 'live', 'desk'];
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
        Take calls from a memecoin terminal or your own script, such as GMGN, Axiom, Photon or BullX. The desk can only trade coins that {state.settings.mode === 'live' ? state.exchange.name : 'Kraken'} lists. It shows the rest and skips them.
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
      <p className="lede">Free models work without a key. The desk tries the list from the top and uses the first one that answers. The AI decides whether to take or skip a trade. It cannot change the direction, stop, targets or trade size.</p>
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

const AI_PROVIDERS: Array<{ key: string; label: string; baseUrl: string; model: string }> = [
  { key: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  { key: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { key: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { key: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { key: 'custom', label: 'Other OpenAI-compatible service', baseUrl: '', model: '' },
];

const providerFromUrl = (url: string | null | undefined): string => AI_PROVIDERS.find((p) => p.key !== 'custom' && p.baseUrl === url)?.key ?? 'custom';

/** Owner: the keys come from the site secrets, not from a form. */
function OwnerKeysPanel({ state }: { state: AppState }) {
  const venue = state.exchange.name;
  const envNames = state.exchange.ownerKeyEnv.join(' and ');
  return (
    <>
      <p className="lede">The owner desk takes its keys from the site secrets, not from this page. Members bring their own keys under Settings → My keys.</p>
      <ul className="rows">
        <li>
          <div>
            <b>{venue}</b>
            <span className="meta">Save {envNames} in Freebuff under Sites, Secrets, then deploy again.</span>
          </div>
          <Badge tone={state.exchange.configured ? 'up' : 'quiet'}>{state.exchange.configured ? 'Connected' : 'Not set'}</Badge>
        </li>
        <li>
          <div>
            <b>AI models</b>
            <span className="meta">Free models work without a key. Add your own models and key secret names in Settings → AI models.</span>
          </div>
          <Badge tone={state.ai.ready ? 'up' : 'quiet'}>{state.ai.ready ? 'Ready' : 'Not ready'}</Badge>
        </li>
      </ul>
      <div className="notice warn">
        <p>The owner's keys are never used for a member's desk. Each member connects their own {venue} account and their own AI key.</p>
      </div>
    </>
  );
}

/** Member: bring your own AI key and your own exchange API key. Secrets are encrypted and never sent back. */
function KeysSettings({ state, busy, onAct, go }: TabProps & { go: (to: string) => void }) {
  const { keys, exchange } = state;
  const venue = exchange.name;
  const perp = exchange.kind === 'perp';
  const keyHelp = perp
    ? `Create an API key in ${venue} with Contract (Orders & Positions) read and write, and Account read. Turn withdrawals and transfers OFF (do not enable Withdraw or Transfer). Set your ${venue} account to one-way position mode. Never enter a withdrawal key or a seed phrase. The desk checks the keys with a balance read before saving them. Removing the keys switches your desk back to paper at once; open live positions are not closed.`
    : 'In Kraken create an API key with Query Funds, Query Open and Closed Orders, Create & modify orders and Cancel/Close Orders. Turn withdrawals OFF. Never enter a withdrawal key or a seed phrase. The desk checks the keys with a balance read before saving them. Removing the keys switches your desk back to paper at once; open live positions are not closed.';
  const saved = keys.ai;
  const [provider, setProvider] = useState(saved ? providerFromUrl(saved.baseUrl) : 'openai');
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? AI_PROVIDERS[0].baseUrl);
  const [model, setModel] = useState(saved?.model ?? AI_PROVIDERS[0].model);
  const [aiKey, setAiKey] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const pickProvider = (key: string) => {
    setProvider(key);
    const p = AI_PROVIDERS.find((x) => x.key === key);
    if (!p) return;
    setBaseUrl(p.baseUrl);
    setModel(p.model);
  };
  const saveAi = async (e: FormEvent) => {
    e.preventDefault();
    if (await onAct('save-ai-key', '/api/keys', { action: 'ai_save', provider, baseUrl: baseUrl.trim(), model: model.trim(), key: aiKey.trim() }, 'AI key saved')) setAiKey('');
  };
  const saveExchange = async (e: FormEvent) => {
    e.preventDefault();
    if (await onAct('save-exchange-keys', '/api/keys', { action: 'exchange_save', apiKey: apiKey.trim(), apiSecret: apiSecret.trim() }, `${venue} keys checked and saved`)) {
      setApiKey('');
      setApiSecret('');
    }
  };
  return (
    <>
      <p className="lede">Bring your own keys. They are stored encrypted on this site, used only for your desk, and the secrets are never shown again after you save them.</p>

      <Section title="AI key">
        {saved ? (
          <div className="notice">
            <p>
              <b>Your AI key is saved.</b> Model {saved.model} at {saved.baseUrl} · key {saved.hint}. The secret is never shown again.
            </p>
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm('Remove your AI key? Your agent and automations stop working until you add another key.')) {
                  void onAct('remove-ai-key', '/api/keys', { action: 'ai_remove' }, 'AI key removed');
                }
              }}
            >
              Remove AI key
            </button>
          </div>
        ) : (
          <div className="notice warn">
            <p>
              <b>No AI key yet.</b> Your agent and automations use your own AI key. New signals are judged by the desk AI.
            </p>
          </div>
        )}
        <form className="form" onSubmit={saveAi}>
          <div className="grid">
            <label className="field">
              <span>AI service</span>
              <select className="input" value={provider} onChange={(e) => pickProvider(e.target.value)}>
                {AI_PROVIDERS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Model id</span>
              <input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4.1-mini" autoComplete="off" spellCheck={false} />
            </label>
            <label className="field">
              <span>Address</span>
              <input className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" autoComplete="off" spellCheck={false} />
              <small>Any OpenAI-compatible service. This site must be able to reach it.</small>
            </label>
            <label className="field">
              <span>API key</span>
              <input className="input" type="password" value={aiKey} onChange={(e) => setAiKey(e.target.value)} placeholder="Paste your key" autoComplete="new-password" spellCheck={false} />
              <small>Stored encrypted. It is never sent back to the browser.</small>
            </label>
          </div>
          <button className="btn primary" type="submit" disabled={busy || !baseUrl.trim() || !model.trim() || aiKey.trim().length < 8}>
            Save AI key
          </button>
        </form>
      </Section>

      <Section title={`${venue} account`}>
        {keys.exchange ? (
          <div className="notice">
            <p>
              <b>Your {venue} account is connected.</b> Key {keys.exchange.hint}.
              {exchange.cash ? ` ${fmtUsd(exchange.cash.total)} free to trade.` : exchange.cashError ? ` Balance read failed: ${exchange.cashError}` : ''}
            </p>
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Remove your ${venue} keys? Your desk goes back to paper at once. Open live positions are not closed.`)) {
                  void onAct('remove-exchange-keys', '/api/keys', { action: 'exchange_remove' }, `${venue} keys removed. Your desk is on paper.`);
                }
              }}
            >
              Remove {venue} keys
            </button>
          </div>
        ) : (
          <div className="notice warn">
            <p>
              <b>No {venue} account yet.</b> Live trading and copy trades use only your own {venue} API key and your own cash. Paper mode works without keys.
            </p>
          </div>
        )}
        <div className="notice warn">
          <p>
            <b>Use a trade-only key.</b> {keyHelp}
          </p>
        </div>
        <form className="form" onSubmit={saveExchange}>
          <div className="grid">
            <label className="field">
              <span>API key</span>
              <input className="input" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={`Your ${venue} API key`} autoComplete="off" spellCheck={false} />
            </label>
            <label className="field">
              <span>API secret</span>
              <input className="input" type="password" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} placeholder={`Your ${venue} API secret`} autoComplete="new-password" spellCheck={false} />
              <small>Stored encrypted. It is never sent back to the browser.</small>
            </label>
          </div>
          <button className="btn primary" type="submit" disabled={busy || apiKey.trim().length < 8 || apiSecret.trim().length < 16}>
            Check and save keys
          </button>
        </form>
        <p className="meta">
          After saving your keys, turn on live trading under{' '}
          <button className="text-btn" type="button" onClick={() => go('settings/live')}>
            Live trading
          </button>
          .
        </p>
      </Section>
    </>
  );
}

function LiveSettings({ state, now, busy, onAct, go }: TabProps & { go: (to: string) => void }) {
  const [confirmed, setConfirmed] = useState(false);
  const { exchange, stats, settings, keys } = state;
  const member = state.viewer.role === 'member';
  const live = settings.mode === 'live';
  const venue = exchange.name;
  const perp = exchange.kind === 'perp';
  const envNames = exchange.ownerKeyEnv.join(' and ');
  const ownerSteps = perp
    ? `Create an API key in ${venue} with Contract (Orders & Positions) read and write, and Account read. Turn withdrawals and transfers OFF (do not enable Withdraw or Transfer). Set your ${venue} account to one-way position mode. Save the key and secret in Freebuff under Sites, Secrets as ${envNames}, then deploy again.`
    : `Make a Kraken API key that can query funds and create orders, but not withdraw. Save it in Freebuff under Sites, Secrets as ${envNames}, then deploy again.`;
  const memberSteps = `Add your own ${venue} API key and secret in Settings → My keys. Make it trade-only: it can query funds and create orders, but not withdraw.`;
  const bg = bgStatus(state.sync.background, now);
  const allIn = matchPreset(toDraft(settings)) === 'All in';
  const steps: Array<{ ok: boolean; title: string; text: string; to?: [string, string] }> = [
    {
      ok: exchange.configured,
      title: member ? `Connect your ${venue} account` : `Connect ${venue}`,
      text: exchange.configured ? (member ? `Your own ${venue} API key is saved.` : 'Your API key is saved.') : member ? memberSteps : ownerSteps,
      to: member && !exchange.configured ? ['Add your keys', 'settings/keys'] : undefined,
    },
    { ok: exchange.cash !== null, title: 'See your balance', text: exchange.cash ? `${fmtUsd(exchange.cash.total)} is free to trade.` : exchange.cashError || `Your cash shows here once ${venue} is connected.` },
    {
      ok: state.ai.ready,
      title: 'AI is answering',
      text: state.ai.ready ? (member ? `Using your own AI key: ${shortModel(state.ai.model)}.` : `Using ${shortModel(state.ai.model)}.`) : state.ai.note,
      to: !state.ai.ready && member ? ['Add your key', 'settings/keys'] : undefined,
    },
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
      <p className="lede">
        {live
          ? member
            ? `Your desk is trading with real money on your own ${venue} account.`
            : 'The desk is trading with real money.'
          : member
            ? 'Your desk is on paper. Add your own keys and work through this list before you use real money.'
            : 'The desk is on paper. Work through this list before you use real money.'}
      </p>
      {member && !keys.exchange && (
        <div className="notice warn">
          <p>
            <b>Bring your own {venue} account.</b> Live trading and copy trades use only your own {venue} API key and your own cash. The owner's account and keys are never used for your desk.
          </p>
          <button className="btn" type="button" onClick={() => go('settings/keys')}>
            Open My keys
          </button>
        </div>
      )}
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
          <b>Know the risks.</b> {state.liveLog.length === 0 ? `This desk has not placed a real ${venue} order yet. ` : ''}Every trade uses the most leverage {venue} allows for the coin, up to your {settings.max_leverage}x cap. Higher leverage raises risk and can lose the margin quickly. The desk closes a trade at the stop only when a check runs, so a late check can lose more than planned. Only use money you can afford to lose.
        </p>
      </div>
      {live ? (
        <>
          <button className="btn danger" disabled={busy} onClick={() => onAct('disableLive', '/api/live/disable', {}, 'Back on paper. No new real orders.')}>
            Switch to paper
          </button>
          <p className="meta">Switching to paper does not close open positions on {venue}. Live positions stay open until a stop, a target or you close them.</p>
        </>
      ) : (
        <>
          <label className="check">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            <span>My {venue} key cannot withdraw money</span>
          </label>
          <button
            className="btn danger"
            disabled={busy || !confirmed || !canEnable}
            onClick={async () => {
              if (
                !window.confirm(
                  `Trade with real money? New signals the AI approves will each open with ${settings.position_size_pct}% of your free ${venue} cash (${member ? `your own ${venue} account` : `this ${venue} account`}), at up to ${settings.max_leverage}x leverage, without asking you.`,
                )
              )
                return;
              if (await onAct('enableLive', '/api/live/enable', { confirmTradeOnly: true }, 'Live trading is on')) setConfirmed(false);
            }}
          >
            Start live trading
          </button>
          {!canEnable && (
            <p className="meta">
              {member ? `Add your own ${venue} keys in Settings → My keys first.` : exchange.configured ? 'Set the OWNER_TOKEN password secret first.' : `Connect ${venue} first.`}
            </p>
          )}
        </>
      )}
      {state.liveLog.length > 0 && (
        <Section title={`${venue} activity`}>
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
            {member && key === 'desk' ? 'Account' : member && key === 'keys' ? 'My keys' : member && key === 'live' ? 'Live trading' : label}
          </a>
        ))}
      </nav>
      {tab === 'trading' && <TradingSettings {...p} draft={draft} setDraft={setDraft} />}
      {tab === 'channels' && <ChannelSettings {...p} />}
      {tab === 'terminals' && <TerminalSettings {...p} />}
      {tab === 'tools' && <ToolsSettings {...p} />}
      {tab === 'bots' && <BotSettings {...p} />}
      {tab === 'ai' && <AiSettings {...p} />}
      {tab === 'people' && <PeopleSettings {...p} />}
      {tab === 'keys' && (member ? <KeysSettings {...p} go={go} /> : <OwnerKeysPanel state={state} />)}
      {tab === 'live' && <LiveSettings {...p} go={go} />}
      {tab === 'desk' && <DeskSettings {...p} onLock={onLock} />}
    </div>
  );
}
