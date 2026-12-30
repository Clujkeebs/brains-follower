import type { ReactNode } from 'react';
import type { AiCallPass, AppState, PositionRow, SignalRow } from '../lib/types';
import type { Act } from '../lib/api';
import { fmtPrice, fmtSignedUsd, fmtTime } from '../lib/format';
import { Badge, Facts, type Tone } from './ui';
import { providerLabel, shortModel, sourceIsTerminal, sourceName } from './shared';

/** What the desk did with a post, in words the owner uses. */
export const OUTCOME: Record<string, { label: string; tone: Tone }> = {
  followed: { label: 'Trade opened', tone: 'up' },
  needs_review: { label: 'Needs your review', tone: 'warn' },
  backfill: { label: 'History', tone: 'quiet' },
  notice: { label: 'Trade update', tone: 'info' },
  ignored: { label: 'Chat', tone: 'quiet' },
  ignored_manual: { label: 'You ignored it', tone: 'quiet' },
  skipped_duplicate: { label: 'Repeat, skipped', tone: 'quiet' },
  skipped_no_cash: { label: 'No free cash', tone: 'warn' },
  skipped_spot_short: { label: 'Short, skipped', tone: 'quiet' },
  skipped_no_price: { label: 'Not on Kraken', tone: 'warn' },
  skipped_invalid: { label: 'Skipped', tone: 'warn' },
  not_followed: { label: 'Not traded', tone: 'quiet' },
  ai_skipped: { label: 'AI skipped it', tone: 'down' },
  ai_unavailable: { label: 'AI did not answer', tone: 'warn' },
  follow_error: { label: 'Follow error, will retry', tone: 'warn' },
  live_failed: { label: 'Kraken order failed', tone: 'down' },
  reset: { label: 'Cleared by reset', tone: 'quiet' },
  new: { label: 'New', tone: 'info' },
};

/** A followed signal shows what became of its trade, not only that one was opened. */
export function tradeOutcome(trade: PositionRow | undefined): { label: string; tone: Tone } | null {
  if (!trade) return null;
  if (trade.status === 'open') return { label: 'Trade open', tone: 'info' };
  if (trade.status === 'pending') return { label: 'Order waiting', tone: 'info' };
  if (trade.status === 'closed') {
    const pnl = trade.realized_pnl;
    return { label: `${pnl > 0 ? 'Won' : pnl < 0 ? 'Lost' : 'Closed'} ${fmtSignedUsd(pnl)}`, tone: pnl > 0 ? 'up' : pnl < 0 ? 'down' : 'quiet' };
  }
  return trade.status === 'rejected' ? { label: 'Order rejected', tone: 'down' } : { label: 'Order never filled', tone: 'quiet' };
}

/** Notes from the order check carry model names and codes for the log. The card shows only the reason. */
export function plainNote(note: string): string {
  const m = note.match(/AI fill rescue: CANCEL \([^)]*\)\s*\S\s*(.*?)[.\s]*Old pending order cancelled\.?$/s);
  return m ? `The AI cancelled this order. ${m[1]}.` : note;
}

const PARTS_MISSING = ['Pair not found', 'Stop loss not found', 'No take profit found', 'No entry price and no CMP/market keyword'];
const APPROVABLE = ['needs_review', 'not_followed', 'skipped_no_price', 'skipped_invalid', 'skipped_no_cash', 'ai_skipped', 'ai_unavailable', 'follow_error'];
const IGNORABLE = ['needs_review', 'ai_skipped', 'ai_unavailable'];

function Pass({ step, pass }: { step: string; pass: AiCallPass }) {
  return (
    <li>
      <b>
        {step}: {pass.call === 'execute' ? 'take the trade' : 'skip'}, {Math.round(pass.confidence * 100)}% sure
      </b>
      <p>{pass.reason}</p>
      <span className="meta">{pass.model ? shortModel(pass.model) : providerLabel(pass.provider)}</span>
    </li>
  );
}

function Images({ sig }: { sig: SignalRow }) {
  const images = sig.post?.images ?? [];
  if (images.length === 0) return null;
  return (
    <div className="images">
      {images.slice(0, 4).map((u, i) => {
        const src = `/api/image?u=${encodeURIComponent(u)}`;
        return (
          <a key={i} href={src} target="_blank" rel="noreferrer noopener">
            <img src={src} alt={`Image ${i + 1} from post ${sig.message_id}`} loading="lazy" referrerPolicy="no-referrer" />
          </a>
        );
      })}
    </div>
  );
}

function PostText({ sig }: { sig: SignalRow }) {
  const text = sig.post?.text?.trim();
  return (
    <>
      {text ? <p className="post-text">{text}</p> : (sig.post?.images?.length ?? 0) === 0 ? <p className="post-text">(empty post)</p> : null}
      <Images sig={sig} />
    </>
  );
}

