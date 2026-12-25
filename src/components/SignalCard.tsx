import type { PositionRow, SignalRow, TerminalStatus } from '../lib/types';
import { fmtPrice, fmtTime } from '../lib/format';
import { providerLabel, sourceIsTerminal, sourceLabel } from './shared';

const STATUS_LABEL: Record<string, string> = {
  followed: 'FOLLOWED',
  needs_review: 'NEEDS REVIEW',
  backfill: 'HISTORY',
  notice: 'MGMT POST',
  ignored: 'NOT A SIGNAL',
  ignored_manual: 'IGNORED',
  skipped_duplicate: 'DUPLICATE · SKIPPED',
  skipped_no_cash: 'NO FREE CASH',
  skipped_spot_short: 'SHORT · SKIPPED',
  skipped_no_price: 'NO PRICE FEED',
  skipped_invalid: 'SKIPPED',
  not_followed: 'NOT FOLLOWED',
  ai_skipped: 'AI CALLED SKIP',
  ai_unavailable: 'AI UNAVAILABLE',
  live_failed: 'LIVE FAILED',
  reset: 'RESET',
  new: 'NEW',
};

export function SignalCard({
  sig,
  busy,
  live,
  linkedPosition,
  terminals = [],
  onApprove,
  onIgnore,
  onApply,
  onAskAi,
}: {
  sig: SignalRow;
  busy: boolean;
  live: boolean;
  linkedPosition: PositionRow | null;
  terminals?: TerminalStatus[];
  onApprove: () => void;
  onIgnore: () => void;
  onApply: (action: 'close_partial' | 'break_even' | 'close_all', percent?: number) => void;
  onAskAi: () => void;
}) {
  const canApprove =
    sig.kind === 'signal' && ['needs_review', 'not_followed', 'skipped_no_price', 'skipped_invalid', 'skipped_no_cash', 'ai_skipped', 'ai_unavailable'].includes(sig.follow_status);
  const canIgnore = ['needs_review', 'ai_skipped', 'ai_unavailable'].includes(sig.follow_status);
  const statusClass = sig.follow_status;
  const conf = Math.round((sig.confidence ?? 0) * 100);
  const raw = sig.post?.text ?? '';
  const mgmtPartial = raw.match(/(\d{1,2})\s*%/);
  const canClosePartial = sig.kind === 'management' && !!linkedPosition && mgmtPartial !== null;
  const canBreakEven = sig.kind === 'management' && !!linkedPosition && /break\s*-?\s*even/i.test(raw);
  const canCloseAll = sig.kind === 'management' && !!linkedPosition && (/close\s*(fully|all)|100\s*%/i.test(raw) || (!mgmtPartial && !/break\s*-?\s*even/i.test(raw) && /close/i.test(raw)));
  const ai = sig.ai_review;
  const aiConf = ai ? Math.round(ai.confidence * 100) : 0;
  const postImages = sig.post?.images?.length ?? 0;
  const channel = sig.channel || 'brainssignals';
  const fromTerminal = sourceIsTerminal(sig.channel, terminals);
  const source = sourceLabel(channel, terminals);
  const sourceTitle = fromTerminal ? `Memecoin terminal: ${source}` : `Telegram channel: @${channel}`;
  const aiBadge = !ai
    ? 'AI research: none yet'
    : ai.verdict === 'take'
      ? 'AI research: TAKE'
      : ai.verdict === 'skip'
        ? 'AI research: SKIP'
        : 'AI research: unavailable';
  const gateState: 'pass' = 'pass';
  const gateText =
    'The AI trader makes the call on every clean LONG signal: it locks EXECUTE or SKIP, re-checks the locked call with fresh Kraken market facts, and the desk applies the final call. EXECUTE buys at market with free cash (all free cash by default, max 1x, no borrowing); SKIP opens nothing. Approve is your manual override.';
  const call = sig.ai_call ?? null;
  const manualOverride = call !== null && call.final !== 'execute' && sig.follow_status === 'followed';
  return (
    <article className={`sig ${sig.needs_review ? 'review' : ''} ${sig.post?.deleted ? 'deleted' : ''} kind-${sig.kind}`}>
      <div className="sig-parsed">
        <div className="sig-head">
          <span className={`pill follow ${statusClass}`}>{STATUS_LABEL[sig.follow_status] ?? sig.follow_status.toUpperCase()}</span>
          {sig.post?.deleted && (
            <span className="pill watch deleted" title={sig.post.deleted_at ? `Deleted from Telegram. Flagged ${fmtTime(sig.post.deleted_at)}` : 'Deleted from Telegram'}>
              DELETED
            </span>
          )}
          <span className={`pill chan ${fromTerminal ? 'terminal' : ''}`} title={sourceTitle}>
            {fromTerminal ? `terminal · ${source}` : `@${channel}`}
          </span>
          {sig.kind === 'signal' ? (
            <>
              {sig.pair && <span className="pos-pair sm">{sig.pair}</span>}
              {sig.direction && <span className={`pill dir ${sig.direction}`}>{sig.direction.toUpperCase()}</span>}
              {sig.leverage !== null && <span className="pill lev" title="Leverage written in the signal. Not used: the desk trades cash only, max 1x.">{sig.leverage}x</span>}
            </>
          ) : (
            <span className="sig-kind">{sig.kind === 'management' ? `management · ${sig.management?.intent ?? 'update'}` : 'chatter'}</span>
          )}
          <span className="sig-msgid">#{sig.message_id}</span>
        </div>

        {sig.kind === 'signal' && (
          <>
            <div className="sig-levels">
              <span>
                <i>Entry</i>{' '}
                {sig.entry_type === 'market' ? (
                  <b>MARKET (first price)</b>
                ) : sig.entry_type === 'range' ? (
                  <b className="num">
                    {fmtPrice(sig.entry_low)} – {fmtPrice(sig.entry_high)}
                  </b>
                ) : sig.entry_type === 'limit' ? (
                  <b className="num">{fmtPrice(sig.entry)}</b>
                ) : (
                  <b className="warn">missing</b>
                )}
              </span>
              <span>
                <i>SL</i> {sig.stop_loss !== null ? <b className="num sl">{fmtPrice(sig.stop_loss)}</b> : <b className="warn">missing</b>}
              </span>
              <span>
                <i>TP</i>{' '}
                {sig.take_profits.length > 0 ? (
                  <b className="num tp">{sig.take_profits.map((t) => fmtPrice(t)).join(' / ')}</b>
                ) : (
                  <b className="warn">missing</b>
                )}
              </span>
            </div>
            <div className="sig-meta">
              <div className="conf" title={`Parser confidence ${conf}%`}>
                <div className="conf-bar">
                  <div className={`conf-fill ${conf >= 75 ? 'ok' : conf >= 45 ? 'mid' : 'low'}`} style={{ width: `${Math.max(4, conf)}%` }} />
                </div>
                <span className="num">confidence {conf}%</span>
              </div>
              {sig.suggested_capital_pct !== null && <span className="hint">his advice: {sig.suggested_capital_pct}% capital (not used)</span>}
            </div>
            {sig.issues.length > 0 && (
              <ul className="issues">
                {sig.issues.map((iss, i) => (
                  <li key={i}>{iss}</li>
                ))}
              </ul>
            )}
            {call && (
              <div className={`ai-box ai-call ${call.final === 'execute' || manualOverride ? 'take' : call.lock === null ? 'unavailable' : 'skip'}`}>
                <div className="ai-head">
                  <span className="ai-badge">AI CALL: {manualOverride ? 'SKIP · MANUAL OVERRIDE' : call.final === 'execute' ? 'EXECUTE' : 'SKIP'}</span>
                  {manualOverride && <span className="ai-conf">position opened by manual Approve</span>}
                  {call.reversed && (
                    <span className="ai-conf">
                      <b>reversed</b> by the re-check
                    </span>
                  )}
                  {call.lock === null && <span className="ai-prov">no model answered · no trade</span>}
                  {call.lock !== null && call.recheck !== null && !call.reversed && (
                    <span className="ai-conf">
                      <b>{Math.round(call.recheck.confidence * 100)}%</b> re-check confidence
                    </span>
                  )}
                  <span className="ai-prov">
                    {call.mode === 'live' ? 'live' : 'paper'} · {fmtTime(call.at)}
                  </span>
                </div>
                <ul className="ai-reasons ai-call-steps">
                  {call.lock && (
                    <li>
                      <b>1 · Lock:</b> {call.lock.call.toUpperCase()} · {Math.round(call.lock.confidence * 100)}% · {providerLabel(call.lock.provider)}
                      {call.lock.model ? ` · ${call.lock.model}` : ''} — {call.lock.reason}
                    </li>
                  )}
                  {call.recheck ? (
                    <li>
                      <b>2 · Re-check:</b> {call.recheck.call.toUpperCase()} · {Math.round(call.recheck.confidence * 100)}% · {providerLabel(call.recheck.provider)}
                      {call.recheck.model ? ` · ${call.recheck.model}` : ''} — {call.recheck.reason}
                    </li>
                  ) : (
                    <li>
                      <b>2 · Re-check:</b> {call.lock ? 'no answer' : 'not reached'}
                      {call.error ? ` (${call.error})` : ''} · no trade
                    </li>
                  )}
                </ul>
                {(call.price !== null || call.recheck_price !== null) && (
                  <div className="ai-image-read">
                    Kraken price at lock {fmtPrice(call.price)} · at re-check {fmtPrice(call.recheck_price)}
                  </div>
                )}
              </div>
            )}
            <div className={`ai-box ${ai ? ai.verdict : 'none'}`}>
              <div className="ai-head">
                <span className="ai-badge">{aiBadge}</span>
                {ai && ai.verdict !== 'unavailable' && (
                  <span className="ai-conf" title={`AI research confidence ${aiConf}% (research only; the AI call above is what the desk applies)`}>
                    <span className="ai-conf-bar" aria-hidden>
                      <i className={ai.verdict === 'take' ? 'ok' : 'low'} style={{ width: `${Math.max(4, aiConf)}%` }} />
                    </span>
                    <span className="num">
                      <b>{aiConf}%</b> confidence
                    </span>
                  </span>
                )}
                {ai && (
                  <span className="ai-prov" title={`${providerLabel(ai.provider)} · ${ai.model ?? 'unknown model'}`}>
                    {providerLabel(ai.provider)}
                    {ai.model ? ` · ${ai.model}` : ''}
                    {ai.images_read > 0 ? ` · read ${ai.images_read} image${ai.images_read === 1 ? '' : 's'}` : ''}
                  </span>
                )}
                <button
                  className="btn btn-ghost btn-sm ai-again"
                  disabled={busy}
                  onClick={onAskAi}
                  aria-label={`${ai ? 'Ask AI again' : 'Ask AI'}: ${sig.pair ?? 'signal'} post #${sig.message_id}`}
                >
                  {ai ? 'Ask AI again' : 'Ask AI'}
                </button>
              </div>
              <div className={`ai-gate ${gateState}`}>{gateText}</div>
              {ai ? (
                ai.verdict === 'unavailable' ? (
                  <div className="ai-summary">AI research is unavailable: {ai.error || 'try again later'}. Press Ask AI again to retry.</div>
                ) : (
                  <>
                    <div className="ai-summary">{ai.summary}</div>
                    {ai.reasons.length > 0 && (
                      <ul className="ai-reasons">
                        {ai.reasons.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    )}
                    {ai.image_read && <div className="ai-image-read">Image: {ai.image_read}</div>}
                    {postImages > 0 && ai.images_read === 0 && !ai.image_read && (
                      <div className="ai-image-read">
                        This post has {postImages} image{postImages === 1 ? '' : 's'}; they were not read, so the verdict is from the text only.
                      </div>
                    )}
                  </>
                )
              ) : (
                <div className="ai-summary">No AI research yet. Press Ask AI to review this signal. The trade call needs a research pass first.</div>
              )}
            </div>
          </>
        )}
        {sig.follow_note && (sig.follow_status !== 'notice' || linkedPosition) && <div className="sig-note">{sig.follow_note}</div>}
        {sig.post?.reply_to_message_id ? (
          <div className="sig-reply">
            ↩ {fromTerminal ? 'linked call' : 'reply to'}{' '}
            {fromTerminal ? (
              `#${sig.post.reply_to_message_id}`
            ) : (
              <a href={`https://t.me/s/${channel}/${sig.post.reply_to_message_id}`} target="_blank" rel="noreferrer noopener">
                #{sig.post.reply_to_message_id}
              </a>
            )}
            {linkedPosition ? ` · open position #${linkedPosition.id} (${linkedPosition.pair} ${linkedPosition.direction})` : ''}
          </div>
        ) : null}
        {sig.kind === 'management' && linkedPosition && (canClosePartial || canBreakEven || canCloseAll) && (
          <div className="sig-actions">
            {canClosePartial && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onApply('close_partial', Math.min(99, Math.max(1, Number(mgmtPartial?.[1] ?? 50))))}>
                Apply: close {Math.min(99, Math.max(1, Number(mgmtPartial?.[1] ?? 50)))}% of #{linkedPosition.id}
              </button>
            )}
            {canBreakEven && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onApply('break_even')}>
                Apply: SL to break even on #{linkedPosition.id}
              </button>
            )}
            {canCloseAll && (
              <button className={`btn btn-sm ${live ? 'btn-danger' : 'btn-ghost'}`} disabled={busy} onClick={() => onApply('close_all')}>
                Apply: close #{linkedPosition.id} {live ? 'LIVE' : ''}
              </button>
            )}
          </div>
        )}
        {(canApprove || canIgnore) && (
          <div className="sig-actions">
            {canApprove && (
              <button className={`btn btn-sm ${live ? 'btn-danger' : 'btn-primary'}`} disabled={busy} onClick={onApprove}>
                {live ? 'Approve & send LIVE order' : 'Approve & follow (paper)'}
              </button>
            )}
            {canIgnore && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={onIgnore}>
                Ignore
              </button>
            )}
          </div>
        )}
      </div>
      <div className="sig-raw">
        {sig.post?.deleted && (
          <div className="sig-deleted" role="note">
            <b>Deleted from source.</b> This post is gone from {fromTerminal ? source : `@${channel}`}
            {sig.post.deleted_at ? ` (flagged ${fmtTime(sig.post.deleted_at)})` : ''}. The text below is the last copy. Open positions and orders were not changed automatically.
          </div>
        )}
        <blockquote>{sig.post?.text || (sig.post?.images && sig.post.images.length > 0 ? '(image post, no text)' : '')}</blockquote>
        {sig.post?.images && sig.post.images.length > 0 && (
          <div className="sig-images">
            {sig.post.images.slice(0, 4).map((u, i) => {
              const src = `/api/image?u=${encodeURIComponent(u)}`;
              return (
                <a
                  key={i}
                  className="sig-image"
                  href={src}
                  target="_blank"
                  rel="noreferrer noopener"
                  title="Open image in a new tab"
                  aria-label={`Open Telegram image ${i + 1} for post #${sig.message_id} in a new tab`}
                >
                  <img src={src} alt={`Telegram image ${i + 1} for post #${sig.message_id}`} loading="lazy" referrerPolicy="no-referrer" />
                </a>
              );
            })}
          </div>
        )}
        <div className="sig-raw-meta">
          <span>{fmtTime(sig.post?.posted_at)}</span>
          {sig.post?.edited && (
            <span className="edited" title={sig.post.edited_at ? `Last edit seen ${fmtTime(sig.post.edited_at)}` : undefined}>
              edited · rev {sig.post.revision}
            </span>
          )}
          {sig.post?.deleted && <span className="deleted">deleted</span>}
          {sig.post?.url ? (
            <a href={sig.post.url} target="_blank" rel="noreferrer noopener">
              {fromTerminal ? 'open source ↗' : 'open in Telegram ↗'}
            </a>
          ) : fromTerminal ? (
            <span>source: {source}</span>
          ) : null}
        </div>
      </div>
    </article>
  );
}
