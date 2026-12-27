/**
 * Shared sliding-window request budget for one LLM provider/API key.
 *
 * Defaults match Groq's 10 requests/minute free tier:
 *  - total: at most 10 requests in any 60 s window
 *  - commentary: at most 5 of those (the other 5 are reserved for
 *    moderation, Ask, and innings summaries)
 */
export const DEFAULT_TOTAL_RPM = 10;
export const DEFAULT_COMMENTARY_RPM = 5;
export const DEFAULT_BUDGET_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_RETRY_MS = 5000;
// Daily request limits used to size the default commentary cap per provider.
// Groq free tier: 100 requests/day (verified from x-ratelimit-limit-requests).
// Gemini free tier Flash-class models: 200 requests/day.
// OpenAI paid usage is not request/day capped, so use a conservative budget.
// Override with LLM_DAILY_REQUEST_LIMIT when your model/account differs.
export const PROVIDER_DAILY_REQUEST_LIMITS = Object.freeze({
  groq: 100,
  gemini: 200,
  openai: 1000,
});
export const DEFAULT_PROVIDER_DAILY_REQUEST_LIMIT = 100;
// Keep 30% for commentary so ~70% of the provider's real daily requests stay
// available for moderation, Ask, and innings summaries.
export const DEFAULT_COMMENTARY_BUDGET_SHARE = 0.3;
export const DEFAULT_DAILY_COMMENTARY_CAP = 30;
export const DEFAULT_COMMENTARY_INTERVAL_MS = 12_000;

export function resolveProviderDailyRequestLimit({
  provider,
  explicitLimit,
} = {}) {
  const explicit = Number(explicitLimit);
  if (Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
  const key = String(provider || '')
    .trim()
    .toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(PROVIDER_DAILY_REQUEST_LIMITS, key)) {
    return PROVIDER_DAILY_REQUEST_LIMITS[key];
  }
  return DEFAULT_PROVIDER_DAILY_REQUEST_LIMIT;
}

/**
 * Resolve the daily commentary cap: explicit env/options override wins,
 * otherwise derive 30% of the current provider's real daily request limit.
 */
export function resolveDailyCommentaryCap({
  provider,
  providerDailyLimit,
  envCap,
  share = DEFAULT_COMMENTARY_BUDGET_SHARE,
} = {}) {
  const explicit =
    envCap === null || envCap === undefined || String(envCap).trim() === ''
      ? NaN
      : Number(envCap);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  const limit = resolveProviderDailyRequestLimit({
    provider,
    explicitLimit: providerDailyLimit,
  });
  return Math.max(0, Math.floor(limit * share));
}

/**
 * At one batched call per `intervalMs`, `cap` calls cover this many minutes of
 * continuous play (each call covers the balls since the previous call).
 */
export function commentaryMinutesForCap(
  cap,
  intervalMs = DEFAULT_COMMENTARY_INTERVAL_MS
) {
  const calls = Number(cap);
  const interval = Number(intervalMs);
  if (!Number.isFinite(calls) || !Number.isFinite(interval) || calls <= 0 || interval <= 0) {
    return 0;
  }
  return Math.round(((calls * interval) / 60_000) * 100) / 100;
}

/** Milliseconds until the next UTC midnight (when daily quotas reset). */
export function msUntilNextUtcMidnight(now = Date.now()) {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.max(1000, next - now);
}

