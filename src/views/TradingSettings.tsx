import { useState } from 'react';
import type { AppState, Settings } from '../lib/types';
import type { Act } from '../lib/api';
import { BalanceDialog } from '../components/BalanceDialog';
import { FeeSimulator } from '../components/FeeSimulator';
import { PRESETS, type RiskPreset } from '../config/presets';
import { normalizeMaxLeverage } from '../config/settings';
import { allocateTakeProfits } from '../lib/engine';
import { fmtUsd } from '../lib/format';

/** Editable copy of the trading settings, as typed text. */
export interface Draft {
  follow_new: boolean;
  position_size_pct: string;
  risk_cap_pct: string;
  max_leverage: string;
  min_ai_confidence_pct: string;
  min_reward_risk: string;
  max_open_positions: string;
  max_trades_per_day: string;
  tp_weights: string;
  custom_rules: string;
  fee_pct: string;
  maker_fee_pct: string;
  slippage_bps: string;
  poll_interval_sec: string;
}

export function toDraft(s: Settings): Draft {
  return {
    follow_new: s.follow_new,
    position_size_pct: String(s.position_size_pct),
    risk_cap_pct: String(s.risk_cap_pct),
    max_leverage: String(s.max_leverage),
    min_ai_confidence_pct: String(s.min_ai_confidence_pct ?? 0),
    min_reward_risk: String(s.min_reward_risk ?? 0),
    max_open_positions: String(s.max_open_positions ?? 0),
    max_trades_per_day: String(s.max_trades_per_day ?? 0),
    tp_weights: s.tp_weights.join(', '),
    custom_rules: s.custom_rules ?? '',
    fee_pct: String(s.fee_pct),
    maker_fee_pct: String(s.maker_fee_pct),
    slippage_bps: String(s.slippage_bps),
    poll_interval_sec: String(s.poll_interval_sec),
  };
}

const parseWeights = (v: string) =>
  v
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);

/** Blank or non-numeric text becomes NaN, which the server rejects with a clear message. */
const num = (v: string) => (v.trim() === '' ? NaN : Number(v));

export function fromDraft(d: Draft): Record<string, unknown> {
  return {
    follow_new: d.follow_new,
    position_size_pct: num(d.position_size_pct),
    risk_cap_pct: num(d.risk_cap_pct),
    max_leverage: num(d.max_leverage),
    min_ai_confidence_pct: num(d.min_ai_confidence_pct),
    min_reward_risk: num(d.min_reward_risk),
    max_open_positions: num(d.max_open_positions),
    max_trades_per_day: num(d.max_trades_per_day),
    tp_weights: parseWeights(d.tp_weights),
    custom_rules: d.custom_rules,
    fee_pct: num(d.fee_pct),
    maker_fee_pct: num(d.maker_fee_pct),
    slippage_bps: num(d.slippage_bps),
    poll_interval_sec: num(d.poll_interval_sec),
  };
}

type RiskFields = RiskPreset['values'];

export function matchPreset(d: Draft): string | null {
  return PRESETS.find((p) => (Object.keys(p.values) as Array<keyof RiskFields>).every((k) => Number(d[k]) === Number(p.values[k])))?.name ?? null;
}

function NumField({ label, help, unit, value, onChange, min, max, step = 1 }: { label: string; help: string; unit?: string; value: string; onChange: (v: string) => void; min: number; max: number; step?: number }) {
  return (
    <label className="field">
      <span>{label}</span>
      <span className="input-unit">
        <input className="input num" type="number" inputMode="decimal" min={min} max={max} step={step} value={value} onChange={(e) => onChange(e.target.value)} />
        {unit && <i>{unit}</i>}
      </span>
      <small>{help}</small>
    </label>
  );
}

