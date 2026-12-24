import { useState } from 'react';
import type { PostChange } from '../lib/types';
import { fmtTime, timeAgo } from '../lib/format';

const KIND_LABEL: Record<PostChange['kind'], string> = {
  edited: 'EDITED',
  deleted: 'DELETED',
  restored: 'RESTORED',
};

const FIELD_LABEL: Record<string, string> = {
  text: 'text',
  images: 'images',
  reply: 'reply link',
};

const COLLAPSED_COUNT = 5;

function excerpt(text: string, max = 220): string {
  const clean = text.replace(/[ \t]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Message watch panel: edits, deletions and restores the channel owner made to stored posts. */
export function ChangesPanel({
  changes,
  deletedTotal,
  editedTotal,
  now,
}: {
  changes: PostChange[];
  deletedTotal: number;
  editedTotal: number;
  now: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? changes : changes.slice(0, COLLAPSED_COUNT);
  return (
    <section className="panel watch-panel" aria-label="Message watch">
      <div className="panel-head">
        <h2>
          Message watch <span className="count" title="Latest changes (newest 40)">{changes.length}</span>
        </h2>
        <span className="panel-meta" title="Since the bot first stored these messages">
          {deletedTotal} deleted · {editedTotal} edited
        </span>
      </div>
      <div className="watch-body">
        <p className="fine watch-note">
          Watches each channel for posts the owner edits or deletes. A delete is confirmed with Telegram before it is flagged. Open positions are never changed automatically; old pending orders still follow an edited signal as before.
        </p>
        {changes.length === 0 ? (
          <div className="empty">No edits or deleted messages seen yet.</div>
        ) : (
          <>
            <ul className="watch-list">
              {shown.map((c) => {
                const fields = c.fields.map((f) => FIELD_LABEL[f] ?? f);
                const textChanged = c.old_text !== null && c.old_text !== c.new_text;
                return (
                  <li key={c.id} className={`watch-item ${c.kind}`}>
                    <div className="watch-top">
                      <span className={`pill watch ${c.kind}`}>{KIND_LABEL[c.kind] ?? c.kind.toUpperCase()}</span>
                      <b className="watch-msg">
                        @{c.channel} #{c.message_id}
                      </b>
                      <span className="watch-time" title={fmtTime(c.detected_at)}>
                        {timeAgo(c.detected_at, now)}
                      </span>
                    </div>
                    {fields.length > 0 && <div className="watch-fields">changed: {fields.join(', ')}</div>}
                    {c.kind === 'deleted' &&
                      (c.old_text ? (
                        <div className="watch-text old">
                          <span>last text</span>
                          {excerpt(c.old_text)}
                        </div>
                      ) : (
                        <div className="watch-text old">
                          <span>note</span>
                          The message was removed before the bot could save it, so its text is unknown.
                        </div>
                      ))}
                    {c.kind === 'edited' && textChanged && (
                      <div className="watch-text old">
                        <span>was</span>
                        {excerpt(c.old_text ?? '')}
                      </div>
                    )}
                    {c.kind === 'edited' && textChanged && (
                      <div className="watch-text new">
                        <span>now</span>
                        {c.new_text ? excerpt(c.new_text) : '(no text)'}
                      </div>
                    )}
                    {c.kind === 'restored' && (
                      <div className="watch-text new">
                        <span>back</span>
                        {c.new_text ? excerpt(c.new_text) : '(no text)'}
                      </div>
                    )}
                    <div className="watch-links">
                      <a href={`https://t.me/${c.channel}/${c.message_id}`} target="_blank" rel="noreferrer noopener">
                        open in Telegram ↗
                      </a>
                    </div>
                  </li>
                );
              })}
            </ul>
            {changes.length > COLLAPSED_COUNT && (
              <button type="button" className="btn btn-ghost btn-sm watch-more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Show fewer' : `Show all ${changes.length}`}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