export function createRequestBudget({
  totalLimit = DEFAULT_TOTAL_RPM,
  commentaryLimit = DEFAULT_COMMENTARY_RPM,
  windowMs = DEFAULT_BUDGET_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const entries = []; // { at, kind: 'commentary' | 'other' }, chronological

  function prune(at) {
    while (entries.length > 0 && at - entries[0].at >= windowMs) {
      entries.shift();
    }
  }

  function counts() {
    let commentary = 0;
    for (const entry of entries) {
      if (entry.kind === 'commentary') commentary += 1;
    }
    return {
      total: entries.length,
      commentary,
      other: entries.length - commentary,
      totalLimit,
      commentaryLimit,
      windowMs,
    };
  }

  function retryDelayFor(predicate, at) {
    const oldest = entries.find(predicate);
    if (!oldest) return 0;
    return Math.max(1, windowMs - (at - oldest.at));
  }

  /**
   * Try to reserve one request of `kind` ('commentary' | 'other').
   * Returns { allowed, reason, retryAfterMs, counts }.
   */
  function tryAcquire(kind, at = now()) {
    prune(at);
    const commentaryCount = entries.reduce(
      (n, entry) => n + (entry.kind === 'commentary' ? 1 : 0),
      0
    );

    if (kind === 'commentary' && commentaryCount >= commentaryLimit) {
      return {
        allowed: false,
        reason: 'commentary_budget',
        retryAfterMs: retryDelayFor((entry) => entry.kind === 'commentary', at),
        counts: counts(),
      };
    }

    if (entries.length >= totalLimit) {
      return {
        allowed: false,
        reason: 'total_budget',
        retryAfterMs: retryDelayFor(() => true, at),
        counts: counts(),
      };
    }

    entries.push({ at, kind });
    return {
      allowed: true,
      reason: null,
      retryAfterMs: 0,
      counts: counts(),
    };
  }

  function snapshot(at = now()) {
    prune(at);
    return counts();
  }

  return {
    tryAcquire,
    snapshot,
    config: { totalLimit, commentaryLimit, windowMs },
  };
}

function parseDurationMs(text) {
  const unitRegex = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi;
  let totalMs = 0;
  let matched = false;
  let m;
  while ((m = unitRegex.exec(String(text))) !== null) {
    matched = true;
    const value = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'ms') totalMs += value;
    else if (unit === 's') totalMs += value * 1000;
    else if (unit === 'm') totalMs += value * 60_000;
    else if (unit === 'h') totalMs += value * 3_600_000;
  }
  return matched ? Math.max(0, Math.ceil(totalMs)) : null;
}

/**
 * Parse how long to wait after an HTTP 429.
 * Priority: Retry-After header (seconds or HTTP date) -> structured retry_after
 * field -> Gemini RetryInfo retryDelay -> "try again/retry in 6.3s" / "1m2.4s" /
 * "420ms" in the error message -> default.
 */
export function parseRetryAfterMs({
  headerValue,
  bodyText,
  now = Date.now(),
  defaultMs = DEFAULT_RATE_LIMIT_RETRY_MS,
} = {}) {
  if (headerValue !== null && headerValue !== undefined) {
    const raw = String(headerValue).trim();
    if (raw) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.ceil(seconds * 1000);
      }
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) {
        return Math.max(0, dateMs - now);
      }
    }
  }

  let message = '';
  if (bodyText) {
    const text = String(bodyText);
    try {
      const parsed = JSON.parse(text);
      const retryField = parsed?.error?.retry_after ?? parsed?.retry_after;
      if (retryField !== undefined && retryField !== null && Number.isFinite(Number(retryField))) {
        return Math.max(0, Math.ceil(Number(retryField) * 1000));
      }
      const details = parsed?.error?.details;
      if (Array.isArray(details)) {
        for (const detail of details) {
          if (typeof detail?.retryDelay === 'string') {
            const parsedDelay = parseDurationMs(detail.retryDelay);
            if (parsedDelay !== null) return parsedDelay;
          }
        }
      }
      message =
        parsed?.error?.message || parsed?.message || (typeof parsed?.error === 'string' ? parsed.error : '');
    } catch {
      message = text;
    }
    const msg = String(message || '');

    // Groq: "try again in 6.3s", "try again in 14m24s", "try again in 1h2m3.5s",
    // "try again in 420ms". Gemini: "Please retry in 34.5s."
    const retryMatch = msg.match(
      /(?:try again|retry) in\s+([0-9.\s]*(?:ms|h|m|s)[0-9hms.\s]*)/i
    );
    if (retryMatch) {
      const parsedDelay = parseDurationMs(retryMatch[1]);
      if (parsedDelay !== null) return parsedDelay;
    }
  }

  return defaultMs;
}
