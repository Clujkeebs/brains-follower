// Automation presets and schedule wording. Shared by the worker (schedules, prompts) and the UI.

export interface AutomationPreset {
  key: string;
  name: string;
  text: string;
  instruction: string;
  every_minutes: number;
  daily_at: string;
  weekdays_only: boolean;
  allow_changes: boolean;
}

/** Ready-made automations a person can add with one press. Each can be edited after it is added. */
export const AUTOMATION_PRESETS: AutomationPreset[] = [
  {
    key: 'briefing',
    name: 'Morning briefing',
    text: 'A short plan for the day',
    instruction:
      'Give me a short morning briefing. Check my account, open trades, alerts and the latest signals. Say what needs my attention today and what you will watch. Do not change anything.',
    every_minutes: 0,
    daily_at: '08:00',
    weekdays_only: false,
    allow_changes: false,
  },
  {
    key: 'trade-check',
    name: 'Trade check',
    text: 'Looks at open trades and alerts',
    instruction:
      'Review my open trades and price alerts. Check the market price for each open trade. Tell me in a few sentences if a trade or alert needs attention, or if all is quiet. Do not change anything.',
    every_minutes: 60,
    daily_at: '',
    weekdays_only: false,
    allow_changes: false,
  },
  {
    key: 'triage',
    name: 'Signal triage',
    text: 'Reviews waiting signals and may trade the clear ones',
    instruction:
      'Review the latest signals that are waiting for a decision. For a clear buy or short signal that fits my settings and limits, open the trade. Ignore signals that are invalid or do not fit my rules. Change nothing else. Tell me what I did in a few sentences.',
    every_minutes: 30,
    daily_at: '',
    weekdays_only: false,
    allow_changes: true,
  },
  {
    key: 'wrap',
    name: 'Evening wrap',
    text: 'How the day went, on weekdays',
    instruction:
      'Give me an evening wrap. Use my trades, results and signals to say how the desk did today, what is still open, and what to check tomorrow. Do not change anything.',
    every_minutes: 0,
    daily_at: '21:00',
    weekdays_only: true,
    allow_changes: false,
  },
  {
    key: 'weekly-review',
    name: 'Weekly review',
    text: 'A deeper look back every week',
    instruction:
      'Give me a weekly review of my desk. Compare this week with the week before: results, win rate, best and worst trade, how the AI calls did at each confidence level, and which channels made and lost money. Say plainly what to change. Do not change anything.',
    every_minutes: 10080,
    daily_at: '',
    weekdays_only: false,
    allow_changes: false,
  },
  {
    key: 'stop-guard',
    name: 'Stop guard',
    text: 'Secures winning trades: breakeven stops',
    instruction:
      'Check my open trades. For each trade that is in profit by at least 1R (the profit is at least as large as the distance between its entry and its stop loss), move the stop loss to the entry price (breakeven) with move_stop, unless the stop is already at or past the entry. Do not close trades and change nothing else. Then tell me in a few sentences what you secured and what you left alone.',
    every_minutes: 60,
    daily_at: '',
    weekdays_only: false,
    allow_changes: true,
  },
];

/** How often a preset or custom automation runs, worded for people. */
export function scheduleText(a: { every_minutes: number; daily_at: string; weekdays_only?: boolean }): string {
  if (a.every_minutes > 0) {
    if (a.every_minutes === 60) return 'Every hour';
    if (a.every_minutes === 1440) return 'Every day';
    if (a.every_minutes % 1440 === 0) return `Every ${a.every_minutes / 1440} days`;
    if (a.every_minutes % 60 === 0) return `Every ${a.every_minutes / 60} hours`;
    return `Every ${a.every_minutes} minutes`;
  }
  return `${a.weekdays_only ? 'Weekdays' : 'Every day'} at ${a.daily_at || '08:00'} UTC`;
}
