import { useCallback, useRef, useState } from 'react';
import AskTab from './components/AskTab.jsx';
import AuthModal from './components/AuthModal.jsx';
import BallFeed from './components/BallFeed.jsx';
import ChatTab from './components/ChatTab.jsx';
import PredictTab from './components/PredictTab.jsx';
import Scorecard from './components/Scorecard.jsx';
import Scoreboard from './components/Scoreboard.jsx';
import { useAuth } from './hooks/useAuth.js';
import { useMatchSocket } from './hooks/useMatchSocket.js';

const TABS = [
  { id: 'live', label: 'Live' },
  { id: 'scorecard', label: 'Scorecard' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

export default function App() {
  const [activeTab, setActiveTab] = useState('live');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [liveWindow, setLiveWindow] = useState(null);
  const [liveLeaderboard, setLiveLeaderboard] = useState(null);
  const [incomingChat, setIncomingChat] = useState(null);
  const pendingActionRef = useRef(null);

  const handleWsEvent = useCallback((msg) => {
    if (msg?.type === 'prediction_window' && msg.window) {
      setLiveWindow(msg.window);
    } else if (msg?.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
      setLiveLeaderboard(msg.leaderboard);
    } else if (msg?.type === 'chat' && msg.message) {
      setIncomingChat(msg.message);
    }
  }, []);

  const { user, token, isAuthenticated, login, signup, logout } = useAuth();
  const {
    balls,
    snapshot,
    scorecard,
    connectionStatus,
    catchingUpCount,
    loading,
    error,
    announcement,
    retry,
    refreshMatch,
  } = useMatchSocket('demo', { onEvent: handleWsEvent });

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

  const handleTabSelect = (tabId) => {
    setActiveTab(tabId);
    if (tabId === 'scorecard') {
      refreshMatch();
    }
  };

  const handleTabKeyDown = (e, idx) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      handleTabSelect(TABS[(idx + 1) % TABS.length].id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      handleTabSelect(TABS[(idx - 1 + TABS.length) % TABS.length].id);
    }
  };

  const requireLoginThen = (action) => {
    if (isAuthenticated) {
      action(user);
    } else {
      handleOpenAuth(action);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 pb-20 text-slate-100">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <Scoreboard
        snapshot={snapshot}
        connectionStatus={connectionStatus}
        catchingUpCount={catchingUpCount}
        user={user}
        onOpenAuth={handleOpenAuth}
        onLogout={logout}
      />

      <main className="mx-auto max-w-2xl px-4 py-4">
        {activeTab === 'live' && (
          <section aria-labelledby="tab-live">
            <BallFeed
              balls={balls}
              loading={loading}
              error={error}
              onRetry={retry}
            />
          </section>
        )}

        {activeTab === 'scorecard' && (
          <section aria-labelledby="tab-scorecard">
            <Scorecard
              scorecard={scorecard}
              loading={loading}
              error={error}
              onRetry={refreshMatch}
            />
          </section>
        )}

        {activeTab === 'predict' && (
          <section aria-labelledby="tab-predict">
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
          <section aria-labelledby="tab-chat">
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
          <section aria-labelledby="tab-ask">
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
                role="tab"
                type="button"
                aria-selected={selected}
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

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onLogin={login}
        onSignup={signup}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
