import { useState } from 'react';
import type { AppState, PostChange } from '../lib/types';
import { fmtTime, timeAgo } from '../lib/format';
import { Badge, Empty } from './ui';

const KIND: Record<PostChange['kind'], { label: string; tone: 'down' | 'warn' | 'quiet' }> = {
  edited: { label: 'Edited', tone: 'warn' },
  deleted: { label: 'Deleted', tone: 'down' },
  restored: { label: 'Restored', tone: 'quiet' },
};
const PAGE = 8;

/** Posts the channel owner edited, deleted or restored after the desk stored them. */
export function ChangesList({ state, now }: { state: AppState; now: number }) {
  const [all, setAll] = useState(false);
  const { changes } = state;
  if (changes.length === 0) {
    return <Empty title="No edited or deleted posts">If the channel changes or removes a post after sending it, both versions show up here.</Empty>;
  }
  return (
    <>
      <p className="lede">The channel changed these posts after sending them. The desk never changes an open trade because of an edit.</p>
      <div className="feed">
        {(all ? changes : changes.slice(0, PAGE)).map((c) => (
          <article key={c.id} className="msg chat">
            <header className="msg-head">
              <span className="msg-source">@{c.channel}</span>
              <time title={fmtTime(c.detected_at)}>{timeAgo(c.detected_at, now)}</time>
              <Badge tone={KIND[c.kind].tone}>{KIND[c.kind].label}</Badge>
            </header>
            {c.kind === 'deleted' && <p className="post-text">{c.old_text || 'This post was removed before the desk could save it.'}</p>}
            {c.kind === 'restored' && <p className="post-text">{c.new_text || '(no text)'}</p>}
            {c.kind === 'edited' &&
              (c.old_text !== c.new_text ? (
                <dl className="diff">
                  <dt>Before</dt>
                  <dd>{c.old_text || '(no text)'}</dd>
                  <dt>After</dt>
                  <dd>{c.new_text || '(no text)'}</dd>
                </dl>
              ) : (
                <p className="meta">The {c.fields.join(' and ') || 'post'} changed. The text is the same.</p>
              ))}
          </article>
        ))}
      </div>
      {changes.length > PAGE && (
        <button className="btn block" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show all ${changes.length}`}
        </button>
      )}
    </>
  );
}
