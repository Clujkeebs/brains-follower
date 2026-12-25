import type { AppState } from '../lib/types';
import { fmtTime, fmtUsd, timeAgo } from '../lib/format';
import { MODEL_STATUS_LABEL, providerLabel } from './shared';

/** "Bot status" panel: channels, AI models and the main settings at a glance. */
export function BotStatus({ state, now }: { state: AppState; now: number }) {
  const s = state.settings;
  const channels = state.channels ?? [];
  const terminals = state.terminals ?? [];
  const models = state.ai.models ?? [];
  const enabledCount = channels.filter((c) => c.enabled).length;
  const enabledTerminals = terminals.filter((t) => t.enabled).length;
  const isLive = s.mode === 'live';
  const sizePct = s.position_size_pct ?? 100;
  const riskCap = s.risk_cap_pct ?? 100;
  return (
    <section className="panel bot-panel" aria-label="Bot status">
      <div className="panel-head">
        <h2>Bot status</h2>
        <span className="panel-meta">
          {isLive ? 'LIVE' : 'PAPER'} · {enabledCount}/{channels.length} channel{channels.length === 1 ? '' : 's'} on
          {terminals.length > 0 ? ` · ${enabledTerminals}/${terminals.length} terminal${terminals.length === 1 ? '' : 's'} on` : ''} · {models.filter((m) => m.status === 'active' || m.status === 'ready').length}/{models.length} AI model{models.length === 1 ? '' : 's'} ready
        </span>
      </div>
      <div className="bot-body">
        <div className="bot-facts">
          <div>
            <span className="k">Mode</span>
            <span className={`v ${isLive ? 'bad' : ''}`}>{isLive ? 'LIVE' : 'PAPER'}</span>
          </div>
          <div>
            <span className="k">Poll</span>
            <span className="v num">every {state.sync.poll_interval_sec}s</span>
          </div>
          <div>
            <span className="k">Position size</span>
            <span className="v num">{sizePct}% of free cash</span>
          </div>
          <div>
            <span className="k">Risk cap</span>
            <span className="v num">{riskCap >= 100 ? 'no extra cap' : `${riskCap}% of cash`}</span>
          </div>
          <div>
            <span className="k">Max leverage</span>
            <span className="v num">1x</span>
          </div>
          <div>
            <span className="k">Free cash</span>
            <span className="v num">{isLive ? (state.exchange.cash ? fmtUsd(state.exchange.cash.total) : '—') : fmtUsd(state.account.freePaperCash)}</span>
          </div>
        </div>
        <p className="fine bot-rule">
          Kraken cash account: buys only, no shorting. Max leverage is 1x because a spot cash account cannot borrow; 1x means the whole cash balance.
        </p>

        <h3 className="bot-h">
          Telegram channels <span className="count">{enabledCount} on</span>
        </h3>
        {channels.length === 0 ? (
          <div className="empty">No channels yet. Open Settings → Channels and add any public Telegram channel.</div>
        ) : (
          <ul className="bot-list">
            {channels.map((c) => (
              <li key={c.handle} className={`bot-item ${c.enabled ? 'on' : 'off'}`}>
                <div className="bot-item-top">
                  <b className="bot-name">@{c.handle}</b>
                  <span className="bot-item-sub">{c.name}</span>
                  <span className={`pill chan ${c.enabled ? 'on' : 'off'}`}>{c.enabled ? 'ON' : 'OFF'}</span>
                </div>
                <div className="bot-item-meta">
                  {!c.enabled ? (
                    <span>Paused in Settings. History is kept.</span>
                  ) : c.last_poll_at ? (
                    <>
                      <span className={c.last_poll_ok === false ? 'bad' : ''}>
                        {c.last_poll_ok === false ? 'Last poll failed' : 'Last poll ok'} {timeAgo(c.last_poll_at, now)} ({fmtTime(c.last_poll_at)})
                      </span>
                      {c.last_poll_new_posts !== null && <span>· {c.last_poll_new_posts} new</span>}
                      {!!c.last_poll_deleted && <span className="watch-deleted">· {c.last_poll_deleted} deleted in last poll</span>}
                    </>
                  ) : (
                    <span>Waiting for the first poll</span>
                  )}
                  <span>· {c.signal_count} signal{c.signal_count === 1 ? '' : 's'}</span>
                </div>
                {(c.deleted_count > 0 || c.edited_count > 0) && (
                  <div className="bot-item-meta watch-meta">
                    <span>Message watch:</span>
                    {c.deleted_count > 0 && <span className="watch-deleted">{c.deleted_count} deleted</span>}
                    {c.deleted_count > 0 && c.edited_count > 0 ? <span>·</span> : null}
                    {c.edited_count > 0 && <span className="watch-edited">{c.edited_count} edited</span>}
                  </div>
                )}
                {c.last_poll_error && c.enabled && <div className="bot-item-err">{c.last_poll_error}</div>}
                {c.last_watch_error && c.enabled && <div className="bot-item-err muted-note">Delete check: {c.last_watch_error}</div>}
              </li>
            ))}
          </ul>
        )}

        <h3 className="bot-h">
          Memecoin terminals <span className="count">{enabledTerminals} on</span>
        </h3>
        {terminals.length === 0 ? (
          <div className="empty">No memecoin terminal yet. Open Settings → Memecoin terminal to connect one by webhook or JSON feed.</div>
        ) : (
          <ul className="bot-list">
            {terminals.map((t) => (
              <li key={t.id} className={`bot-item ${t.enabled ? 'on' : 'off'}`}>
                <div className="bot-item-top">
                  <b className="bot-name">{t.name}</b>
                  <span className="bot-item-sub">{t.feedUrl ? 'webhook + feed' : 'webhook only'}</span>
                  <span className={`pill chan ${t.enabled ? 'on' : 'off'}`}>{t.enabled ? 'ON' : 'OFF'}</span>
                </div>
                <div className="bot-item-meta">
                  {!t.enabled ? (
                    <span>Paused in Settings. History is kept.</span>
                  ) : (
                    <>
                      <span>
                        Webhook: {t.last_webhook_at ? `${t.last_webhook_ok === false ? 'last call had a problem' : 'last call ok'} ${timeAgo(t.last_webhook_at, now)}` : 'no calls yet'}
                      </span>
                      {t.feedUrl && (
                        <span>
                          · Feed:{' '}
                          {t.last_poll_at
                            ? `${t.last_poll_ok === false ? 'last poll failed' : 'last poll ok'} ${timeAgo(t.last_poll_at, now)}${t.last_poll_ok && t.last_poll_new ? ` · ${t.last_poll_new} new` : ''}`
                            : 'waiting for the first sync poll'}
                        </span>
                      )}
                      {t.feedUrl && t.keyEnv && (
                        <span>
                          · {t.keyEnv} {t.keySet ? 'set' : 'missing'}
                        </span>
                      )}
                    </>
                  )}
                  <span>
                    · {t.signal_count} signal{t.signal_count === 1 ? '' : 's'}
                  </span>
                </div>
                {t.enabled && t.last_webhook_error && <div className="bot-item-err">Webhook: {t.last_webhook_error}</div>}
                {t.enabled && t.feedUrl && t.last_poll_error && <div className="bot-item-err">Feed: {t.last_poll_error}</div>}
                {t.enabled && t.feedUrl && !t.bootstrapped_at && <div className="bot-item-err muted-note">First feed poll loads items as history, not as trades.</div>}
              </li>
            ))}
          </ul>
        )}
        <p className="fine">
          Terminal calls join the same Signals feed, AI call and desk rules. Orders stay on the Kraken spot cash account (buys only, 1x); tokens Kraken does not list are shown and skipped. A terminal never gets wallet access: use webhooks and feed URLs only,
          never a seed phrase or private key.
        </p>

        <h3 className="bot-h">AI models (priority order)</h3>
        {models.length === 0 ? (
          <div className="empty">No model list from the server yet. Active: {providerLabel(state.ai.provider)} · {state.ai.model}.</div>
        ) : (
          <ul className="bot-list">
            {models.map((m) => (
              <li key={`${m.provider}-${m.name}`} className={`bot-item model ${m.status}`}>
                <div className="bot-item-top">
                  <b className="bot-name">{m.name}</b>
                  <span className="bot-item-sub">{providerLabel(m.provider)}</span>
                  <span className={`model-status ${m.status}`}>{MODEL_STATUS_LABEL[m.status]}</span>
                </div>
                <div className="bot-item-meta">
                  <code className="model-id">{m.model || 'off'}</code>
                  <span>{m.vision ? 'reads images' : 'text only'}</span>
                  <span>
                    · {m.keyEnv ? `${m.keyEnv} ${m.keySet ? 'set' : 'missing'}` : 'no key needed'}
                  </span>
                </div>
                {m.note && <div className="bot-item-err muted-note">{m.note}</div>}
              </li>
            ))}
          </ul>
        )}
        <p className="fine">
          The AI trader makes the call: it locks EXECUTE or SKIP, re-checks the locked call with fresh Kraken market facts, and the desk applies the final call. If no model answers, no trade is taken. Add any OpenAI-compatible model (hosted or local) in Settings → AI models; the built-in list is in{' '}
          <code>src/config/models.ts</code>.
          {state.ai.ready ? '' : ` AI trader is not ready right now: ${state.ai.note}`}
        </p>
      </div>
    </section>
  );
}
