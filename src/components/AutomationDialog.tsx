import { useEffect, useRef, useState } from 'react';
import { AUTOMATION_PRESETS, scheduleText, type AutomationPreset } from '../config/automations';
import type { Automation } from '../lib/types';

/** The fields the server expects for create/update. */
export interface AutomationForm {
  name: string;
  instruction: string;
  every_minutes: number;
  daily_at: string;
  weekdays_only: boolean;
  allow_changes: boolean;
}

const FREQUENCIES: Array<{ key: string; label: string; every: number }> = [
  { key: '15', label: 'Every 15 minutes', every: 15 },
  { key: '30', label: 'Every 30 minutes', every: 30 },
  { key: '60', label: 'Every hour', every: 60 },
  { key: '120', label: 'Every 2 hours', every: 120 },
  { key: '240', label: 'Every 4 hours', every: 240 },
  { key: '720', label: 'Every 12 hours', every: 720 },
  { key: 'daily', label: 'Every day at…', every: 0 },
  { key: 'weekdays', label: 'Weekdays at…', every: 0 },
];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const initialWhen = (a: Automation | null): string => {
  if (!a) return 'daily';
  if (a.every_minutes > 0) return String(a.every_minutes);
  return a.weekdays_only ? 'weekdays' : 'daily';
};

/** Create or edit one automation. `presetKey` fills the form from a ready-made automation. */
export function AutomationDialog({
  initial,
  presetKey,
  live,
  busy,
  onSave,
  onClose,
}: {
  initial: Automation | null;
  presetKey: string | null;
  live: boolean;
  busy: boolean;
  onSave: (form: AutomationForm) => Promise<boolean>;
  onClose: () => void;
}) {
  const preset: AutomationPreset | null = !initial && presetKey ? AUTOMATION_PRESETS.find((p) => p.key === presetKey) ?? null : null;
  const start: Automation | AutomationPreset | null = initial ?? preset;
  const [name, setName] = useState(start?.name ?? '');
  const [instruction, setInstruction] = useState(start?.instruction ?? '');
  const [when, setWhen] = useState(initial ? initialWhen(initial) : preset ? (preset.every_minutes > 0 ? String(preset.every_minutes) : preset.weekdays_only ? 'weekdays' : 'daily') : 'daily');
  const [time, setTime] = useState((initial?.daily_at || preset?.daily_at || '08:00').slice(0, 5));
  const [allowChanges, setAllowChanges] = useState(start?.allow_changes === true);
  const [picked, setPicked] = useState<string | null>(preset?.key ?? null);
  const [working, setWorking] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !working) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, working]);

  const applyPreset = (p: AutomationPreset) => {
    setPicked(p.key);
    setName(p.name);
    setInstruction(p.instruction);
    setWhen(p.every_minutes > 0 ? String(p.every_minutes) : p.weekdays_only ? 'weekdays' : 'daily');
    setTime(p.daily_at || '08:00');
    setAllowChanges(p.allow_changes);
  };

  // A custom repeat (made by the agent or an older edit) stays selectable in the list.
  const options = [...FREQUENCIES];
  if (!options.some((o) => o.key === when)) {
    const every = Number(when);
    options.splice(6, 0, { key: when, label: scheduleText({ every_minutes: every, daily_at: '' }), every });
  }
  const isDaily = when === 'daily' || when === 'weekdays';
  const every = isDaily ? 0 : Number(when);
  const cleanName = name.trim();
  const cleanText = instruction.trim();
  const nameOk = cleanName.length > 0 && cleanName.length <= 60;
  const textOk = cleanText.length > 0 && cleanText.length <= 600;
  const timeOk = !isDaily || TIME.test(time);
  const disabled = busy || working || !nameOk || !textOk || !timeOk;

  const submit = async () => {
    if (disabled) return;
    setWorking(true);
    const ok = await onSave({
      name: cleanName,
      instruction: cleanText,
      every_minutes: every,
      daily_at: isDaily ? time : '',
      weekdays_only: when === 'weekdays',
      // In live mode the box is locked. Editing another field must keep the stored choice, which
      // starts working again as soon as the desk is back on practice money.
      allow_changes: live ? initial?.allow_changes === true : allowChanges,
    });
    setWorking(false);
    if (ok) onClose();
  };

  return (
    <div
      className="modal-back"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !working) onClose();
      }}
    >
      <div className="modal auto-modal" role="dialog" aria-modal="true" aria-labelledby="auto-title" ref={box} tabIndex={-1}>
        <div>
          <h2 id="auto-title">{initial ? 'Edit automation' : 'New automation'}</h2>
          <p className="meta">The agent runs this task by itself on your desk. Each run shows its result here.</p>
        </div>

        {!initial && (
          <div className="presets" role="group" aria-label="Ready-made automations">
            {AUTOMATION_PRESETS.map((p) => (
              <button key={p.key} type="button" className="preset" aria-pressed={picked === p.key} onClick={() => applyPreset(p)}>
                <b>{p.name}</b>
                <span>{p.text}</span>
              </button>
            ))}
          </div>
        )}

        <label className="field">
          <span>Name</span>
          <input className="input" value={name} maxLength={60} autoComplete="off" placeholder="For example: Morning briefing" onChange={(e) => setName(e.target.value)} />
        </label>

        <label className="field">
          <span>What should the agent do?</span>
          <textarea
            className="input"
            rows={4}
            maxLength={600}
            value={instruction}
            placeholder="For example: Check my open trades and alerts, then tell me what needs attention. Do not change anything."
            onChange={(e) => setInstruction(e.target.value)}
          />
          <small>
            {textOk || cleanText.length === 0 ? `${cleanText.length}/600 letters. Write it as a task for one run.` : 'Keep the instruction under 600 letters.'}
          </small>
        </label>

        <div className={`auto-sched ${isDaily ? '' : 'one'}`}>
          <label className="field">
            <span>When</span>
            <select className="input" value={when} onChange={(e) => setWhen(e.target.value)}>
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {isDaily && (
            <label className="field">
              <span>Time (UTC)</span>
              <input className="input" type="time" value={time} aria-invalid={!timeOk} onChange={(e) => setTime(e.target.value)} />
            </label>
          )}
        </div>

        <label className="check big">
          <input type="checkbox" checked={allowChanges && !live} disabled={live} onChange={(e) => setAllowChanges(e.target.checked)} />
          <span>
            <b>Let this automation make changes</b>
            <small>
              {live
                ? 'Real money is on, so automations only read your desk. Switch to practice mode to let one trade or change settings.'
                : 'It can open or close trades, change settings, alerts and automations on its own, using practice money only. Keep it off for reports and checks.'}
            </small>
          </span>
        </label>

        <p className="meta">Automations run with the background check (about every minute) while this site is scheduled. You can also press Run now at any time.</p>

        <div className="modal-actions">
          <button className="btn" type="button" disabled={working} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={disabled} onClick={() => void submit()}>
            {working ? 'Saving…' : initial ? 'Save changes' : 'Add automation'}
          </button>
        </div>
      </div>
    </div>
  );
}
