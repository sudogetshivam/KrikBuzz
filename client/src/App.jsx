import { useCallback, useEffect, useRef, useState } from 'react';
import AskTab from './components/AskTab.jsx';
import AuthModal from './components/AuthModal.jsx';
import BallFeed from './components/BallFeed.jsx';
import ChatTab from './components/ChatTab.jsx';
import PredictTab from './components/PredictTab.jsx';
import Scorecard from './components/Scorecard.jsx';
import Scoreboard from './components/Scoreboard.jsx';
import SummaryCard from './components/SummaryCard.jsx';
import { apiFetch } from './lib/api.js';
import { formatOfflineSavedAt } from './lib/offlineSnapshot.js';
import { useAuth } from './hooks/useAuth.js';
import { useMatchSocket } from './hooks/useMatchSocket.js';

const TABS = [
  { id: 'live', label: 'Live' },
  { id: 'scorecard', label: 'Scorecard' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

function summaryKey(s) {
  return `${s.cycle}-${s.innings}`;
}

export default function App() {
  const [activeTab, setActiveTab] = useState('live');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [liveWindow, setLiveWindow] = useState(null);
  const [liveLeaderboard, setLiveLeaderboard] = useState(null);
  const [incomingChat, setIncomingChat] = useState(null);
  const [summaries, setSummaries] = useState([]);
  const pendingActionRef = useRef(null);
  const initialOfflineHandledRef = useRef(false);
  const tabRefs = useRef([]);

  const handleWsEvent = useCallback((msg) => {
    if (msg?.type === 'prediction_window' && msg.window) {
      setLiveWindow(msg.window);
    } else if (msg?.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
      setLiveLeaderboard(msg.leaderboard);
    } else if (msg?.type === 'chat' && msg.message) {
      setIncomingChat(msg.message);
    } else if (msg?.type === 'summary' && msg.summary) {
      const next = msg.summary;
      setSummaries((prev) => {
        const key = summaryKey(next);
        const exists = prev.some((s) => summaryKey(s) === key);
        if (!exists) return [...prev, next];
        // A rate-limited summary may be retried later; replace the template
        // version with the retried AI version instead of ignoring it.
        return prev.map((s) => (summaryKey(s) === key ? next : s));
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/matches/demo/summaries')
      .then((data) => {
        if (cancelled) return;
        if (Array.isArray(data?.summaries)) setSummaries(data.summaries);
      })
      .catch(() => {
        // Summaries are optional; ignore if unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { user, token, isAuthenticated, login, signup, logout } = useAuth();
  const {
    balls,
    snapshot,
    scorecard,
    offlineStale,
    offlineSavedAt,
    connectionStatus,
    catchingUpCount,
    loading,
    error,
    announcement,
    retry,
    refreshMatch,
  } = useMatchSocket('demo', { onEvent: handleWsEvent });

  useEffect(() => {
    if (initialOfflineHandledRef.current || loading) return;
    initialOfflineHandledRef.current = true;
    if (offlineStale && activeTab === 'live' && balls.length === 0) {
      setActiveTab('scorecard');
    }
  }, [activeTab, balls.length, loading, offlineStale]);

  const handleOpenAuth = useCallback((pendingAction = null) => {
    pendingActionRef.current = pendingAction;
    setAuthModalOpen(true);
  }, []);

  const handleAuthSuccess = useCallback((loggedInUser) => {
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    if (typeof action === 'function') {
      action(loggedInUser);
    }
  }, []);

  const handleCloseAuth = useCallback(() => {
    setAuthModalOpen(false);
  }, []);

  const handleTabSelect = (tabId) => {
    setActiveTab(tabId);
    if (tabId === 'scorecard') {
      refreshMatch();
    }
  };

  const handleTabKeyDown = (e, idx) => {
    let nextIdx = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TABS.length - 1;
    if (nextIdx === null) return;

    e.preventDefault();
    handleTabSelect(TABS[nextIdx].id);
    // Roving tabindex: keep keyboard focus on the selected tab.
    tabRefs.current[nextIdx]?.focus();
  };

  const requireLoginThen = (action) => {
    if (isAuthenticated) {
      action?.(user);
    } else {
      handleOpenAuth(action);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 pb-20 text-slate-100">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <div inert={authModalOpen ? true : undefined}>
      <Scoreboard
        snapshot={snapshot}
        connectionStatus={connectionStatus}
        catchingUpCount={catchingUpCount}
        user={user}
        onOpenAuth={handleOpenAuth}
        onLogout={logout}
      />

      <main className="mx-auto max-w-2xl px-4 py-4">
        {offlineStale && (
          <div
            role="status"
            className="mb-3 flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
          >
            <span
              aria-hidden="true"
              className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500/20 font-bold text-amber-200"
            >
              !
            </span>
            <div>
              <p className="font-semibold text-amber-100">
                Offline — showing last saved scorecard (stale)
              </p>
              <p className="mt-0.5">
                Last updated {formatOfflineSavedAt(offlineSavedAt)}. Live
                updates will resume automatically when you reconnect.
              </p>
            </div>
          </div>
        )}

        {activeTab === 'live' && (
          <section
            id="panel-live"
            role="tabpanel"
            aria-labelledby="tab-live"
          >
            <SummaryCard summaries={summaries} />
            <BallFeed
              balls={balls}
              loading={loading}
              error={error}
              onRetry={retry}
            />
          </section>
        )}

        {activeTab === 'scorecard' && (
          <section
            id="panel-scorecard"
            role="tabpanel"
            aria-labelledby="tab-scorecard"
          >
            <Scorecard
              scorecard={scorecard}
              loading={loading}
              error={error}
              onRetry={refreshMatch}
              stale={offlineStale}
              cachedAt={offlineSavedAt}
            />
          </section>
        )}

        {activeTab === 'predict' && (
          <section
            id="panel-predict"
            role="tabpanel"
            aria-labelledby="tab-predict"
          >
            <PredictTab
              matchId="demo"
              token={token}
              isAuthenticated={isAuthenticated}
              liveWindow={liveWindow}
              liveLeaderboard={liveLeaderboard}
              onRequireLogin={(cb) => requireLoginThen(cb)}
            />
          </section>
        )}

        {activeTab === 'chat' && (
          <section
            id="panel-chat"
            role="tabpanel"
            aria-labelledby="tab-chat"
          >
            <ChatTab
              matchId="demo"
              token={token}
              isAuthenticated={isAuthenticated}
              incomingChat={incomingChat}
              onRequireLogin={(cb) => requireLoginThen(cb)}
            />
          </section>
        )}

        {activeTab === 'ask' && (
          <section
            id="panel-ask"
            role="tabpanel"
            aria-labelledby="tab-ask"
          >
            <AskTab
              matchId="demo"
              token={token}
              isAuthenticated={isAuthenticated}
              onRequireLogin={(cb) => requireLoginThen(cb)}
            />
          </section>
        )}
      </main>

      <nav
        aria-label="Match sections"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-800 bg-slate-950/95 backdrop-blur"
      >
        <div
          role="tablist"
          className="mx-auto grid max-w-2xl grid-cols-5"
        >
          {TABS.map((tab, idx) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`tab-${tab.id}`}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                role="tab"
                type="button"
                aria-selected={selected}
                aria-controls={`panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => handleTabSelect(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`min-h-[48px] text-xs font-semibold transition-colors ${
                  selected
                    ? 'border-t-2 border-emerald-400 text-emerald-400'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </nav>
      </div>

      <AuthModal
        open={authModalOpen}
        onClose={handleCloseAuth}
        onLogin={login}
        onSignup={signup}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
