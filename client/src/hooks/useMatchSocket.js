import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api.js';
import {
  buildWsUrl,
  computeBackoffMs,
  formatScreenReaderAnnouncement,
  mergeBallsDescending,
} from '../lib/wsHelpers.js';

export function useMatchSocket(matchId = 'demo', { onEvent } = {}) {
  const [balls, setBalls] = useState([]);
  const [snapshot, setSnapshot] = useState(null);
  const [scorecard, setScorecard] = useState(null);
  const [connectionStatus, setConnectionStatus] = useState('reconnecting');
  const [catchingUpCount, setCatchingUpCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [announcement, setAnnouncement] = useState('');

  const lastSeqRef = useRef(-1);
  const seenSeqsRef = useRef(new Set());
  const attemptRef = useRef(0);
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const mountedRef = useRef(true);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const fetchGap = useCallback(
    async (sinceSeq) => {
      const data = await apiFetch(
        `/api/matches/${encodeURIComponent(matchId)}/balls?since=${Math.max(0, sinceSeq)}`
      );
      const list = Array.isArray(data?.balls) ? data.balls : [];
      if (list.length > 0 && mountedRef.current) {
        setCatchingUpCount(list.length);
        for (const b of list) {
          if (typeof b.seq === 'number') {
            seenSeqsRef.current.add(b.seq);
            if (b.seq > lastSeqRef.current) lastSeqRef.current = b.seq;
          }
        }
        setBalls((prev) => mergeBallsDescending(prev, list).balls);
      }
      return list;
    },
    [matchId]
  );

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [matchesRes, ballsRes] = await Promise.all([
        apiFetch('/api/matches'),
        apiFetch(`/api/matches/${encodeURIComponent(matchId)}/balls?since=0`),
      ]);

      if (!mountedRef.current) return;

      const match = Array.isArray(matchesRes?.matches)
        ? matchesRes.matches.find((m) => (m._id || m.matchId || m.id) === matchId) ||
          matchesRes.matches[0]
        : null;

      if (match?.snapshot) setSnapshot(match.snapshot);
      if (match?.scorecard) setScorecard(match.scorecard);

      const list = Array.isArray(ballsRes?.balls) ? ballsRes.balls : [];
      for (const b of list) {
        if (typeof b.seq === 'number') {
          seenSeqsRef.current.add(b.seq);
          if (b.seq > lastSeqRef.current) lastSeqRef.current = b.seq;
        }
      }
      setBalls(mergeBallsDescending([], list).balls);
    } catch (err) {
      if (mountedRef.current) {
        setError(err.message || 'Unable to load match data');
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [matchId]);

  const refreshMatch = useCallback(async () => {
    try {
      const matchesRes = await apiFetch('/api/matches');
      if (!mountedRef.current) return;
      const match = Array.isArray(matchesRes?.matches)
        ? matchesRes.matches.find((m) => (m._id || m.matchId || m.id) === matchId) ||
          matchesRes.matches[0]
        : null;
      if (match?.snapshot) setSnapshot(match.snapshot);
      if (match?.scorecard) setScorecard(match.scorecard);
    } catch {
      // Non-fatal background refresh
    }
  }, [matchId]);

  useEffect(() => {
    mountedRef.current = true;
    lastSeqRef.current = -1;
    seenSeqsRef.current = new Set();
    attemptRef.current = 0;

    loadInitial();

    function connect() {
      if (!mountedRef.current) return;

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
        if (!mountedRef.current) return;
        attemptRef.current = 0;

        if (lastSeqRef.current >= 0) {
          setConnectionStatus('catching_up');
          try {
            await fetchGap(lastSeqRef.current);
          } catch {
            // Fallback to live even if gap HTTP check fails
          }
        }
        if (mountedRef.current) {
          setConnectionStatus('live');
          setCatchingUpCount(0);
        }
      };

      ws.onmessage = async (event) => {
        if (!mountedRef.current) return;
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

          seenSeqsRef.current.add(msg.seq);
          if (msg.seq > lastSeqRef.current) {
            lastSeqRef.current = msg.seq;
          }

          if (msg.snapshot) setSnapshot(msg.snapshot);
          if (msg.scorecard) setScorecard(msg.scorecard);

          setBalls((prev) => mergeBallsDescending(prev, [msg]).balls);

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
        if (!mountedRef.current) return;
        setConnectionStatus('reconnecting');
        const delay = computeBackoffMs(attemptRef.current);
        attemptRef.current += 1;
        reconnectTimerRef.current = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        // Close handler handles reconnect with backoff
      };
    }

    connect();

    return () => {
      mountedRef.current = false;
      clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
      }
    };
  }, [matchId, fetchGap, loadInitial]);

  return {
    balls,
    snapshot,
    scorecard,
    connectionStatus,
    catchingUpCount,
    loading,
    error,
    announcement,
    retry: loadInitial,
    refreshMatch,
  };
}
