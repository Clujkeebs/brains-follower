import { useMemo, useState } from 'react';
import type { AppState } from '../lib/types';
import { allocateTakeProfits } from '../lib/engine';
import { fmtTime, fmtUsd, timeAgo } from '../lib/format';
import { bgStatus, MODEL_STATUS_LABEL, providerLabel } from './shared';

export function SettingsDrawer({
  state,
  busy,
  onClose,
  onAct,
  onLock,
}: {
  state: AppState;
  busy: boolean;
  onClose: () => void;
  onAct: (label: string, path: string, body?: unknown, okMsg?: string) => Promise<boolean>;
  onLock: () => void;
}) {
  const s = state.settings;
  const bg = bgStatus(state.sync.background, Date.now());
  const channels = state.channels ?? [];
  const terminals = state.terminals ?? [];
  const models = state.ai.models ?? [];
  const [weights, setWeights] = useState(s.tp_weights.join(', '));
  const [equity, setEquity] = useState(String(s.starting_equity));
  const [fee, setFee] = useState(String(s.fee_pct));
  const [followNew, setFollowNew] = useState(s.follow_new);
  const [poll, setPoll] = useState(String(s.poll_interval_sec ?? state.sync.poll_interval_sec ?? 120));
  const [sizePct, setSizePct] = useState(String(s.position_size_pct ?? 100));
  const [riskCap, setRiskCap] = useState(String(s.risk_cap_pct ?? 100));
  const [minConf, setMinConf] = useState(String(s.min_ai_confidence_pct ?? 0));
  const [minRr, setMinRr] = useState(String(s.min_reward_risk ?? 0));
  const [maxOpen, setMaxOpen] = useState(String(s.max_open_positions ?? 0));
  const [maxPerDay, setMaxPerDay] = useState(String(s.max_trades_per_day ?? 0));
  const [rules, setRules] = useState(s.custom_rules ?? '');
  const [newChannel, setNewChannel] = useState('');
  const [newChannelName, setNewChannelName] = useState('');
  const [mName, setMName] = useState('');
  const [mUrl, setMUrl] = useState('');
  const [mModel, setMModel] = useState('');
  const [mKeyEnv, setMKeyEnv] = useState('');
  const [mVision, setMVision] = useState(false);
  const [channelOn, setChannelOn] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const c of channels) init[c.handle] = typeof s.channels?.[c.handle] === 'boolean' ? (s.channels[c.handle] as boolean) : c.enabled;
    return init;
  });
  const [confirmTradeOnly, setConfirmTradeOnly] = useState(false);
  const [resetText, setResetText] = useState('');
  const [tName, setTName] = useState('');
  const [tFeed, setTFeed] = useState('');
  const [tKeyEnv, setTKeyEnv] = useState('');
  const [tSecret, setTSecret] = useState('');
  const [tEnabled, setTEnabled] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const isLive = s.mode === 'live';
  const webhookUrl = typeof window !== 'undefined' ? `${window.location.origin}/api/terminal/webhook` : '/api/terminal/webhook';
  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      /* Clipboard can be blocked in some browsers: the field text can be selected and copied by hand. */
    }
  };

  const preview = useMemo(() => {
    const w = weights
      .split(/[,\s]+/)
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x) && x > 0);
    return { oneTp: allocateTakeProfits(1, w), twoTp: allocateTakeProfits(2, w), threeTp: allocateTakeProfits(3, w) };
  }, [weights]);

  const save = async () => {
    const w = weights
      .split(/[,\s]+/)
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x));
    const allChannels: Record<string, boolean> = {};
    for (const c of channels) allChannels[c.handle] = channelOn[c.handle] ?? c.enabled;
    const ok = await onAct(
      'save-settings',
      '/api/settings',
      {
        tp_weights: w,
        starting_equity: Number(equity),
        fee_pct: Number(fee),
        follow_new: followNew,
        poll_interval_sec: Number(poll),
        position_size_pct: Number(sizePct),
        risk_cap_pct: Number(riskCap),
        min_ai_confidence_pct: Number(minConf),
        min_reward_risk: Number(minRr),
        max_open_positions: Number(maxOpen),
        max_trades_per_day: Number(maxPerDay),
        custom_rules: rules,
        channels: allChannels,
      },
      'Settings saved',
    );
    if (ok) onClose();
  };

  return (
    <div className="drawer-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" role="dialog" aria-label="Settings">
        <div className="drawer-head">
          <h2>Settings</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="drawer-body">
          <h3>Following rules</h3>
          <p className="fine">
            <b>Kraken cash account rules.</b> Every new trade buys with the free cash in the account (default position size 100%). No borrowing, max leverage 1x, no shorting. Notional = cash used ÷ (1 + fee), so
            the entry fee fits inside the cash. In live mode the desk reads the free USD/USDT/USDC cash from Kraken; paper mode uses the paper cash below. Short signals, coins not listed on Kraken, and signals without free cash
            are skipped. The leverage written in a signal is ignored.
          </p>
          <label className="field">
            <span>Take-profit split weights (%)</span>
            <input className="input num" value={weights} onChange={(e) => setWeights(e.target.value)} placeholder="50, 30" />
            <small>
              Targets are split nearest-first. The last target takes the rest. Preview: 1 TP → {preview.oneTp.join('/')}% · 2 TPs → {preview.twoTp.join('/')}% · 3 TPs → {preview.threeTp.join('/')}%
            </small>
          </label>
          <label className="field">
            <span>Paper cash ($)</span>
            <input className="input num" value={equity} onChange={(e) => setEquity(e.target.value)} inputMode="decimal" />
            <small>Cash for paper trades and the paper equity curve. Default 50. Live mode uses the real Kraken cash instead.</small>
          </label>
          <label className="field">
            <span>Fee per side (%)</span>
            <input className="input num" value={fee} onChange={(e) => setFee(e.target.value)} inputMode="decimal" />
            <small>Applied to entry and every exit. Default 0.26% (Kraken spot taker fee). Set 0 to ignore fees.</small>
          </label>
          <label className="check">
            <input type="checkbox" checked={followNew} onChange={(e) => setFollowNew(e.target.checked)} />
            <span>
              Auto-follow new clean signals
              <small>Off = new signals are parsed and shown, but no position opens until you press Approve.</small>
            </span>
          </label>

          <h3 className="sub-h">Desk rules</h3>
          <p className="fine">
            Optional rules for automatic entries. 0 = off. Manual Approve &amp; follow skips these rules. The numeric rules are checked by code; custom rules go to the AI trader.
          </p>
          <div className="field-grid">
            <label className="field">
              <span>Min AI confidence to execute (%)</span>
              <input className="input num" type="number" min={0} max={100} step={1} value={minConf} onChange={(e) => setMinConf(e.target.value)} />
              <small>If the final re-check call says EXECUTE with lower confidence, no trade is taken. 0 = off.</small>
            </label>
            <label className="field">
              <span>Min reward:risk to first target</span>
              <input className="input num" type="number" min={0} max={100} step={0.1} value={minRr} onChange={(e) => setMinRr(e.target.value)} />
              <small>Checked at the market price before the AI call. Below it = skip. 0 = off.</small>
            </label>
            <label className="field">
              <span>Max open positions</span>
              <input className="input num" type="number" min={0} max={50} step={1} value={maxOpen} onChange={(e) => setMaxOpen(e.target.value)} />
              <small>Limit in the current mode. 0 = no limit. Cash and position size still apply.</small>
            </label>
            <label className="field">
              <span>Max new trades per day (UTC)</span>
              <input className="input num" type="number" min={0} max={100} step={1} value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)} />
              <small>Counts positions opened today (UTC) in the current mode. 0 = no limit.</small>
            </label>
          </div>
          <label className="field">
            <span>Custom rules for the AI (optional)</span>
            <textarea
              className="input"
              rows={3}
              maxLength={1000}
              value={rules}
              onChange={(e) => setRules(e.target.value)}
              placeholder="For example: Only trade BTC and ETH. Skip entries when the price is within 2% of the first target."
            />
            <small>Sent to the AI on every trade call (lock in + re-check). The AI must skip a trade that breaks these rules. The desk cannot enforce free text by code.</small>
          </label>

          <h3 className="sub-h">Bot settings</h3>
          <div className="field-grid">
            <label className="field">
              <span>Poll interval (seconds)</span>
              <input className="input num" type="number" min={30} max={3600} step={1} value={poll} onChange={(e) => setPoll(e.target.value)} />
              <small>How often each enabled Telegram channel is read. 30–3600 s. Default 45 s.</small>
            </label>
            <label className="field">
              <span>Position size (% of free cash)</span>
              <input className="input num" type="number" min={1} max={100} step={1} value={sizePct} onChange={(e) => setSizePct(e.target.value)} />
              <small>100 = all free cash per trade (default, owner rule). Lower uses only part; the rest stays free.</small>
            </label>
            <label className="field">
              <span>Risk cap (% of free cash lost at stop)</span>
              <input className="input num" type="number" min={0.1} max={100} step={0.1} value={riskCap} onChange={(e) => setRiskCap(e.target.value)} />
              <small>100 = no extra cap (default). Below 100 scales the order down so a stop-out loses at most this % of free cash.</small>
            </label>
            <label className="field">
              <span>Max leverage</span>
              <input className="input num" value="1x" readOnly disabled aria-label="Max leverage: fixed at 1x" />
              <small>Fixed: a Kraken spot cash account cannot borrow. 1x means the whole cash balance.</small>
            </label>
          </div>
          <p className="fine">
            Paper/live switch: paper mode is the default and moves no funds. Live mode is enabled in the Live trading section below (needs Kraken keys and a manual confirm). Defaults also live in <code>src/config/settings.ts</code>.
          </p>

          <h3 className="sub-h">Channels</h3>
          <p className="fine">
            Add any public Telegram channel by handle, <code>@name</code> or <code>t.me</code> link. The desk reads its public preview page (<code>t.me/s/&lt;handle&gt;</code>): no login, no API key, no private groups, no messages sent. On the first poll a new
            channel's history is loaded as HISTORY and is not traded. Turn a channel off to stop polling it; Remove deletes it from the list and keeps stored posts and signals.
          </p>
          {channels.length === 0 ? (
            <p className="fine warn-text">No channels yet. Add one below, for example <code>@channelname</code>.</p>
          ) : (
            <div className="channel-checks">
              {channels.map((c) => (
                <div key={c.handle} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <label className="check channel-check" style={{ flex: 1 }}>
                    <input
                      type="checkbox"
                      checked={channelOn[c.handle] ?? c.enabled}
                      onChange={(e) => setChannelOn({ ...channelOn, [c.handle]: e.target.checked })}
                    />
                    <span>
                      @{c.handle} — {c.name}
                      <small>
                        {c.signal_count} signal{c.signal_count === 1 ? '' : 's'} · {c.last_poll_at ? `last poll ${timeAgo(c.last_poll_at)}` : 'not polled yet'}
                        {c.last_poll_ok === false ? ' · last poll failed' : ''}
                      </small>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => onAct('remove-channel', '/api/channels', { action: 'remove', handle: c.handle }, `Channel @${c.handle} removed`)}
                    aria-label={`Remove channel @${c.handle}`}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="reset-row">
            <input className="input" placeholder="@channelname or t.me link" value={newChannel} onChange={(e) => setNewChannel(e.target.value)} aria-label="New Telegram channel" />
            <input className="input" placeholder="Name (optional)" value={newChannelName} onChange={(e) => setNewChannelName(e.target.value)} aria-label="New channel name" />
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={busy || !newChannel.trim()}
              onClick={async () => {
                const ok = await onAct('add-channel', '/api/channels', { action: 'add', handle: newChannel, name: newChannelName }, 'Channel added');
                if (ok) {
                  setNewChannel('');
                  setNewChannelName('');
                }
              }}
            >
              Add channel
            </button>
          </div>
          <p className="fine">A channel with no posts yet shows “not polled yet” until the next sync. Use Sync now after adding a channel.</p>
          <div className="drawer-actions">
            <button className="btn btn-primary" disabled={busy} onClick={save}>
              Save settings
            </button>
          </div>

          <hr />

          <h3>Memecoin terminal</h3>
          <p className="fine">
            Connect a memecoin terminal (Axiom, GMGN, Photon, BullX, Trojan, a local bot or your own script). Send calls to the webhook below, or give a JSON feed URL that the desk polls during sync. Calls join the same Signals feed, AI call and
            desk rules. The desk still trades only on the Kraken spot cash account (buys only, 1x): tokens that Kraken does not list are shown and skipped. Never enter a wallet seed phrase or private key.
          </p>
          <label className="field" htmlFor="terminal-webhook-url">
            <span>Webhook URL</span>
            <div className="reset-row">
              <input id="terminal-webhook-url" className="input" readOnly value={webhookUrl} onFocus={(e) => e.currentTarget.select()} autoComplete="off" spellCheck={false} />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => copyText(webhookUrl, 'url')}>
                {copied === 'url' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <small>
              POST JSON here with header <code>x-terminal-secret: &lt;secret&gt;</code> (or <code>Authorization: Bearer &lt;secret&gt;</code>). Accepts one signal object, an array, or <code>{'{"signals":[...]}'}</code>. Max 50 calls and 512 KB per request. Calls older
              than 15 minutes are stored as history and not followed.
            </small>
          </label>
          {terminals.length === 0 ? (
            <p className="fine warn-text">No memecoin terminal yet. Add one below by name; the desk generates a webhook secret for it.</p>
          ) : (
            <div className="channel-checks">
              {terminals.map((t) => (
                <div key={t.id} className={`terminal-card ${t.enabled ? 'on' : 'off'}`}>
                  <div className="terminal-top">
                    <b>{t.name}</b>
                    <span className={`pill chan ${t.enabled ? 'on' : 'off'}`}>{t.enabled ? 'ON' : 'OFF'}</span>
                  </div>
                  <div className="terminal-meta">
                    {t.signal_count} signal{t.signal_count === 1 ? '' : 's'} · {t.feedUrl ? 'webhook + JSON feed' : 'webhook only'} · last call {t.last_event_at ? timeAgo(t.last_event_at) : 'none yet'}
                  </div>
                  {t.feedUrl && (
                    <div className="terminal-meta">
                      Feed <code>{t.feedUrl}</code>
                    </div>
                  )}
                  {t.feedUrl && t.keyEnv && (
                    <div className="terminal-meta">
                      Feed key <code>{t.keyEnv}</code>: {t.keySet ? 'set' : 'missing in Sites → Secrets'}
                    </div>
                  )}
                  {t.feedUrl && t.enabled && !t.bootstrapped_at && <div className="terminal-meta">First sync poll loads feed items as history, not as trades.</div>}
                  <label className="terminal-secret-label" htmlFor={`terminal-secret-${t.id}`}>
                    Webhook secret (shown only in this owner dashboard)
                  </label>
                  <div className="reset-row">
                    <input
                      id={`terminal-secret-${t.id}`}
                      className="input"
                      type="password"
                      readOnly
                      value={t.webhookSecret}
                      onFocus={(e) => e.currentTarget.select()}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => copyText(t.webhookSecret, `secret-${t.id}`)} aria-label={`Copy webhook secret for ${t.name}`}>
                      {copied === `secret-${t.id}` ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  {t.enabled && t.last_webhook_error && <div className="bot-item-err">Webhook: {t.last_webhook_error}</div>}
                  {t.enabled && t.feedUrl && t.last_poll_error && <div className="bot-item-err">Feed: {t.last_poll_error}</div>}
                  <div className="terminal-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => onAct(`toggle-terminal-${t.id}`, '/api/terminals', { action: 'toggle', id: t.id, enabled: !t.enabled }, `${t.name} ${t.enabled ? 'switched off' : 'switched on'}`)}
                    >
                      {t.enabled ? 'Switch off' : 'Switch on'}
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onAct(`test-terminal-${t.id}`, '/api/terminals', { action: 'test', id: t.id })}>
                      Test connection
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => onAct(`remove-terminal-${t.id}`, '/api/terminals', { action: 'remove', id: t.id }, `${t.name} removed`)}
                      aria-label={`Remove terminal ${t.name}`}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <h4>Add or update a terminal</h4>
          <div className="field-grid">
            <label className="field">
              <span>Terminal name</span>
              <input className="input" value={tName} onChange={(e) => setTName(e.target.value)} placeholder="GMGN calls" maxLength={60} />
              <small>Shown on signals and trades. Use the same name again to update the terminal; a blank secret keeps the current one.</small>
            </label>
            <label className="field">
              <span>Feed API key env (optional)</span>
              <input className="input" value={tKeyEnv} onChange={(e) => setTKeyEnv(e.target.value)} placeholder="TERMINAL_API_KEY" />
              <small>Secret name sent as Bearer for the feed; must end in <code>_KEY</code> or <code>_API_KEY</code>. Leave empty when the feed needs no key.</small>
            </label>
          </div>
          <label className="field">
            <span>Feed URL (optional, JSON)</span>
            <input className="input" value={tFeed} onChange={(e) => setTFeed(e.target.value)} placeholder="https://my-terminal.example/signals" />
            <small>Polled during sync with your saved channels. Leave empty for a webhook-only terminal. The first successful poll loads items as history and does not trade them.</small>
          </label>
          <label className="field">
            <span>Webhook secret (optional)</span>
            <input className="input" value={tSecret} onChange={(e) => setTSecret(e.target.value)} placeholder="Leave empty to generate one" autoComplete="off" spellCheck={false} />
            <small>16–128 letters, numbers, dots, dashes or underscores. Leave empty to generate a new secret (or keep the current one on update). To rotate, type a new secret here and save the same terminal name again. Never reuse a password or API key.</small>
          </label>
          <label className="check">
            <input type="checkbox" checked={tEnabled} onChange={(e) => setTEnabled(e.target.checked)} />
            <span>
              Terminal switched on
              <small>Off = webhook calls get 403 and the feed is not polled. Stored signals are kept.</small>
            </span>
          </label>
          <div className="drawer-actions">
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={busy || !tName.trim()}
              onClick={async () => {
                const ok = await onAct(
                  'add-terminal',
                  '/api/terminals',
                  { action: 'add', name: tName, feedUrl: tFeed, keyEnv: tKeyEnv, secret: tSecret, enabled: tEnabled },
                  `Terminal ${tName.trim()} saved`,
                );
                if (ok) {
                  setTName('');
                  setTFeed('');
                  setTKeyEnv('');
                  setTSecret('');
                  setTEnabled(true);
                }
              }}
            >
              Add terminal
            </button>
          </div>

          <hr />

          <h3>AI trader (makes the call)</h3>
          <div className="kv">
            <span>Provider</span>
            <b>{providerLabel(state.ai.provider)}</b>
            <span>Model</span>
            <b>
              {state.ai.model} · {state.ai.vision ? 'reads images' : 'text only'}
            </b>
            <span>Status</span>
            <b>{state.ai.ready ? 'ready' : 'not ready'}</b>
          </div>
          <p className="fine">{state.ai.note}</p>
          <h4>AI model list (priority order)</h4>
          <ul className="model-list">
            {models.length === 0 ? (
              <li className="model-row">
                <div className="model-note">No model list from the server yet.</div>
              </li>
            ) : (
              models.map((m) => (
                <li key={`${m.provider}-${m.name}`} className={`model-row ${m.status}`}>
                  <div className="model-top">
                    <b>{m.name}</b>
                    <span className={`model-status ${m.status}`}>{MODEL_STATUS_LABEL[m.status]}</span>
                  </div>
                  <div className="model-meta">
                    {providerLabel(m.provider)} · <code>{m.model || 'off'}</code> · {m.vision ? 'reads images' : 'text only'}
                  </div>
                  <div className="model-note">
                    {m.keyEnv ? `${m.keyEnv}: ${m.keySet ? 'set' : 'missing (model skipped)'}` : 'no key needed'}
                    {m.note ? ` — ${m.note}` : ''}
                  </div>
                </li>
              ))
            )}
          </ul>
          <p className="fine">
            Custom models below are tried first (newest first), then the built-in list in <code>src/config/models.ts</code>. A model whose key env is missing is skipped cleanly and the next usable model answers.{' '}
            <code>openai-compatible</code> works with any OpenAI-style chat endpoint.
          </p>
          <h4>Add a custom AI model (OpenAI-compatible: hosted or local)</h4>
          <div className="field-grid">
            <label className="field">
              <span>Name</span>
              <input className="input" value={mName} onChange={(e) => setMName(e.target.value)} placeholder="My local model" />
              <small>Shown in this list and on trades.</small>
            </label>
            <label className="field">
              <span>Model id</span>
              <input className="input" value={mModel} onChange={(e) => setMModel(e.target.value)} placeholder="llama3.1" />
              <small>The model name the server expects, e.g. <code>llama3.1</code>, <code>qwen2.5</code>, <code>gpt-4.1-mini</code>.</small>
            </label>
            <label className="field">
              <span>Base URL</span>
              <input className="input" value={mUrl} onChange={(e) => setMUrl(e.target.value)} placeholder="http://localhost:11434/v1" />
              <small>Ollama: <code>http://localhost:11434/v1</code> · LM Studio: <code>http://localhost:1234/v1</code> · hosted: <code>https://api.example.com/v1</code>. <code>/chat/completions</code> is added if missing.</small>
            </label>
            <label className="field">
              <span>API key env name (optional)</span>
              <input className="input" value={mKeyEnv} onChange={(e) => setMKeyEnv(e.target.value)} placeholder="MY_MODEL_API_KEY" />
              <small>Name of the secret to send as a Bearer key; must end in <code>_KEY</code> or <code>_API_KEY</code> (desk secrets like Kraken keys are rejected). Leave empty for local models that need no key.</small>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={mVision} onChange={(e) => setMVision(e.target.checked)} />
            <span>
              Model can read images
              <small>Only for vision models (e.g. llava, qwen2.5-vl). Images are sent as data URLs in the prompt.</small>
            </span>
          </label>
          <div className="drawer-actions">
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={busy || !mName.trim() || !mUrl.trim() || !mModel.trim()}
              onClick={async () => {
                const ok = await onAct('add-model', '/api/ai/models', { action: 'add', name: mName, baseUrl: mUrl, model: mModel, keyEnv: mKeyEnv, vision: mVision }, 'AI model added');
                if (ok) {
                  setMName('');
                  setMUrl('');
                  setMModel('');
                  setMKeyEnv('');
                  setMVision(false);
                }
              }}
            >
              Add model
            </button>
            {models
              .filter((m) => m.custom)
              .map((m) => (
                <button
                  key={m.name}
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => onAct('remove-model', '/api/ai/models', { action: 'remove', name: m.name }, 'AI model removed')}
                >
                  Remove {m.name}
                </button>
              ))}
          </div>
          <p className="fine">
            A local model works only when the desk server can reach that address: run the worker on the same machine (<code>npm run worker:dev</code>) with the dashboard on <code>http://localhost</code>, or use a reachable URL or tunnel. A hosted model needs
            its key in the site secrets (or <code>.dev.vars</code> locally) under the env name you type here. If a model errors or does not return valid JSON, the desk tries the next model. The AI never changes the stop loss, the targets or the size.
          </p>
          <p className="fine">
            <b>The AI trader makes the call.</b> On every clean LONG signal the AI works in two passes: pass 1 locks EXECUTE or SKIP, pass 2 re-checks that call with fresh Kraken market facts (price, 1h and 24h change, 24h range, stop distance,
            reward:risk). The desk applies the final call: EXECUTE opens a market order, SKIP takes no trade. If no AI model answers, no trade is taken. The AI never changes the stop loss, the targets or the size; Manual Approve is your override.
          </p>
          <p className="fine">
            Free defaults: Kilo AI Gateway free models need no key (about 200 requests/hour per server IP; optional free <code>KILO_API_KEY</code> from app.kilo.ai/profile raises limits). Pollinations is the keyless text-only fallback. Optional
            upgrades: a free <code>GEMINI_API_KEY</code> from Google AI Studio (reliable image reading) or <code>OPENAI_API_KEY</code> for the OpenAI line in the list. Add keys in Sites → Secrets, then deploy again.
          </p>

          <hr />

          <h3>Live trading</h3>
          <ol className="go-live">
            <li className={state.exchange.configured ? 'done' : ''}>
              <b>1. Make a Kraken API key.</b> Give it Query Funds and Create &amp; modify orders permission. Never enable withdrawals.
            </li>
            <li className={state.exchange.configured ? 'done' : ''}>
              <b>2. Save the keys in Sites.</b> Freebuff → Sites → SignalDesk → Secrets: add <code>KRAKEN_API_KEY</code> and <code>KRAKEN_API_SECRET</code>.
            </li>
            <li className={state.ai.ready ? 'done' : ''}>
              <b>3. Check the AI trader.</b> A free AI (Kilo, no key needed) makes the trade call on every clean long signal: it locks a call, re-checks it, then the desk executes or skips. It also works in paper mode. Optional upgrades:{' '}
              <code>KILO_API_KEY</code>, <code>GEMINI_API_KEY</code> or <code>OPENAI_API_KEY</code>.
            </li>
            <li className={state.exchange.configured && state.liveAvailable ? 'done' : ''}>
              <b>4. Wait for the next deploy</b> so the new secrets are active, then reload this page.
            </li>
            <li className={state.exchange.configured && state.exchange.cash !== null ? 'done' : ''}>
              <b>5. Check the cash.</b> The desk reads the free USD, USDT and USDC cash from Kraken. Each trade uses the position size above (default 100% = all of the largest cash balance, minus the fee). Max leverage 1x, no borrowing,
              no shorting.
            </li>
            <li className={isLive ? 'done' : ''}>
              <b>6. Real orders.</b> New clean long signals whose final AI call is EXECUTE send a Kraken market buy with the free cash. The desk sends a Kraken market sell when a stop or target is hit. If the site or sync is down, that sell is delayed.
            </li>
          </ol>
          <div className={`live-status ${isLive ? 'on' : ''}`}>
            <div>
              <b>{isLive ? 'LIVE MODE IS ON' : 'Live mode is OFF'}</b>
              <small>Paper mode is the default. It uses no keys, moves no funds and runs the same AI calls with paper cash. Live stays off until you add Kraken keys and enable it.</small>
            </div>
            <span className={`mode-badge small ${isLive ? 'live' : 'paper'}`}>
              <span className="mode-dot" />
              {isLive ? 'LIVE' : 'PAPER'}
            </span>
          </div>
          <div className="kv">
            <span>Exchange</span>
            <b>{state.exchange.name}</b>
            <span>API keys</span>
            <b>{state.exchange.configured ? `configured (${state.exchange.apiKeyHint})` : `missing: ${state.exchange.missing.join(', ') || 'n/a'}`}</b>
            <span>Kraken cash</span>
            <b>
              {state.exchange.cash
                ? `${fmtUsd(state.exchange.cash.total)} free (USD ${fmtUsd(state.exchange.cash.USD)} · USDT ${fmtUsd(state.exchange.cash.USDT)} · USDC ${fmtUsd(state.exchange.cash.USDC)})`
                : state.exchange.cashError
                  ? `could not read: ${state.exchange.cashError}`
                  : 'not connected (keys missing)'}
            </b>
            <span>AI trader</span>
            <b>
              {providerLabel(state.ai.provider)} · {state.ai.model} · {state.ai.vision ? 'reads text + images' : 'text only'} · {state.ai.ready ? 'ready' : 'NOT READY'}
            </b>
            <span>Background sync</span>
            <b className={`bg-kv ${bg.state}`}>{bg.text}</b>
            <span>Password</span>
            <b>{state.liveAvailable ? 'set (OWNER_TOKEN)' : 'not set (OWNER_TOKEN)'}</b>
          </div>
          <p className="fine">{state.exchange.note}</p>
          {!state.exchange.configured && (
            <p className="fine warn-text">
              Add secrets <code>KRAKEN_API_KEY</code> and <code>KRAKEN_API_SECRET</code> in Sites → Secrets. Create the key on Kraken with Query Funds and Create &amp; modify orders permission, and no withdrawal permission. See README.
            </p>
          )}
          {!state.liveAvailable && (
            <p className="fine warn-text">
              Set the secret <code>OWNER_TOKEN</code> (the dashboard password) before live mode can be enabled. It locks this dashboard.
            </p>
          )}
          {!isLive ? (
            <>
              <label className="check">
                <input type="checkbox" checked={confirmTradeOnly} onChange={(e) => setConfirmTradeOnly(e.target.checked)} />
                <span>
                  I confirm the exchange API keys are trade-only and have NO withdrawal permission.
                  <small>Required. Live mode also needs the access token and configured keys.</small>
                </span>
              </label>
              <div className="drawer-actions">
                <button
                  className="btn btn-danger"
                  disabled={busy || !confirmTradeOnly || !state.exchange.configured || !state.liveAvailable}
                  onClick={async () => {
                    if (!window.confirm('Enable LIVE mode? New clean LONG signals whose final AI call is EXECUTE will buy with the real free cash in your Kraken account (position size from Settings; max leverage 1x).')) return;
                    const ok = await onAct('enableLive', '/api/live/enable', { confirmTradeOnly: true }, 'LIVE mode enabled. Real orders will be sent on new clean signals.');
                    if (ok) setConfirmTradeOnly(false);
                  }}
                >
                  Enable live mode
                </button>
              </div>
            </>
          ) : (
            <div className="drawer-actions">
              <button className="btn btn-danger" disabled={busy} onClick={() => onAct('disableLive', '/api/live/disable', {}, 'Live mode is OFF. Back to paper mode.')}>
                Disable live mode (back to paper)
              </button>
            </div>
          )}
          {state.liveLog.length > 0 && (
            <>
              <h4>Live log</h4>
              <ul className="live-log">
                {state.liveLog.map((l) => (
                  <li key={l.id} className={l.ok ? 'ok' : 'bad'}>
                    <span className="num">{fmtTime(l.ts)}</span> <b>{l.action}</b> {l.detail}
                  </li>
                ))}
              </ul>
            </>
          )}

          <hr />

          <h3>Paper account</h3>
          <p className="fine">
            Reset deletes all paper positions, trades and events for the current ledger and keeps signals and settings. It cannot be undone.
          </p>
          <div className="reset-row">
            <input className="input" placeholder="Type RESET" value={resetText} onChange={(e) => setResetText(e.target.value)} />
            <button
              className="btn btn-ghost"
              disabled={busy || resetText !== 'RESET' || isLive}
              onClick={async () => {
                const ok = await onAct('reset', '/api/paper/reset', { confirm: 'RESET' }, 'Paper account reset');
                if (ok) setResetText('');
              }}
            >
              Reset paper account
            </button>
          </div>
          <p className="fine">
            Last poll {fmtTime(state.sync.last_poll_at)} · positions checked {timeAgo(state.sync.last_position_check_at)} · channels {channels.length ? channels.map((c) => `@${c.handle}${c.enabled ? '' : ' (off)'}`).join(', ') : `@${state.sync.channel}`}
          </p>
          {state.liveAvailable && (
            <div className="drawer-actions">
              <button className="btn btn-ghost btn-sm" onClick={onLock}>
                Lock dashboard (forget this device)
              </button>
            </div>
          )}
          {!state.liveAvailable && (
            <p className="fine warn-text">No dashboard password is set on this site. Anyone who finds the link can open the paper desk.</p>
          )}
        </div>
      </aside>
    </div>
  );
}
