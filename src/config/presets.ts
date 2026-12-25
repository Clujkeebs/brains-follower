// Risk presets, used by Settings → Trading and by the desk agent.

export interface RiskPreset {
  name: string;
  text: string;
  values: {
    position_size_pct: string;
    risk_cap_pct: string;
    min_ai_confidence_pct: string;
    min_reward_risk: string;
    max_open_positions: string;
    max_trades_per_day: string;
  };
}

export const PRESETS: RiskPreset[] = [
  {
    name: 'Careful',
    text: 'Small trades. A stop loses about 1% of your cash.',
    values: { position_size_pct: '20', risk_cap_pct: '1', min_ai_confidence_pct: '70', min_reward_risk: '1.5', max_open_positions: '3', max_trades_per_day: '3' },
  },
  {
    name: 'Balanced',
    text: 'Medium trades. A stop loses about 2.5% of your cash.',
    values: { position_size_pct: '35', risk_cap_pct: '2.5', min_ai_confidence_pct: '60', min_reward_risk: '1', max_open_positions: '3', max_trades_per_day: '5' },
  },
  {
    name: 'All in',
    text: 'Every trade uses all your cash. No limits.',
    values: { position_size_pct: '100', risk_cap_pct: '100', min_ai_confidence_pct: '0', min_reward_risk: '0', max_open_positions: '0', max_trades_per_day: '0' },
  },
];
