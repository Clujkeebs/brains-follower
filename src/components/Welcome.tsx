import { useState } from 'react';
import type { SignupStatus } from '../lib/types';
import { BrandMark } from './BrandMark';
import { LockScreen } from './LockScreen';

export type Gate = { kind: 'signed-out'; signup: SignupStatus } | { kind: 'join'; signup: SignupStatus; name: string };

const NO_ROOM: Partial<Record<SignupStatus, string>> = {
  full: 'Every place is taken right now. If you already have an account, you can still sign in.',
  closed: 'New sign-ups are closed right now. If you already have an account, you can still sign in.',
};

export async function signOut(): Promise<void> {
  await fetch('/auth/freebuff/signout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
}

/** First screen for anyone who is not signed in. */
export function Welcome({ gate, onPassword, onJoin, onSignedOut }: { gate: Gate; onPassword: (password: string, remember: boolean) => Promise<string | null>; onJoin: () => Promise<string | null>; onSignedOut: () => void }) {
  const [owner, setOwner] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (gate.kind === 'signed-out' && (owner || gate.signup === 'off')) return <LockScreen onSubmit={onPassword} onBack={gate.signup === 'off' ? undefined : () => setOwner(false)} />;

  if (gate.kind === 'join') {
    const first = gate.name.trim().split(/\s+/)[0];
    const room = gate.signup === 'open';
    return (
      <main className="boot">
        <div className="welcome">
          <BrandMark />
          <h1>{room ? `Welcome${first ? `, ${first}` : ''}` : 'No places left'}</h1>
          {room ? (
            <>
              <p className="lede">Your desk starts with $1,000 of practice money. It opens trades at real Kraken prices when the AI agrees with a signal.</p>
              <ul className="points">
                <li>No real money can be used here.</li>
                <li>Practice results do not promise real profits. This is not financial advice.</li>
                <li>The site owner can see your name and how many trades you have open.</li>
              </ul>
              <button
                className="btn primary block"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(await onJoin());
                  setBusy(false);
                }}
              >
                {busy ? 'Creating…' : 'Create my desk'}
              </button>
            </>
          ) : (
            <p className="lede">{gate.signup === 'full' ? 'Every place is taken right now. Ask the owner to add more, then come back.' : 'New sign-ups are closed right now.'}</p>
          )}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <button
            className="text-btn"
            onClick={async () => {
              await signOut();
              onSignedOut();
            }}
          >
            Sign out
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="boot">
      <div className="welcome">
        <BrandMark />
        <h1>Practice trading Telegram signals</h1>
        <p className="lede">SignalDesk reads public crypto channels, asks an AI about each signal, and trades it with practice money at real prices.</p>
        {NO_ROOM[gate.signup] && <p className="notice warn">{NO_ROOM[gate.signup]}</p>}
        <a className="btn primary block" href="/auth/freebuff/signin?returnTo=/">
          Sign in with Freebuff
        </a>
        <p className="meta">New here? The same button makes your account. You can use Google, GitHub or Apple.</p>
        <button className="text-btn" onClick={() => setOwner(true)}>
          I own this site
        </button>
      </div>
    </main>
  );
}
