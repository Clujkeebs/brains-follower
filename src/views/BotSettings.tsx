// Owner + members: custom rule bots that open a leveraged long or short when a rule fires.
import { useState, type FormEvent } from 'react';
import type { AppState, BotStatus } from '../lib/types';
import type { Act } from '../lib/api';
import { timeAgo } from '../lib/format';
import { BOT_TRIGGERS, describeBotTrade, describeBotTrigger, type BotSide, type BotTrigger } from '../config/bots';
import { Badge, Empty, Section, Switch } from '../components/ui';

interface BotForm {
  name: string;
  coin: string;
  side: BotSide;
  trigger: BotTrigger;
  triggerPrice: string;
  triggerPct: string;
  amount: string;
  leverage: string;
  stopPct: string;
  tpPct: string;
  cooldown: string;
  oneShot: boolean;
}

const BLANK: BotForm = {
  name: '',
  coin: '',
  side: 'long',
  trigger: 'price_below',
  triggerPrice: '',
  triggerPct: '',
  amount: '',
  leverage: '',
  stopPct: '2',
  tpPct: '6',
  cooldown: '60',
  oneShot: false,
};

const fromBot = (b: BotStatus): BotForm => ({
  name: b.name,
  coin: b.coin,
  side: b.side,
  trigger: b.trigger,
  triggerPrice: b.trigger_price === null ? '' : String(b.trigger_price),
  triggerPct: b.trigger_pct === null ? '' : String(b.trigger_pct),
  amount: b.amount === null ? '' : String(b.amount),
  leverage: b.leverage > 0 ? String(b.leverage) : '',
  stopPct: String(b.stop_pct),
  tpPct: String(b.tp_pct),
  cooldown: String(b.cooldown_minutes),
  oneShot: b.one_shot,
});

const STATUS_LABEL: Record<BotStatus['last_status'], string> = {
  '': 'Not checked yet',
  waiting: 'Waiting',
  triggered: 'Traded',
  skipped: 'Skipped',
  error: 'Error',
};

const STATUS_TONE = (s: BotStatus['last_status']): 'up' | 'down' | 'warn' | 'quiet' => (s === 'triggered' ? 'up' : s === 'error' ? 'down' : s === 'skipped' ? 'warn' : 'quiet');

