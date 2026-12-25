import { useEffect, useRef, useState } from 'react';
import { PRESETS } from '../config/presets';
import { fmtUsd } from '../lib/format';
import { BrandMark } from './BrandMark';

/** What a new person chooses before their desk is made. The server checks it again. */
export interface SetupChoices {
  starting_equity: number;
  preset: string;
  follow_new: boolean;
}

const AMOUNTS = [100, 500, 1000, 5000, 10000, 25000];
const MIN_CASH = 10;
const MAX_CASH = 100_000_000;
const dollars = (n: number) => fmtUsd(n, Number.isInteger(n) ? 0 : 2);

/** What a risk choice means for this much money, in dollars. */
export function riskInDollars(presetName: string, cash: number): string {
  const v = (PRESETS.find((p) => p.name === presetName) ?? PRESETS[1]).values;
  const size = (cash * Number(v.position_size_pct)) / 100;
  const cap = Number(v.risk_cap_pct);
  return cap >= 100
    ? `With ${dollars(cash)}, one trade uses all of it. One bad trade can lose a large part.`
    : `With ${dollars(cash)}, a trade uses up to ${dollars(size)} and is planned to lose about ${dollars((cash * cap) / 100)} at most if it hits its stop.`;
}

export function Setup({ name, onJoin, onSignOut }: { name: string; onJoin: (choices: SetupChoices) => Promise<string | null>; onSignOut: () => void }) {
  const [step, setStep] = useState(1);
  const [cash, setCash] = useState(1000);
  const [custom, setCustom] = useState('');
  const typed = custom.trim() !== '';
  const amount = typed ? Number(custom) : cash;
  const validCash = Number.isFinite(amount) && amount >= MIN_CASH && amount <= MAX_CASH;
  const chosen = validCash ? Math.round(amount * 100) / 100 : cash;
  const [preset, setPreset] = useState('Balanced');
  const [auto, setAuto] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  // Screen readers and keyboards continue at the new question.
  useEffect(() => {
    if (moved.current) title.current?.focus();
  }, [step]);
  const to = (n: number) => {
    moved.current = true;
    setError(null);
    setStep(n);
  };

  const finish = async () => {
    setBusy(true);
    setError(null);
    const msg = await onJoin({ starting_equity: chosen, preset, follow_new: auto });
    if (msg) {
      setError(msg);
      setBusy(false);
    }
  };

  return (
    <main className="boot">
      <div className="welcome setup">
        <div className="setup-top">
          <BrandMark />
          <span className="meta">Step {step} of 3</span>
        </div>
        <div className="setup-bar" aria-hidden="true">
          <i style={{ width: `${(step / 3) * 100}%` }} />
        </div>

        {step === 1 && (
          <>
            <h1 ref={title} tabIndex={-1}>
              {name ? `Welcome, ${name}` : 'Welcome'}
            </h1>
            <p className="lede">How much practice money do you want? Pick what you could really put in, so your results feel true to life.</p>
            <div className="presets" role="group" aria-label="Practice money">
              {AMOUNTS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className="preset"
                  aria-pressed={!typed && cash === n}
                  onClick={() => {
                    setCash(n);
                    setCustom('');
                  }}
                >
                  <b className="num">{dollars(n)}</b>
                </button>
              ))}
            </div>
            <label className="field">
              <span>Or choose your own amount</span>
              <span className="input-unit">
                <input
                  className="input num"
                  type="number"
                  inputMode="decimal"
                  min={MIN_CASH}
                  max={MAX_CASH}
                  step={0.01}
                  placeholder="e.g. 2500"
                  value={custom}
                  aria-invalid={typed && !validCash}
                  aria-describedby="setup-cash-help"
                  onChange={(e) => setCustom(e.target.value)}
                />
                <i>USD</i>
              </span>
              {typed && !validCash ? (
                <small id="setup-cash-help" className="error-text" role="alert">
                  Enter an amount between {dollars(MIN_CASH)} and {dollars(MAX_CASH)}.
                </small>
              ) : (
                <small id="setup-cash-help">
                  From {dollars(MIN_CASH)} to {dollars(MAX_CASH)}. You can change it at any time.
                </small>
              )}
            </label>
            <p className="note">It is not real. You cannot add or lose real money on this site.</p>
          </>
        )}

        {step === 2 && (
          <>
            <h1 ref={title} tabIndex={-1}>
              How much do you want to risk?
            </h1>
            <div className="presets one" role="group" aria-label="Risk">
              {PRESETS.map((p) => (
                <button key={p.name} type="button" className="preset" aria-pressed={preset === p.name} onClick={() => setPreset(p.name)}>
                  <b>{p.name}</b>
                  <span>{p.text}</span>
                </button>
              ))}
            </div>
            <p className="consequence" aria-live="polite">
              {riskInDollars(preset, chosen)}
            </p>
          </>
        )}

        {step === 3 && (
          <>
            <h1 ref={title} tabIndex={-1}>
              Who opens the trades?
            </h1>
            <div className="presets one" role="group" aria-label="Who opens the trades">
              <button type="button" className="preset" aria-pressed={auto} onClick={() => setAuto(true)}>
                <b>The desk does it for me</b>
                <span>A trade opens by itself when a signal is clear and the AI agrees, day and night.</span>
              </button>
              <button type="button" className="preset" aria-pressed={!auto} onClick={() => setAuto(false)}>
                <b>I approve each one</b>
                <span>You see each signal and press a button to open the trade.</span>
              </button>
            </div>
            <p className="note">You can change all of this later in Settings. The site owner can see your name and how many trades you have open. Practice results do not promise real profits, and nothing here is financial advice.</p>
          </>
        )}

        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="setup-nav">
          {step > 1 && (
            <button className="btn" type="button" disabled={busy} onClick={() => to(step - 1)}>
              Back
            </button>
          )}
          <button className="btn primary" type="button" disabled={busy || (step === 1 && !validCash)} onClick={() => (step < 3 ? to(step + 1) : void finish())}>
            {step < 3 ? 'Next' : busy ? 'Opening…' : 'Open my desk'}
          </button>
        </div>
        {step === 1 && (
          <button className="text-btn" onClick={onSignOut}>
            Sign out
          </button>
        )}
      </div>
    </main>
  );
}
