import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtUsd } from '../lib/format';

/** Quick amounts offered in the picker. Any other amount can be typed in. */
export const BALANCE_PRESETS = [100, 500, 1000, 5000, 10000, 25000];
export const BALANCE_MIN = 10;
export const BALANCE_MAX = 100_000_000;

/** "$1,000" for whole dollars, "$2,500.50" when there are cents. */
export const money = (n: number) => fmtUsd(n, Number.isInteger(n) ? 0 : 2);

/**
 * Choose how much practice money is in the paper account. It always starts the practice
 * account again with the chosen amount, so the balance is exactly what was picked.
 */
export function BalanceDialog({ state, busy, onAct, onClose }: { state: AppState; busy: boolean; onAct: Act; onClose: () => void }) {
  const current = state.settings.starting_equity;
  const [preset, setPreset] = useState<number | null>(BALANCE_PRESETS.includes(current) ? current : null);
  const [custom, setCustom] = useState(BALANCE_PRESETS.includes(current) ? '' : String(current));
  const [working, setWorking] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const typed = custom.trim() !== '';
  const amount = typed ? Number(custom) : preset ?? NaN;
  const valid = Number.isFinite(amount) && amount >= BALANCE_MIN && amount <= BALANCE_MAX;
  const rounded = valid ? Math.round(amount * 100) / 100 : null;
  const open = state.positions.length;
  const closed = state.trades.length;
  const total = open + closed;
  const tradeSize = rounded === null ? null : Math.round(rounded * Math.min(100, Math.max(0, state.settings.position_size_pct))) / 100;
  const disabled = busy || working || rounded === null;

  const submit = async () => {
    if (disabled || rounded === null) return;
    setWorking(true);
    const done = await onAct('balance', '/api/paper/balance', { amount: rounded, reset: true }, `Practice balance set to ${money(rounded)}`);
    setWorking(false);
    if (done) onClose();
  };

  const tradesWords = `${open > 0 ? `${open} open trade${open === 1 ? '' : 's'} and ` : ''}${closed} finished trade${closed === 1 ? '' : 's'}`;

  return (
    <div
      className="modal-back"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !working) onClose();
      }}
    >
      <div className="modal balance-modal" role="dialog" aria-modal="true" aria-labelledby="balance-title" ref={box} tabIndex={-1}>
        <div>
          <h2 id="balance-title">Practice balance</h2>
          <p className="meta">Choose how much practice money is in your account. It is not real money.</p>
        </div>

        <div className="presets balance-presets" role="group" aria-label="Practice balance amounts">
          {BALANCE_PRESETS.map((n) => (
            <button
              key={n}
              type="button"
              className="preset"
              aria-pressed={!typed && preset === n}
              onClick={() => {
                setPreset(n);
                setCustom('');
              }}
            >
              <b className="num">{money(n)}</b>
            </button>
          ))}
        </div>

        <label className="field">
          <span>Or enter your own amount</span>
          <span className="input-unit">
            <input
              className="input num"
              type="number"
              inputMode="decimal"
              min={BALANCE_MIN}
              max={BALANCE_MAX}
              step={0.01}
              placeholder="e.g. 2500"
              value={custom}
              aria-invalid={typed && !valid}
              aria-describedby="balance-custom-help"
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <i>USD</i>
          </span>
          {typed && !valid ? (
            <small id="balance-custom-help" className="error-text" role="alert">
              Enter an amount between {money(BALANCE_MIN)} and {money(BALANCE_MAX)}.
            </small>
          ) : (
            <small id="balance-custom-help">
              Any amount from {money(BALANCE_MIN)} to {money(BALANCE_MAX)}.
            </small>
          )}
        </label>

        {rounded !== null && (
          <div className="consequence" aria-live="polite">
            <p>
              New balance: <b className="num">{fmtUsd(rounded)}</b>
            </p>
            {tradeSize !== null && state.settings.position_size_pct > 0 && (
              <p className="meta">
                With your current settings, one trade can use up to <span className="num">{fmtUsd(tradeSize)}</span>.
              </p>
            )}
          </div>
        )}

        {total > 0 ? (
          <div className="notice">
            <p>
              <b>This starts your practice account again.</b> It clears {tradesWords}, then sets your balance to {rounded !== null ? fmtUsd(rounded) : 'the new amount'}. Signals, settings and alerts stay.
            </p>
          </div>
        ) : (
          <p className="meta">Your practice account starts with {rounded !== null ? fmtUsd(rounded) : 'this amount'}.</p>
        )}

        <div className="modal-actions">
          <button className="btn" type="button" disabled={working} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="button" disabled={disabled} onClick={() => void submit()}>
            {working ? 'Setting…' : rounded !== null ? `Set balance to ${money(rounded)}` : 'Set balance'}
          </button>
        </div>
      </div>
    </div>
  );
}
