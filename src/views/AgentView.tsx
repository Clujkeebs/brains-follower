import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AgentAction, AgentMessage, AppState } from '../lib/types';
import { api, type Act, type ApiError } from '../lib/api';

const IDEAS = ['How is my account doing?', 'Why was the last signal skipped?', 'How is Bitcoin today?', 'Which open trade is the riskiest?', 'Make my trades safer'];

export function AgentView({ state, busy, onAct }: { state: AppState; busy: boolean; onAct: Act }) {
  const [messages, setMessages] = useState<AgentMessage[] | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const [action, setAction] = useState<AgentAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const live = state.settings.mode === 'live';

  useEffect(() => {
    let gone = false;
    api<{ messages: AgentMessage[]; left: number }>('/api/agent')
      .then((r) => {
        if (gone) return;
        setMessages(r.messages);
        setLeft(r.left);
      })
      .catch((e: ApiError) => {
        if (gone) return;
        setMessages([]);
        setError(`Your earlier messages did not load. ${e.message}`);
      });
    return () => {
      gone = true;
    };
  }, []);

  const count = messages?.length ?? 0;
  useEffect(() => {
    if (count > 0 || asking) end.current?.scrollIntoView({ block: 'end' });
  }, [count, asking, action, error]);

  const ask = async (question: string) => {
    const message = question.trim();
    if (!message || asking) return;
    setAsking(message);
    setText('');
    setAction(null);
    setError(null);
    try {
      const r = await api<{ messages: AgentMessage[]; action: AgentAction | null; left: number }>('/api/agent', { method: 'POST', body: { message } });
      setMessages((m) => [...(m ?? []), ...r.messages]);
      setAction(r.action);
      setLeft(r.left);
    } catch (e) {
      const err = e as ApiError;
      setError(err.locked ? 'Your sign-in ended. Reload the page to sign in again.' : err.message);
      setText(message);
    } finally {
      setAsking(null);
    }
  };

  const press = async (a: AgentAction) => {
    if (await onAct('agent', a.path, a.body, a.done)) setAction(null);
  };

  const clear = async () => {
    if (!window.confirm('Clear this chat? You cannot undo this.')) return;
    try {
      await api('/api/agent', { method: 'POST', body: { action: 'clear' } });
      setMessages([]);
      setAction(null);
      setError(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
  };

  if (!state.agent) {
    return (
      <div className="reading">
        <h1>Agent</h1>
        <p className="lede">The owner of this site has switched the agent off.</p>
      </div>
    );
  }

  return (
    <div className="chat">
      <div className="chat-head">
        <h1>Agent</h1>
        {count > 0 && (
          <button className="text-btn" disabled={asking !== null} onClick={() => void clear()}>
            Clear chat
          </button>
        )}
      </div>
      <p className="lede">
        {live
          ? 'Ask about your trades, signals and results. Real money is on, so the agent only answers.'
          : 'Ask about your trades, signals and results. The agent can prepare a change, and you press the button to make it.'}
      </p>

      <div className="chat-log" role="log" aria-label="Chat with the agent" aria-busy={asking !== null}>
        {messages?.map((m, i) => (
          <p key={`${m.at}-${i}`} className={`bubble ${m.role}`}>
            <span className="sr-only">{m.role === 'user' ? 'You: ' : 'Agent: '}</span>
            {m.text}
          </p>
        ))}
        {asking && (
          <>
            <p className="bubble user">{asking}</p>
            <p className="bubble agent waiting">Looking at your desk…</p>
          </>
        )}
        {action && !asking && (
          <div className="bubble-action">
            <button className="btn primary" disabled={busy} onClick={() => void press(action)}>
              {action.label}
            </button>
            <button className="btn" disabled={busy} onClick={() => setAction(null)}>
              No thanks
            </button>
          </div>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </div>

      {messages !== null && count === 0 && !asking && (
        <div className="ideas" aria-label="Questions to try">
          {IDEAS.map((q) => (
            <button key={q} className="btn" onClick={() => void ask(q)}>
              {q}
            </button>
          ))}
        </div>
      )}

      <form
        className="chat-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void ask(text);
        }}
      >
        <div className="input-row">
          <label className="sr-only" htmlFor="ask">
            Your question
          </label>
          <input id="ask" className="input" value={text} maxLength={500} autoComplete="off" placeholder="Ask your agent" onChange={(e) => setText(e.target.value)} />
          <button className="btn primary" type="submit" disabled={asking !== null || !text.trim()}>
            Send
          </button>
        </div>
        <p className="meta">
          {left !== null && `${left} question${left === 1 ? '' : 's'} left today. `}
          Your question and desk numbers go to an AI service. It can be wrong, and this is not financial advice.
        </p>
      </form>
      <div ref={end} className="chat-end" />
    </div>
  );
}