export function SignalCard({ sig, state, busy, onAct, onOpenTrades }: { sig: SignalRow; state: AppState; busy: boolean; onAct: Act; onOpenTrades: () => void }) {
  const live = state.settings.mode === 'live';
  const venue = state.exchange.name;
  const perp = state.exchange.kind === 'perp';
  const { terminals } = state;
  const fromTerminal = sourceIsTerminal(sig.channel, terminals);
  const source = sourceName(sig.channel, terminals);
  const trade = sig.follow_status === 'followed' ? [...state.positions, ...state.trades].find((p) => p.signal_id === sig.id) : undefined;
  const venueOutcome =
    sig.follow_status === 'skipped_no_price'
      ? { label: `Not on ${venue}`, tone: 'warn' as Tone }
      : sig.follow_status === 'live_failed'
        ? { label: `${venue} order failed`, tone: 'down' as Tone }
        : undefined;
  const outcome = tradeOutcome(trade) ?? venueOutcome ?? OUTCOME[sig.follow_status] ?? { label: sig.follow_status.replace(/_/g, ' '), tone: 'quiet' as Tone };
  const raw = sig.post?.text ?? '';
  const isTrade = sig.kind === 'signal';
  const isUpdate = sig.kind === 'management';

  // A trade update ("close 50%") replies to the original signal. Offer the matching action on that trade.
  const reply = sig.post?.reply_to_message_id;
  const linked = isUpdate && reply ? state.positions.find((p) => p.status === 'open' && p.message_id === reply && (p.channel ?? sig.channel) === sig.channel) ?? null : null;
  const pctMatch = raw.match(/(\d{1,2})\s*%/);
  const pct = Math.min(99, Math.max(1, Number(pctMatch?.[1] ?? 50)));
  const breakEven = /break\s*-?\s*even/i.test(raw);
  const closeAll = /close\s*(fully|all)|100\s*%/i.test(raw) || (!pctMatch && !breakEven && /close/i.test(raw));

  const apply = (action: 'close_partial' | 'break_even' | 'close_all', percent?: number) => {
    if (live && !window.confirm(`Apply this update to ${linked?.pair}? This can send a real ${venue} order.`)) return;
    void onAct(`apply-${sig.id}`, `/api/signals/${sig.id}/apply`, { action, percent }, `Applied to ${linked?.pair}`);
  };
  const approve = () => {
    const short = sig.direction === 'short';
    if (live && !window.confirm(`Send a real ${short ? 'short sell' : 'buy'} order for ${sig.pair ?? 'this signal'} on ${venue}? It uses the most leverage ${venue} allows for the coin, up to your cap.`)) return;
    void onAct(`follow-${sig.id}`, `/api/signals/${sig.id}/follow`, {}, `${sig.pair ?? 'Signal'} trade opened`);
  };

  const head = (extra?: ReactNode) => (
    <header className="msg-head">
      <span className={`msg-source ${fromTerminal ? 'terminal' : ''}`}>{source}</span>
      <time title={fmtTime(sig.post?.posted_at)}>{fmtTime(sig.post?.posted_at)}</time>
      {sig.post?.edited && <span className="msg-flag warn">Edited</span>}
      {sig.post?.deleted && (
        <span className="msg-flag down" title={sig.post.deleted_at ? `Noticed ${fmtTime(sig.post.deleted_at)}` : undefined}>
          Deleted by the channel
        </span>
      )}
      {extra}
    </header>
  );
  const link = sig.post?.url ? (
    <a className="msg-link" href={sig.post.url} target="_blank" rel="noreferrer noopener">
      {fromTerminal ? 'Open source' : 'Open in Telegram'}
    </a>
  ) : null;

  if (!isTrade) {
    return (
      <article className={`msg ${isUpdate ? 'update' : 'chat'}`}>
        {head(isUpdate ? <Badge tone="info">Trade update</Badge> : undefined)}
        <PostText sig={sig} />
        {linked && (
          <div className="actions">
            {pctMatch && (
              <button className="btn" disabled={busy} onClick={() => apply('close_partial', pct)}>
                Close {pct}% of {linked.pair}
              </button>
            )}
            {breakEven && (
              <button className="btn" disabled={busy} onClick={() => apply('break_even')}>
                Move {linked.pair} stop to entry
              </button>
            )}
            {closeAll && (
              <button className="btn" disabled={busy} onClick={() => apply('close_all')}>
                Close {linked.pair}
              </button>
            )}
          </div>
        )}
        {isUpdate && !linked && <p className="meta">You have no open trade linked to this update.</p>}
        {link}
      </article>
    );
  }

  const call = sig.ai_call ?? null;
  const ai = sig.ai_review;
  const override = call !== null && call.final !== 'execute' && sig.follow_status === 'followed';
  const decision = call?.recheck ?? call?.lock ?? null;
  // The server refuses a trade without a coin, stop or target. Long and short are both supported;
  // live Kraken shorts need spot margin on the pair; live Bybit shorts are perpetuals from 1x.
  const complete = sig.pair !== null && sig.stop_loss !== null && sig.take_profits.length > 0 && (sig.entry_type !== null || sig.entry !== null);
  const canApprove = APPROVABLE.includes(sig.follow_status) && complete;
  // The facts row already says "Missing" for these.
  const issues = sig.issues.filter((i) => !PARTS_MISSING.includes(i));
  const canIgnore = IGNORABLE.includes(sig.follow_status);

  return (
    <article className={`msg trade ${sig.follow_status === 'needs_review' ? 'attention' : ''}`}>
      {head()}
      <div className="ticket">
        <div className="ticket-top">
          <h3>
            {sig.pair ?? 'Unknown coin'}{' '}
            {sig.direction && <span className={sig.direction === 'long' ? 'up' : 'down'}>{sig.direction === 'long' ? 'Long' : 'Short'}</span>}
          </h3>
          <Badge tone={outcome.tone}>{outcome.label}</Badge>
        </div>
        <Facts
          rows={[
            [
              'Entry',
              sig.entry_type === 'market' ? 'Market price' : sig.entry_type === 'range' ? `${fmtPrice(sig.entry_low)} to ${fmtPrice(sig.entry_high)}` : sig.entry !== null ? fmtPrice(sig.entry) : <span className="warn">Missing</span>,
            ],
            ['Stop', sig.stop_loss !== null ? fmtPrice(sig.stop_loss) : <span className="warn">Missing</span>],
            ['Targets', sig.take_profits.length > 0 ? sig.take_profits.map((t) => fmtPrice(t)).join(', ') : <span className="warn">Missing</span>],
          ]}
        />
        {sig.direction === 'short' && (perp ? <p className="meta">Short trades open a {venue} perpetual position.</p> : <p className="meta">Short trades use Kraken spot margin. If the pair has no margin, the trade is skipped.</p>)}
        {issues.length > 0 && (
          <ul className="issues">
            {issues.map((iss, i) => (
              <li key={i}>{iss}</li>
            ))}
          </ul>
        )}

        {sig.follow_status === 'needs_review' && !complete && <p className="verdict">The desk cannot trade a post with missing parts. Ignore it, or wait for the channel to complete it.</p>}

        {override ? (
          <p className="verdict">You approved this trade after the AI said skip.</p>
        ) : decision ? (
          <p className="verdict">
            <b>AI said {call?.final === 'execute' ? 'take the trade' : 'skip'}.</b> {decision.reason}
          </p>
        ) : sig.follow_note && !(sig.follow_status === 'needs_review' && !complete) ? (
          <p className="verdict">{plainNote(sig.follow_note)}</p>
        ) : null}

        {(canApprove || canIgnore || sig.follow_status === 'followed') && (
          <div className="actions">
            {canApprove && (
              <button className={`btn ${live ? 'danger' : sig.follow_status === 'needs_review' ? 'primary' : ''}`} disabled={busy} onClick={approve}>
                {live
                  ? sig.direction === 'short'
                    ? 'Short with real money'
                    : 'Buy with real money'
                  : sig.follow_status === 'ai_skipped'
                    ? 'Open it anyway'
                    : state.viewer.role === 'member'
                      ? 'Open practice trade'
                      : 'Open paper trade'}
              </button>
            )}
            {canIgnore && (
              <button className="btn" disabled={busy} onClick={() => onAct(`ignore-${sig.id}`, `/api/signals/${sig.id}/ignore`, {}, 'Signal ignored')}>
                Ignore
              </button>
            )}
            {sig.follow_status === 'followed' && (
              <button className="btn" onClick={onOpenTrades}>
                See the trade
              </button>
            )}
          </div>
        )}
      </div>

      <details className="more">
        <summary>Original post and AI reasoning</summary>
        <PostText sig={sig} />
        {link}
        {call && (
          <ol className="passes">
            {call.lock && <Pass step="First look" pass={call.lock} />}
            {call.recheck ? <Pass step="Second look at live prices" pass={call.recheck} /> : <li>{call.error ?? 'The second look did not run, so no trade was opened.'}</li>}
          </ol>
        )}
        {call && decision && override === false && sig.follow_note && <p className="note">{sig.follow_note}</p>}
        {ai && ai.verdict !== 'unavailable' ? (
          <div className="research">
            <b>
              Research: {ai.verdict === 'take' ? 'worth taking' : 'better to skip'}, {Math.round(ai.confidence * 100)}% sure
            </b>
            <p>{ai.summary}</p>
            {ai.reasons.length > 0 && (
              <ul>
                {ai.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
            {ai.image_read && <p className="note">From the image: {ai.image_read}</p>}
          </div>
        ) : (
          <p className="note">{ai ? `Research failed: ${ai.error || 'no model answered'}.` : 'The AI has not looked at this signal.'}</p>
        )}
        {state.viewer.role === 'owner' && <button className="btn" disabled={busy} onClick={() => onAct(`ai-${sig.id}`, `/api/signals/${sig.id}/ai-review`, {}, 'AI research updated')}>
          {ai ? 'Research it again' : 'Ask the AI to research it'}
        </button>}
      </details>
    </article>
  );
}
