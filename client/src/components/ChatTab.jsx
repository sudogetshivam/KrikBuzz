import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api.js';

const MAX_LENGTH = 300;

function mergeChatMessages(existing, incoming) {
  const seen = new Set(existing.map((m) => m.id));
  const merged = [...existing];
  for (const m of incoming) {
    if (m?.id && !seen.has(m.id)) {
      seen.add(m.id);
      merged.push(m);
    }
  }
  return merged.slice(-100);
}

export default function ChatTab({
  matchId = 'demo',
  token,
  isAuthenticated,
  incomingChat,
  onRequireLogin,
}) {
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const [sending, setSending] = useState(false);
  const [cooldownSec, setCooldownSec] = useState(0);
  const pendingSendRef = useRef(false);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await apiFetch(`/api/matches/${encodeURIComponent(matchId)}/chat`);
      const list = Array.isArray(data?.messages) ? data.messages : [];
      setMessages((prev) => mergeChatMessages(prev, list));
    } catch (err) {
      setError(err.message || 'Unable to load chat');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (incomingChat?.id) {
      setMessages((prev) => mergeChatMessages(prev, [incomingChat]));
    }
  }, [incomingChat]);

  useEffect(() => {
    if (cooldownSec <= 0) return undefined;
    const id = setInterval(() => {
      setCooldownSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [cooldownSec]);

  const sendText = async (authToken, trimmed) => {
    setSending(true);
    setSendError('');
    try {
      const data = await apiFetch(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
        method: 'POST',
        token: authToken,
        body: { text: trimmed },
      });
      if (data?.message) {
        setMessages((prev) => mergeChatMessages(prev, [data.message]));
      }
      setText((current) => (current.trim() === trimmed ? '' : current));
    } catch (err) {
      // Keep blocked or failed text inside the input so the user can edit/retry.
      if (err.status === 429) {
        const retry = Number(err.data?.retryAfter) || 10;
        setCooldownSec(retry);
        setSendError(`Rate limited. Try again in ${retry}s.`);
      } else if (err.status === 422) {
        setSendError(err.data?.reason || err.message || 'Message blocked by moderation.');
      } else {
        setSendError(err.message || 'Could not send message.');
      }
    } finally {
      setSending(false);
    }
  };

  // Auto-send the preserved draft after the user signs in.
  useEffect(() => {
    if (!isAuthenticated || !token || !pendingSendRef.current) return;
    pendingSendRef.current = false;
    const trimmed = text.trim();
    if (trimmed) sendText(token, trimmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, token]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (cooldownSec > 0) return;

    const trimmed = text.trim();
    if (!trimmed) return;

    if (!isAuthenticated) {
      pendingSendRef.current = true;
      onRequireLogin?.();
      return;
    }

    await sendText(token, trimmed);
  };

  return (
    <div className="space-y-3">
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-white">Fan Chat</h2>
          <span className="text-xs text-slate-400">5 msgs / 10s</span>
        </div>

        <div className="mt-3 max-h-[380px] space-y-2 overflow-y-auto pr-1">
          {loading && messages.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400">Loading chat…</p>
          ) : error && messages.length === 0 ? (
            <div className="rounded-lg bg-rose-500/10 p-3 text-xs text-rose-200">
              <p>{error}</p>
              <button
                type="button"
                onClick={loadHistory}
                className="mt-2 min-h-[44px] rounded-lg bg-rose-500 px-3 font-semibold text-white"
              >
                Retry
              </button>
            </div>
          ) : messages.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-400">
              No messages yet. Say hello to other fans!
            </p>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-sm"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-emerald-400">
                    {msg.userName}
                  </span>
                  <span className="text-[10px] text-slate-500">
                    {msg.createdAt
                      ? new Date(msg.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : ''}
                  </span>
                </div>
                <p className="mt-0.5 break-words text-slate-100">{msg.text}</p>
              </div>
            ))
          )}
        </div>

        <form onSubmit={handleSubmit} className="mt-3 space-y-2 border-t border-slate-800 pt-3">
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <label htmlFor="chat-input" className="sr-only">
                Chat message
              </label>
              <input
                id="chat-input"
                type="text"
                maxLength={MAX_LENGTH}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Write a message…"
                className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white placeholder:text-slate-500"
              />
            </div>
            <button
              type="submit"
              disabled={sending || cooldownSec > 0 || !text.trim()}
              className="min-h-[44px] shrink-0 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {cooldownSec > 0
                ? `${cooldownSec}s`
                : sending
                  ? 'Sending…'
                  : isAuthenticated
                    ? 'Send'
                    : 'Sign in'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className={sendError ? 'text-rose-300' : 'text-slate-400'} role={sendError ? 'alert' : undefined}>
              {cooldownSec > 0
                ? `Too many messages. Wait ${cooldownSec}s.`
                : sendError || 'Plain text only. Be respectful.'}
            </span>
            <span className="shrink-0 tabular-nums text-slate-500">
              {text.length}/{MAX_LENGTH}
            </span>
          </div>
        </form>
      </section>
    </div>
  );
}
