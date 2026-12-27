const STORAGE_PREFIX = 'krikbuzz_offline_scorecard_v1:';
const SNAPSHOT_VERSION = 1;

export function offlineScorecardKey(matchId) {
  return `${STORAGE_PREFIX}${matchId}`;
}

/**
 * Save only the public match snapshot/scorecard for offline viewing.
 * Never pass auth tokens or user-specific payloads here.
 */
export function saveOfflineScorecard(matchId, { snapshot = null, scorecard = null } = {}) {
  if (!matchId || (!snapshot && !scorecard)) return null;
  try {
    const savedAt = Date.now();
    const entry = {
      version: SNAPSHOT_VERSION,
      matchId,
      savedAt,
      snapshot,
      scorecard,
    };
    localStorage.setItem(offlineScorecardKey(matchId), JSON.stringify(entry));
    return savedAt;
  } catch {
    return null;
  }
}

export function loadOfflineScorecard(matchId) {
  if (!matchId) return null;
  try {
    const raw = localStorage.getItem(offlineScorecardKey(matchId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== SNAPSHOT_VERSION ||
      parsed.matchId !== matchId ||
      !Number.isFinite(parsed.savedAt)
    ) {
      return null;
    }
    if (!Number.isFinite(new Date(parsed.savedAt).getTime())) return null;
    const snapshot =
      parsed.snapshot && typeof parsed.snapshot === 'object' ? parsed.snapshot : null;
    const scorecard =
      parsed.scorecard && typeof parsed.scorecard === 'object' ? parsed.scorecard : null;
    if (!snapshot && !scorecard) return null;
    return {
      matchId: parsed.matchId,
      savedAt: parsed.savedAt,
      snapshot,
      scorecard,
    };
  } catch {
    return null;
  }
}

export function clearOfflineScorecard(matchId) {
  if (!matchId) return;
  try {
    localStorage.removeItem(offlineScorecardKey(matchId));
  } catch {
    // Ignore storage errors
  }
}

export function formatOfflineSavedAt(savedAt) {
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
    return 'unknown time';
  }
  const date = new Date(savedAt);
  if (!Number.isFinite(date.getTime())) return 'unknown time';
  try {
    return date.toLocaleString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return date.toISOString();
  }
}