export function TradingSettings({ state, busy, onAct, draft, setDraft }: { state: AppState; busy: boolean; onAct: Act; draft: Draft | null; setDraft: (d: Draft | null) => void }) {
  const [balanceOpen, setBalanceOpen] = useState(false);
  const saved = toDraft(state.settings);
  const d = draft ?? saved;
  const dirty = JSON.stringify(d) !== JSON.stringify(saved);
  const set = (patch: Partial<Draft>) => setDraft({ ...d, ...patch });
  const preset = matchPreset(d);
  const member = state.viewer.role === 'member';
  const live = state.settings.mode === 'live';
  const venue = state.exchange.name;
  const perp = state.exchange.kind === 'perp';
  const free = live ? state.exchange.cash?.total ?? null : state.account.freePaperCash;
  const spend = free === null ? null : (free * Math.min(100, Math.max(0, Number(d.position_size_pct) || 0))) / 100;
  const cap = Number(d.risk_cap_pct) || 0;
  const lev = normalizeMaxLeverage(d.max_leverage);
  const weights = parseWeights(d.tp_weights).filter((x) => Number.isFinite(x) && x > 0);

  return (
    <>
    <form
      className="form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await onAct('save-settings', '/api/settings', fromDraft(d), 'Settings saved')) setDraft(null);
      }}
    >
      <label className="check big">
        <input type="checkbox" checked={d.follow_new} onChange={(e) => set({ follow_new: e.target.checked })} />
        <span>
          <b>Trade automatically</b>
          <small>Opens a trade when a signal is clear and the AI agrees. When off, you approve each one.</small>
        </span>
      </label>

      <fieldset>
        <legend>How much to risk</legend>
        <div className="presets">
          {PRESETS.map((p) => (
            <button key={p.name} type="button" className="preset" aria-pressed={preset === p.name} onClick={() => set(p.values)}>
              <b>{p.name}</b>
              <span>{p.text}</span>
            </button>
          ))}
        </div>
        {spend !== null && (
          <p className="consequence">
            With {fmtUsd(free)} free, the next trade opens up to <b className="num">{fmtUsd(spend)}</b> notional
            {lev > 1 ? (
              live && perp ? (
                <>
                  {' '}
                  at up to <b className="num">{lev}x</b> leverage (margin tied: <b className="num">{fmtUsd(spend / lev)}</b>)
                </>
              ) : (
                <>
                  {' '}
                  at up to <b className="num">{Math.min(lev, 10)}x</b> leverage on Kraken (margin tied from{' '}
                  <b className="num">{fmtUsd(spend / Math.min(lev, 10))}</b>
                  {lev > 10 ? `; Kraken lists at most 10x, your cap is ${lev}x` : ''})
                </>
              )
            ) : live && !perp ? (
              ' at 1x cash only'
            ) : (
              ' at 1x leverage'
            )}
            {cap < 100 && free !== null ? (
              <>
                {' '}
                and is made smaller if a stop would lose more than <b className="num">{fmtUsd((free * cap) / 100)}</b>
              </>
            ) : null}
            .
          </p>
        )}
        <div className="grid">
          <NumField label="Size of each trade" unit="% of free cash" min={1} max={100} value={d.position_size_pct} onChange={(v) => set({ position_size_pct: v })} help="100% puts everything in one trade." />
          <NumField label="Most to lose at the stop" unit="% of free cash" min={0.1} max={100} step={0.1} value={d.risk_cap_pct} onChange={(v) => set({ risk_cap_pct: v })} help="Shrinks the trade to stay under this. 100% means no limit." />
          <NumField label="Most leverage per trade" unit="× max" min={1} max={20} value={d.max_leverage} onChange={(v) => set({ max_leverage: v })} help={`Every trade uses the most leverage ${live ? venue : 'Kraken'} lists for the coin, up to this cap. Kraken lists at most 10x on any pair (BTC/USD is 10x); only Bybit perpetuals reach 20x. Higher leverage raises risk and can lose the margin quickly.${live && !perp ? ' 1 = cash only, no shorts.' : ' 1 = no leverage.'}`} />
          <NumField label="AI must be at least" unit="% sure" min={0} max={100} value={d.min_ai_confidence_pct} onChange={(v) => set({ min_ai_confidence_pct: v })} help="0 accepts any AI yes." />
          <NumField label="Smallest reward for the risk" unit="× the risk" min={0} max={100} step={0.1} value={d.min_reward_risk} onChange={(v) => set({ min_reward_risk: v })} help="Distance to the first target, compared with the stop. 0 is off." />
          <NumField label="Most trades open at once" min={0} max={50} value={d.max_open_positions} onChange={(v) => set({ max_open_positions: v })} help="0 means no limit." />
          <NumField label="Most new trades a day" min={0} max={100} value={d.max_trades_per_day} onChange={(v) => set({ max_trades_per_day: v })} help="Counted by UTC day. 0 means no limit." />
        </div>
        <p className="meta">
          Trades you open by hand (trade ticket, bots or agent) use the amount and leverage you give them there. Paper trades are perp style (margin × leverage = notional) and allow shorts on every paper coin, with at least 2x where Kraken lists no margin. Signals the desk follows (automatically or with Approve &amp; follow) keep Kraken&apos;s pair limits: the most leverage Kraken lists for the pair (1x where Kraken lists no margin), and short signals there are skipped. {perp ? `Live trades are ${venue} perpetuals: long and short from 1x.` : 'Live shorts need Kraken spot margin.'} The stop must sit before the approximate liquidation price.
        </p>
      </fieldset>

      {!member && <fieldset>
        <legend>Your own rules for the AI</legend>
        <label className="field">
          <span className="sr-only">Rules in your own words</span>
          <textarea className="input" rows={4} maxLength={1000} value={d.custom_rules} onChange={(e) => set({ custom_rules: e.target.value })} placeholder="Only trade BTC and ETH. Skip if the price has already moved most of the way to the first target." />
          <small>The AI reads this before every decision. It can misjudge, so use the limits above for anything strict.</small>
        </label>
      </fieldset>}

      <fieldset>
        <legend>{member ? 'Selling, fees and cash' : 'Selling, fees and timing'}</legend>
        <div className="grid">
          <label className="field">
            <span>Sold at each target (%)</span>
            <input className="input num" value={d.tp_weights} onChange={(e) => set({ tp_weights: e.target.value })} placeholder="50, 30" />
            <small>With 3 targets: {allocateTakeProfits(3, weights).join('%, ')}%. The last target sells the rest.</small>
          </label>
          {!member && <NumField label="Read channels every" unit="seconds" min={30} max={3600} value={d.poll_interval_sec} onChange={(v) => set({ poll_interval_sec: v })} help="120 stays inside the free database limit." />}
          <NumField label="Taker fee (market orders and exits)" unit="%" min={0} max={1} step={0.01} value={d.fee_pct} onChange={(v) => set({ fee_pct: v })} help={member ? 'Taken from your results, as on a real account. Charged on the leveraged notional per side.' : `Taken from paper results and live fee estimates. Charged on the leveraged notional per side. Check your own ${venue} fee level.`} />
          <NumField label="Maker fee (limit orders)" unit="%" min={0} max={1} step={0.01} value={d.maker_fee_pct} onChange={(v) => set({ maker_fee_pct: v })} help="A resting paper limit order fills as a maker and pays this fee on the notional. Live fills use the taker fee above (check your own exchange fee level)." />
          <NumField label="Paper slippage" unit="bps" min={0} max={100} step={1} value={d.slippage_bps} onChange={(v) => set({ slippage_bps: v })} help="Each paper market entry and manual close is this much worse than the shown price (100 bps = 1%). 0 = off. Applies to the trade ticket, bots, automatic follows and member copies." />
          <div className="field balance-field">
            <span>Practice balance</span>
            <div className="input-row">
              <b className="balance-now num">{fmtUsd(state.settings.starting_equity)}</b>
              <button className="btn" type="button" disabled={live} onClick={() => setBalanceOpen(true)} aria-describedby="practice-balance-help">
                Change balance
              </button>
            </div>
            <small id="practice-balance-help">
              {live ? `Live trading uses your ${venue} balance. Switch to paper mode to change this.` : 'Choose any amount. It starts your practice account again with that balance, so open and finished trades are cleared.'}
            </small>
          </div>
        </div>
      </fieldset>

      {dirty && (
        <div className="savebar" role="status">
          <span>Unsaved changes</span>
          <button type="button" className="btn" onClick={() => setDraft(null)}>
            Discard
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            Save
          </button>
        </div>
      )}
    </form>
    <FeeSimulator feePct={num(d.fee_pct)} makerFeePct={num(d.maker_fee_pct)} slippageBps={num(d.slippage_bps)} />
    {balanceOpen && <BalanceDialog state={state} busy={busy} onAct={onAct} onClose={() => setBalanceOpen(false)} />}
    </>
  );
}
