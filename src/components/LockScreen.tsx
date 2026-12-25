import { useState } from 'react';
import { BrandMark } from './BrandMark';

export function LockScreen({ onSubmit, onBack }: { onSubmit: (password: string, remember: boolean) => Promise<string | null>; onBack?: () => void }) {
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(true);
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <main className="boot">
      <form
        className="lock"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!value.trim() || busy) return;
          setBusy(true);
          setError(null);
          const msg = await onSubmit(value, remember);
          if (msg) {
            setError(msg);
            setBusy(false);
          }
        }}
      >
        <BrandMark />
        <h1>Unlock your desk</h1>
        <input type="text" name="username" autoComplete="username" value="owner" readOnly hidden />
        <label className="field">
          <span>Password</span>
          <span className="input-row">
            <input
              className="input"
              type={show ? 'text' : 'password'}
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="current-password"
              aria-invalid={error !== null}
              aria-describedby={error ? 'lock-error' : undefined}
            />
            <button type="button" className="btn" onClick={() => setShow((v) => !v)} aria-pressed={show}>
              {show ? 'Hide' : 'Show'}
            </button>
          </span>
        </label>
        {error && (
          <p className="error-text" id="lock-error" role="alert">
            {error}
          </p>
        )}
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>Stay unlocked on this device for 180 days</span>
        </label>
        <button className="btn primary block" type="submit" disabled={busy || !value.trim()}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
        {onBack && (
          <button className="text-btn" type="button" onClick={onBack}>
            Back to sign in
          </button>
        )}
      </form>
    </main>
  );
}
