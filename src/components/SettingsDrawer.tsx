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
  const models = state.ai.models ?? [];
  const [weights, setWeights] = useState(s.tp_weights.join(', '));
  const [equity, setEquity] = useState(String(s.starting_equity));
  const [fee, setFee] = useState(String(s.fee_pct));
  const [followNew, setFollowNew] = useState(s.follow_new);
  const [poll, setPoll] = useState(String(s.poll_interval_sec ?? state.sync.poll_interval_sec ?? 45));
  const [sizePct, setSizePct] = useState(String(s.position_size_pct ?? 100));
  const [riskCap, setRiskCap] = useState(String(s.risk_cap_pct ?? 100));
  const [channelOn, setChannelOn] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const c of channels) init[c.handle] = typeof s.channels?.[c.handle] === 'boolean' ? (s.channels[c.handle] as boolean) : c.enabled;
    return init;
  });
  const [confirmTradeOnly, setConfirmTradeOnly] = useState(false);
  const [resetText, setResetText] = useState('');
  const isLive = s.mode === 'live';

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
            One line per channel lives in <code>src/config/channels.ts</code>. Turn a channel on or off here; the saved choice overrides the file default.
          </p>
          {channels.length === 0 ? (
            <p className="fine warn-text">No channels configured yet.</p>
          ) : (
            <div className="channel-checks">
              {channels.map((c) => (
                <label className="check channel-check" key={c.handle}>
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
              ))}
            </div>
          )}
          <div className="drawer-actions">
            <button className="btn btn-primary" disabled={busy} onClick={save}>
              Save settings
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
            Edit the list in <code>src/config/models.ts</code>: one line per model (name, provider, model id, optional key env name). Models are tried in order; a model whose key env is missing is skipped cleanly, and the next usable model
            answers. <code>openai-compatible</code> works with any OpenAI-style chat endpoint via <code>baseUrl</code>.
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
              <b>2. Save the keys in Sites.</b> Freebuff → Sites → BrainsFollower → Secrets: add <code>KRAKEN_API_KEY</code> and <code>KRAKEN_API_SECRET</code>.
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
