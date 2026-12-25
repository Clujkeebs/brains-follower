import { useState } from 'react';
import type { SignupStatus } from '../lib/types';
import { BrandMark } from './BrandMark';
import { LockScreen } from './LockScreen';
import { Setup, type SetupChoices } from './Setup';

export type Gate = { kind: 'signed-out'; signup: SignupStatus } | { kind: 'join'; signup: SignupStatus; name: string };

const NO_ROOM: Partial<Record<SignupStatus, string>> = {
  full: 'Every place is taken right now. If you already have an account, you can still sign in.',
  closed: 'New sign-ups are closed right now. If you already have an account, you can still sign in.',
};

export async function signOut(): Promise<void> {
  await fetch('/auth/freebuff/signout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
}

/** First screen for anyone who is not signed in. */
export function Welcome({ gate, onPassword, onJoin, onSignedOut }: { gate: Gate; onPassword: (password: string, remember: boolean) => Promise<string | null>; onJoin: (choices: SetupChoices) => Promise<string | null>; onSignedOut: () => void }) {
  const [owner, setOwner] = useState(false);

  if (gate.kind === 'signed-out' && (owner || gate.signup === 'off')) return <LockScreen onSubmit={onPassword} onBack={gate.signup === 'off' ? undefined : () => setOwner(false)} />;

  if (gate.kind === 'join') {
    const first = gate.name.trim().split(/\s+/)[0];
    const leave = async () => {
      await signOut();
      onSignedOut();
    };
    if (gate.signup === 'open') return <Setup name={first} onJoin={onJoin} onSignOut={() => void leave()} />;
    return (
      <main className="boot">
        <div className="welcome">
          <BrandMark />
          <h1>{gate.signup === 'full' ? 'No places left' : 'Sign-ups are closed'}</h1>
          <p className="lede">{gate.signup === 'full' ? 'Every place is taken right now. Ask the owner to add more, then come back.' : 'The owner is not taking new people right now.'}</p>
          <button className="text-btn" onClick={() => void leave()}>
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
        <p className="lede">Learn how signals really turn out, without risking your money.</p>
        <ol className="how">
          <li>
            <b>A channel posts a signal</b>
            <span>SignalDesk reads public crypto channels day and night.</span>
          </li>
          <li>
            <b>An AI checks it</b>
            <span>It says buy or skip, and tells you why.</span>
          </li>
          <li>
            <b>You practice the trade</b>
            <span>Your practice money buys at the real Kraken price.</span>
          </li>
        </ol>
        {NO_ROOM[gate.signup] && <p className="notice warn">{NO_ROOM[gate.signup]}</p>}
        <a className="btn primary block" href="/auth/freebuff/signin?returnTo=/">
          Sign in with Freebuff
        </a>
        <p className="meta">New here? The same button makes your account. Then three quick questions, and your desk is ready.</p>
        <button className="text-btn" onClick={() => setOwner(true)}>
          I own this site
        </button>
      </div>
    </main>
  );
}
