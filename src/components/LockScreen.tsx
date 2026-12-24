import { useState } from 'react';
import { BrandMark } from './BrandMark';

export function LockScreen({ onSubmit }: { onSubmit: (password: string, remember: boolean) => Promise<string | null> }) {
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="boot">
      <BrandMark />
      <div className="boot-title">BRAINS FOLLOWER</div>
      <div className="boot-sub">This desk is private. Enter the password to unlock it.</div>
      <form
        className="lock-form"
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
        <input type="text" name="username" autoComplete="username" value="owner" readOnly hidden />
        <input
          type="password"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Password"
          autoComplete="current-password"
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !value.trim()}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </form>
      <label className="lock-remember">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
        <span>Remember me on this device (cookie for 180 days)</span>
      </label>
      {error && <div className="boot-error">{error}</div>}
    </div>
  );
}
