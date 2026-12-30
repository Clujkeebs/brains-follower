import type { AppState, Settings } from '../lib/types';
import { Section, Dot, type Tone } from './ui';

export interface Guard {
  label: string;
  value: string;
  /** True when the guard is actively limiting or protecting the desk. */
  on: boolean;
  tone: Tone;
}

/**
 * Every code-enforced desk rule in plain words, straight from the saved settings. Used by the
 * Desk risk-controls panel so the owner can see what stops a trade without opening Settings.
 */
export function riskGuards(s: Settings, venue: string): Guard[] {
  const on = (yes: boolean): { on: boolean; tone: Tone } => (yes ? { on: true, tone: 'up' } : { on: false, tone: 'quiet' });
  const hoursOn = !(s.trading_hours_start_utc === s.trading_hours_end_utc || ((s.trading_hours_start_utc ?? 0) === 0 && (s.trading_hours_end_utc ?? 24) === 24));
  const guards: Guard[] = [
    { label: 'Auto-follow', value: s.follow_new ? 'On: trades the AI approves' : 'Off: you approve each trade', ...on(!!s.follow_new) },
    {
      label: 'Daily loss stop',
      value: (s.max_daily_loss_pct ?? 0) > 0 ? `No new trades after −${s.max_daily_loss_pct}% today` : 'Off',
      ...on((s.max_daily_loss_pct ?? 0) > 0),
    },
    {
      label: 'Most open at once',
      value: (s.max_open_positions ?? 0) > 0 ? `${s.max_open_positions} trade${s.max_open_positions === 1 ? '' : 's'}` : 'No limit',
      ...on((s.max_open_positions ?? 0) > 0),
    },
    {
      label: 'Most new trades a day',
      value: (s.max_trades_per_day ?? 0) > 0 ? `${s.max_trades_per_day} a day` : 'No limit',
      ...on((s.max_trades_per_day ?? 0) > 0),
    },
    {
      label: 'AI confidence floor',
      value: (s.min_ai_confidence_pct ?? 0) > 0 ? `At least ${s.min_ai_confidence_pct}% sure` : 'Any AI yes',
      ...on((s.min_ai_confidence_pct ?? 0) > 0),
    },
    {
      label: 'Reward:risk floor',
      value: (s.min_reward_risk ?? 0) > 0 ? `At least ${s.min_reward_risk}× the risk` : 'Off',
      ...on((s.min_reward_risk ?? 0) > 0),
    },
    {
      label: 'Signal age limit',
      value: (s.max_signal_age_min ?? 0) > 0 ? `Skip signals older than ${s.max_signal_age_min} min` : 'Off',
      ...on((s.max_signal_age_min ?? 0) > 0),
    },
    {
      label: 'Channel cooldown',
      value: (s.channel_cooldown_min ?? 0) > 0 ? `${s.channel_cooldown_min} min between trades` : 'Off',
      ...on((s.channel_cooldown_min ?? 0) > 0),
    },
    {
      label: 'Auto-trade hours',
      value: hoursOn ? `${s.trading_hours_start_utc}:00–${s.trading_hours_end_utc}:00 UTC` : 'Around the clock',
      ...on(hoursOn),
    },
    {
      label: 'Coin blocklist',
      value: (s.blocked_coins ?? '').trim() ? `Never: ${(s.blocked_coins ?? '').trim()}` : 'Empty',
      ...on(!!(s.blocked_coins ?? '').trim()),
    },
    {
      label: 'Coin allowlist',
      value: (s.allowed_coins ?? '').trim() ? `Only: ${(s.allowed_coins ?? '').trim()}` : 'Every coin',
      ...on(!!(s.allowed_coins ?? '').trim()),
    },
    {
      label: 'AI offline fallback',
      value: s.heuristic_fallback ? 'Rule fallback makes the call' : 'Off: no AI, no trade',
      ...on(!!s.heuristic_fallback),
      tone: s.heuristic_fallback ? 'info' : 'quiet',
    },
    {
      label: 'Venue and mode',
      value: s.mode === 'live' ? `Live money on ${venue}` : `Paper at ${venue} prices`,
      on: s.mode === 'live',
      tone: s.mode === 'live' ? 'warn' : 'info',
    },
  ];
  return guards;
}

/** Compact read-only panel of the guards that decide which signals become trades. */
export function RiskControls({ state, go }: { state: AppState; go: (to: string) => void }) {
  const guards = riskGuards(state.settings, state.exchange.name);
  const active = guards.filter((g) => g.on && g.label !== 'Venue and mode').length;
  return (
    <Section
      title="Risk controls"
      aside={
        <span className="risk-head">
          <span className="meta">{active} active</span>
          <button type="button" className="text-btn" onClick={() => go('settings/trading')}>
            Edit rules
          </button>
        </span>
      }
    >
      <ul className="risk-grid" aria-label="Desk rules in force">
        {guards.map((g) => (
          <li key={g.label} className={g.on ? 'is-on' : ''}>
            <Dot tone={g.tone} />
            <span className="risk-label">{g.label}</span>
            <span className="risk-value">{g.value}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
