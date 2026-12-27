import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api.js';
import { loadOfflineScorecard, saveOfflineScorecard } from '../lib/offlineSnapshot.js';
import {
  buildBallsUrl,
  buildWsUrl,
  computeBackoffMs,
  computeInitialBallsSince,
  formatScreenReaderAnnouncement,
  mergeBallsDescending,
} from '../lib/wsHelpers.js';

const MAX_BALLS = 300;

export function useMatchSocket(matchId = 'demo', { onEvent } = {}) {
  const cachedRef = useRef(undefined);
  if (cachedRef.current === undefined) {
    cachedRef.current = loadOfflineScorecard(matchId);
  }
  const cachedOnMount = cachedRef.current;

  const [balls, setBalls] = useState([]);
  const [snapshot, setSnapshot] = useState(cachedOnMount?.snapshot ?? null);
  const [scorecard, setScorecard] = useState(cachedOnMount?.scorecard ?? null);
  const [offlineMeta, setOfflineMeta] = useState(
    cachedOnMount ? { stale: true, savedAt: cachedOnMount.savedAt } : null
  );
  const [connectionStatus, setConnectionStatus] = useState('reconnecting');
  const [catchingUpCount, setCatchingUpCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [announcement, setAnnouncement] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);

  const lastSeqRef = useRef(-1);
  const seenSeqsRef = useRef(new Set());
  const attemptRef = useRef(0);
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const mountedRef = useRef(true);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const snapshotRef = useRef(cachedOnMount?.snapshot ?? null);
  const scorecardRef = useRef(cachedOnMount?.scorecard ?? null);
  const savedAtRef = useRef(cachedOnMount?.savedAt ?? null);

  const updateFromNetwork = useCallback(
    (next = {}) => {
      if (next.snapshot) {
        snapshotRef.current = next.snapshot;
        setSnapshot(next.snapshot);
      }
      if (next.scorecard) {
        scorecardRef.current = next.scorecard;
        setScorecard(next.scorecard);
      }
      if (next.snapshot || next.scorecard) {
        const savedAt =
          saveOfflineScorecard(matchId, {
            snapshot: snapshotRef.current,
            scorecard: scorecardRef.current,
          }) || Date.now();
        savedAtRef.current = savedAt;
        setOfflineMeta({ stale: false, savedAt });
      }
    },
    [matchId]
  );

  const rememberSeq = useCallback((seq, newLast) => {
    seenSeqsRef.current.add(seq);
    if (seenSeqsRef.current.size > 2000) {
      const cutoff = (newLast ?? lastSeqRef.current) - 1000;
      for (const s of seenSeqsRef.current) {
        if (s <= cutoff) seenSeqsRef.current.delete(s);
      }
    }
  }, []);

  const fetchGap = useCallback(
    async (sinceSeq) => {
      const data = await apiFetch(buildBallsUrl(matchId, sinceSeq));
      const list = Array.isArray(data?.balls) ? data.balls : [];
      if (list.length > 0 && mountedRef.current) {
        setCatchingUpCount(list.length);
        for (const b of list) {
          if (typeof b.seq === 'number') {
            if (b.seq > lastSeqRef.current) lastSeqRef.current = b.seq;
            rememberSeq(b.seq, lastSeqRef.current);
          }
        }
        setBalls((prev) => mergeBallsDescending(prev, list, MAX_BALLS).balls);
      }
      return list;
    },
    [matchId, rememberSeq]
  );

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const matchesRes = await apiFetch('/api/matches');
      if (!mountedRef.current) return;

      const match = Array.isArray(matchesRes?.matches)
        ? matchesRes.matches.find((m) => (m._id || m.matchId || m.id) === matchId) ||
          matchesRes.matches[0]
        : null;

      if (match?.snapshot || match?.scorecard) {
        updateFromNetwork({
          snapshot: match?.snapshot,
          scorecard: match?.scorecard,
        });
      }

      const latestSeq =
        typeof match?.snapshot?.seq === 'number' ? match.snapshot.seq : null;

      let list = [];
      if (latestSeq === null || latestSeq > 0) {
        const since = computeInitialBallsSince(latestSeq, MAX_BALLS);
        const ballsRes = await apiFetch(buildBallsUrl(matchId, since));
        list = Array.isArray(ballsRes?.balls) ? ballsRes.balls : [];
      }

      if (!mountedRef.current) return;

      for (const b of list) {
        if (typeof b.seq === 'number') {
          if (b.seq > lastSeqRef.current) lastSeqRef.current = b.seq;
          rememberSeq(b.seq, lastSeqRef.current);
        }
      }
      if (latestSeq !== null && latestSeq > lastSeqRef.current) {
        lastSeqRef.current = latestSeq;
      }
      setBalls(mergeBallsDescending([], list, MAX_BALLS).balls);
    } catch (err) {
      if (mountedRef.current) {
        setError(err.message || 'Unable to load match data');
        if (
          (snapshotRef.current || scorecardRef.current) &&
          savedAtRef.current !== null
        ) {
          setOfflineMeta({ stale: true, savedAt: savedAtRef.current });
        }
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [matchId, rememberSeq, updateFromNetwork]);

  const refreshMatch = useCallback(async () => {
    try {
      const matchesRes = await apiFetch('/api/matches');
      if (!mountedRef.current) return null;
      const match = Array.isArray(matchesRes?.matches)
        ? matchesRes.matches.find((m) => (m._id || m.matchId || m.id) === matchId) ||
          matchesRes.matches[0]
        : null;
      if (match?.snapshot || match?.scorecard) {
        updateFromNetwork({
          snapshot: match?.snapshot,
          scorecard: match?.scorecard,
        });
      }
      return match;
    } catch {
      // Non-fatal background refresh
      return null;
    }
  }, [matchId, updateFromNetwork]);

  useEffect(() => {
    const handleOffline = () => {
      if (
        (snapshotRef.current || scorecardRef.current) &&
        savedAtRef.current !== null
      ) {
        setOfflineMeta({ stale: true, savedAt: savedAtRef.current });
      }
    };
    window.addEventListener('offline', handleOffline);
    return () => window.removeEventListener('offline', handleOffline);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    lastSeqRef.current = -1;
    seenSeqsRef.current = new Set();
    attemptRef.current = 0;
    let stopped = false;

    function connect() {
      if (!mountedRef.current || stopped) return;

      const since = lastSeqRef.current >= 0 ? lastSeqRef.current : null;
      const url = buildWsUrl(matchId, since);
      const ws = new WebSocket(url);
      wsRef.current = ws;

      if (since !== null) {
        setConnectionStatus('catching_up');
      } else {
        setConnectionStatus('reconnecting');
      }

      ws.onopen = async () => {
        if (!mountedRef.current || wsRef.current !== ws) return;
        attemptRef.current = 0;

        if (lastSeqRef.current >= 0) {
          setConnectionStatus('catching_up');
          try {
            await fetchGap(lastSeqRef.current);
          } catch {
            // Fallback to live even if gap HTTP check fails
          }
        }
        if (mountedRef.current && wsRef.current === ws) {
          setConnectionStatus('live');
          setCatchingUpCount(0);
        }
      };

      ws.onmessage = async (event) => {
        if (!mountedRef.current || wsRef.current !== ws) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg?.type === 'ball' && typeof msg.seq === 'number') {
          if (seenSeqsRef.current.has(msg.seq)) {
            return;
          }

          if (lastSeqRef.current >= 0 && msg.seq > lastSeqRef.current + 1) {
            setConnectionStatus('catching_up');
            setCatchingUpCount(msg.seq - lastSeqRef.current - 1);
            try {
              await fetchGap(lastSeqRef.current);
            } catch {
              // Ignore transient gap fetch error
            }
            if (mountedRef.current) {
              setConnectionStatus('live');
              setCatchingUpCount(0);
            }
          }

          if (msg.seq > lastSeqRef.current) {
            lastSeqRef.current = msg.seq;
          }
          rememberSeq(msg.seq, lastSeqRef.current);

          if (msg.snapshot || msg.scorecard) {
            updateFromNetwork({
              snapshot: msg.snapshot,
              scorecard: msg.scorecard,
            });
          } else if (savedAtRef.current !== null) {
            // Fresh live data keeps the cached snapshot marked as current.
            setOfflineMeta({ stale: false, savedAt: Date.now() });
          }

          setBalls((prev) => mergeBallsDescending(prev, [msg], MAX_BALLS).balls);

          const srText = formatScreenReaderAnnouncement(msg);
          if (srText) {
            setAnnouncement(srText);
          }
          return;
        }

        if (msg?.type === 'commentary' && typeof msg.seq === 'number') {
          setBalls((prev) =>
            prev.map((b) =>
              b.seq === msg.seq
                ? { ...b, commentary: { text: msg.text, source: msg.source || 'template' } }
                : b
            )
          );
          return;
        }

        onEventRef.current?.(msg);
      };

      ws.onclose = () => {
        if (!mountedRef.current || stopped || wsRef.current !== ws) return;
        setConnectionStatus('reconnecting');
        const delay = computeBackoffMs(attemptRef.current);
        attemptRef.current += 1;
        reconnectTimerRef.current = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        // Close handler handles reconnect with backoff
      };
    }

    const handleOnline = () => {
      if (!mountedRef.current || stopped) return;
      refreshMatch();
      const ws = wsRef.current;
      if (
        !ws ||
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING
      ) {
        clearTimeout(reconnectTimerRef.current);
        attemptRef.current = 0;
        connect();
      }
    };
    window.addEventListener('online', handleOnline);

    (async () => {
      await loadInitial();
      if (!mountedRef.current || stopped) return;
      connect();
    })();

    return () => {
      stopped = true;
      mountedRef.current = false;
      window.removeEventListener('online', handleOnline);
      clearTimeout(reconnectTimerRef.current);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      }
    };
  }, [
    matchId,
    fetchGap,
    loadInitial,
    refreshMatch,
    reloadNonce,
    rememberSeq,
    updateFromNetwork,
  ]);

  const retry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  return {
    balls,
    snapshot,
    scorecard,
    offlineStale: Boolean(offlineMeta?.stale),
    offlineSavedAt: offlineMeta?.savedAt ?? null,
    connectionStatus,
    catchingUpCount,
    loading,
    error,
    announcement,
    retry,
    refreshMatch,
  };
}
