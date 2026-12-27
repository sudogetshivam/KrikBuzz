import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api.js';

const SUGGESTED_QUESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'What is the run rate?',
  'How many boundaries have been hit?',
  'What happened in the last over?',
  'What is the target?',
];

export default function AskTab({
  matchId = 'demo',
  token,
  isAuthenticated,
  onRequireLogin,
}) {
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState([]);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const pendingQuestionRef = useRef(null);

  const askWithToken = async (authToken, q) => {
    setAsking(true);
    setError('');
    try {
      const data = await apiFetch(
        `/api/matches/${encodeURIComponent(matchId)}/ask`,
        {
          method: 'POST',
          token: authToken,
          body: { question: q },
        }
      );
      setHistory((prev) => [
        { id: Date.now(), question: q, answer: data?.answer || 'No answer available.' },
        ...prev.slice(0, 9),
      ]);
      setQuestion((current) => (current.trim() === q ? '' : current));
    } catch (err) {
      setError(err.message || 'Could not answer that question.');
    } finally {
      setAsking(false);
    }
  };

  // Resume the question the user asked before signing in.
  useEffect(() => {
    if (!isAuthenticated || !token || !pendingQuestionRef.current) return;
    const q = pendingQuestionRef.current;
    pendingQuestionRef.current = null;
    askWithToken(token, q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, token]);

  const submitQuestion = async (rawQ) => {
    const q = String(rawQ ?? question).trim();
    if (!q) return;

    if (!isAuthenticated) {
      setQuestion(q);
      pendingQuestionRef.current = q;
      onRequireLogin?.();
      return;
    }

    await askWithToken(token, q);
  };

  const handleFormSubmit = (e) => {
    e.preventDefault();
    submitQuestion(question);
  };

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h2 className="text-base font-semibold text-white">Ask the Match</h2>
        <p className="mt-0.5 text-xs text-slate-400">
          Answers are generated directly from live match data — no invented stats.
        </p>

        <div className="mt-3 flex flex-wrap gap-2" aria-label="Suggested questions">
          {SUGGESTED_QUESTIONS.map((sq) => (
            <button
              key={sq}
              type="button"
              disabled={asking}
              onClick={() => submitQuestion(sq)}
              className="min-h-[44px] rounded-full border border-slate-700 bg-slate-950 px-3.5 text-xs text-slate-200 hover:border-emerald-500/60 hover:text-emerald-300 disabled:opacity-50"
            >
              {sq}
            </button>
          ))}
        </div>

        <form onSubmit={handleFormSubmit} className="mt-4 flex items-center gap-2">
          <label htmlFor="ask-input" className="sr-only">
            Ask a question about the match
          </label>
          <input
            id="ask-input"
            type="text"
            maxLength={240}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask about score, players, run rate…"
            className="min-h-[44px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white placeholder:text-slate-500"
          />
          <button
            type="submit"
            disabled={asking || !question.trim()}
            className="min-h-[44px] shrink-0 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {asking ? 'Asking…' : isAuthenticated ? 'Ask' : 'Sign in'}
          </button>
        </form>

        {error && (
          <p className="mt-2 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-300" role="alert">
            {error}
          </p>
        )}
      </section>

      {history.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 text-center text-xs text-slate-400">
          Tap a suggested question above or type your own.
        </div>
      ) : (
        <div className="space-y-2.5">
          {history.map((item) => (
            <article
              key={item.id}
              className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 text-sm"
            >
              <p className="text-xs font-medium text-emerald-400">{item.question}</p>
              <p className="mt-1 text-slate-100">{item.answer}</p>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