export function BotSettings({ state, now, busy, onAct }: { state: AppState; now: number; busy: boolean; onAct: Act }) {
  const [f, setF] = useState<BotForm>(BLANK);
  const [editingId, setEditingId] = useState<number | null>(null);
  const trigger = BOT_TRIGGERS.find((t) => t.id === f.trigger);
  const needsPrice = trigger?.needs === 'price';
  const live = state.settings.mode === 'live';
  const venue = state.exchange.name;
  const marketVenue = live ? venue : 'Kraken';
  const editing = editingId === null ? null : state.bots.find((b) => b.id === editingId) ?? null;
  const reset = () => {
    setF(BLANK);
    setEditingId(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const payload: Record<string, unknown> = {
      action: editingId === null ? 'create' : 'update',
      name: f.name.trim(),
      coin: f.coin.trim(),
      side: f.side,
      trigger: f.trigger,
      stop_pct: Number(f.stopPct),
      tp_pct: Number(f.tpPct),
      cooldown_minutes: f.cooldown.trim() === '' ? 60 : Number(f.cooldown),
      one_shot: f.oneShot,
      leverage: f.leverage.trim() === '' ? 0 : Number(f.leverage),
    };
    if (editingId !== null) payload.id = editingId;
    else payload.enabled = true;
    if (needsPrice) payload.trigger_price = f.triggerPrice.trim() === '' ? null : Number(f.triggerPrice);
    else payload.trigger_pct = f.triggerPct.trim() === '' ? null : Number(f.triggerPct);
    // Empty amount = all free cash (null clears a saved amount when you edit a bot).
    payload.amount = f.amount.trim() === '' ? null : Number(f.amount);
    const ok = await onAct(editingId === null ? 'create-bot' : 'update-bot', '/api/bots', payload, editingId === null ? 'Bot created.' : 'Bot saved.');
    if (ok) reset();
  };

  return (
    <>
      <p className="lede">
        Bots watch one coin and open a leveraged long or short when your rule fires. Each trade goes through your normal trade ticket: paper by default, live when live mode is on with your own keys. Bots run with the background sync. Nothing is guaranteed to fill at the trigger price.
      </p>

      <Section title={editing ? `Edit bot "${editing.name}"` : 'Create a bot'}>
        <form className="form" onSubmit={submit}>
          <div className="grid">
            <label className="field">
              <span>Name (optional)</span>
              <input className="input" value={f.name} maxLength={40} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="BTC dip buy" />
            </label>
            <label className="field">
              <span>Coin</span>
              <input className="input" value={f.coin} maxLength={15} onChange={(e) => setF({ ...f, coin: e.target.value })} placeholder="BTC" autoComplete="off" spellCheck={false} />
              <small>The desk trades it on the {marketVenue} market it can find.</small>
            </label>
            <label className="field">
              <span>Direction</span>
              <select className="input" value={f.side} onChange={(e) => setF({ ...f, side: e.target.value === 'short' ? 'short' : 'long' })}>
                <option value="long">Long (buy)</option>
                <option value="short">Short (sell)</option>
              </select>
            </label>
            <label className="field">
              <span>Trigger</span>
              <select className="input" value={f.trigger} onChange={(e) => setF({ ...f, trigger: e.target.value as BotTrigger })}>
                {BOT_TRIGGERS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            {needsPrice ? (
              <label className="field">
                <span>Trigger price</span>
                <span className="input-unit">
                  <input className="input num" type="number" inputMode="decimal" min={0} step="any" value={f.triggerPrice} onChange={(e) => setF({ ...f, triggerPrice: e.target.value })} placeholder="90000" />
                  <i>$</i>
                </span>
                <small>The bot trades when the price reaches this level or goes past it.</small>
              </label>
            ) : (
              <label className="field">
                <span>24h move</span>
                <span className="input-unit">
                  <input className="input num" type="number" inputMode="decimal" min={0.1} max={99} step={0.1} value={f.triggerPct} onChange={(e) => setF({ ...f, triggerPct: e.target.value })} placeholder="5" />
                  <i>%</i>
                </span>
                <small>0.1 to 99. The bot trades when the 24 hour change reaches this move.</small>
              </label>
            )}
            <label className="field">
              <span>Margin per trade (optional)</span>
              <span className="input-unit">
                <input className="input num" type="number" inputMode="decimal" min={1} step={1} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="All free cash" />
                <i>$</i>
              </span>
              <small>Empty = all free cash, as with the trade ticket.</small>
            </label>
            <label className="field">
              <span>Leverage</span>
              <span className="input-unit">
                <input className="input num" type="number" inputMode="decimal" min={0} max={20} step={1} value={f.leverage} onChange={(e) => setF({ ...f, leverage: e.target.value })} placeholder="0 = max" />
                <i>×</i>
              </span>
              <small>1 to 20, or 0 = the most your desk allows. The stop distance can lower it.</small>
            </label>
            <label className="field">
              <span>Stop loss</span>
              <span className="input-unit">
                <input className="input num" type="number" inputMode="decimal" min={0.1} max={50} step={0.1} value={f.stopPct} onChange={(e) => setF({ ...f, stopPct: e.target.value })} />
                <i>%</i>
              </span>
              <small>Distance from the entry price. 0.1 to 50.</small>
            </label>
            <label className="field">
              <span>Take profit</span>
              <span className="input-unit">
                <input className="input num" type="number" inputMode="decimal" min={0.1} max={1000} step={0.1} value={f.tpPct} onChange={(e) => setF({ ...f, tpPct: e.target.value })} />
                <i>%</i>
              </span>
              <small>Distance from the entry price. 0.1 to 1000.</small>
            </label>
            <label className="field">
              <span>Cooldown</span>
              <span className="input-unit">
                <input className="input num" type="number" inputMode="decimal" min={5} max={10080} step={1} value={f.cooldown} onChange={(e) => setF({ ...f, cooldown: e.target.value })} />
                <i>minutes</i>
              </span>
              <small>Wait this long after a trade before the bot can trade again. 5 to 10080.</small>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={f.oneShot} onChange={(e) => setF({ ...f, oneShot: e.target.checked })} />
            <span>Pause after one trade</span>
          </label>
          <div className="actions">
            <button className="btn primary" type="submit" disabled={busy || !f.coin.trim()}>
              {editingId === null ? 'Create bot' : 'Save bot'}
            </button>
            {editingId !== null && (
              <button className="btn" type="button" onClick={reset}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </Section>

      {state.bots.length === 0 ? (
        <Empty title="No bots yet">Create one above. A bot opens a trade when its rule fires and then waits for its cooldown.</Empty>
      ) : (
        <div className="stack">
          {state.bots.map((b) => (
            <div className="card" key={b.id}>
              <header className="card-head">
                <div>
                  <h3>
                    {b.name} <Badge tone={b.enabled ? 'up' : 'quiet'}>{b.enabled ? 'On' : 'Paused'}</Badge>
                  </h3>
                  <p className="meta">{describeBotTrigger(b)}</p>
                  <p className="meta">{describeBotTrade(b)}</p>
                </div>
                <Switch
                  checked={b.enabled}
                  disabled={busy}
                  label={`${b.enabled ? 'Pause' : 'Start'} bot ${b.name}`}
                  onChange={(enabled) => onAct('toggle-bot', '/api/bots', { action: 'toggle', id: b.id, enabled }, `Bot "${b.name}" ${enabled ? 'started' : 'paused'}.`)}
                />
              </header>
              <p className="meta">
                <Badge tone={STATUS_TONE(b.last_status)}>{STATUS_LABEL[b.last_status]}</Badge> {b.trades_count} trade{b.trades_count === 1 ? '' : 's'} opened
                {b.last_trade_at ? ` · last trade ${timeAgo(b.last_trade_at, now)}` : ''}
                {b.last_attempt_at ? ` · last check ${timeAgo(b.last_attempt_at, now)}` : ''}
              </p>
              {b.last_note && <p className="note">{b.last_note}</p>}
              <div className="actions">
                <button className="btn" disabled={busy || !b.enabled} onClick={() => onAct('run-bot', '/api/bots', { action: 'run', id: b.id })}>
                  Run now
                </button>
                <button
                  className="btn"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setF(fromBot(b));
                    setEditingId(b.id);
                  }}
                >
                  Edit
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remove bot "${b.name}"? Its run history is removed too.`)) {
                      void onAct('delete-bot', '/api/bots', { action: 'delete', id: b.id }, `Bot "${b.name}" deleted.`).then((ok) => {
                        if (ok && editingId === b.id) reset();
                      });
                    }
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {state.botRuns.length > 0 && (
        <Section title="Recent bot runs">
          <ul className="rows">
            {state.botRuns.slice(0, 12).map((r) => (
              <li key={r.id}>
                <Badge tone={r.ok ? 'up' : 'down'}>{r.ok ? 'Traded' : 'Failed'}</Badge>
                <div>
                  <b>{state.bots.find((b) => b.id === r.bot_id)?.name ?? 'Removed bot'}</b>
                  <span className="meta">{r.message}</span>
                </div>
                <span className="meta">{timeAgo(r.at, now)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <p className="meta">
        Bots use the same paper or live mode as your desk. Live bot trades need your own {venue} keys and live mode on (Settings → {state.viewer.role === 'member' ? 'Live trading' : 'Go live'}). A failed check (no cash, below the {marketVenue} minimum, price moved past the stop) is logged in Recent bot runs and no trade is opened.
      </p>
    </>
  );
}
