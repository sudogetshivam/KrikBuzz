/**
 * Single LLM adapter module. Provider, key, and model come from env.
 *
 * Priority (highest -> lowest): moderation, ask, summary, commentary.
 *  - Commentary is capped per minute and per UTC day, only calls when viewers
 *    are connected (queue-side), and waits for any higher-priority call to
 *    finish before using a request slot.
 *  - Moderation, Ask and summaries share the remaining budget/slots.
 *
 * Provider handling:
 *  - `gemini` -> Google Generative Language API.
 *  - `groq`, `openai`, or any provider with LLM_BASE_URL -> OpenAI-compatible chat completions.
 *    LLM_BASE_URL may be either the base (e.g. https://openrouter.ai/api/v1) or the full
 *    `/chat/completions` endpoint.
 *  - Optional fallback provider (LLM_FALLBACK_*) is tried only when the primary
 *    provider returns HTTP 429. A daily-limit 429 puts that provider on a shared
 *    cooldown until its retry-after; requests either use the fallback (if healthy)
 *    or fail fast until retry-after, then resume automatically.
 *
 * Reasoning models (gpt-oss, o-series, qwen3, deepseek-r1, ...) spend completion tokens on
 * hidden reasoning, which can leave `content` empty when the cap is too small. We send
 * `max_completion_tokens` (not the deprecated `max_tokens`) and default `reasoning_effort`
 * to `low` for those models so the answer fits in the budget and stays fast.
 */

import {
  commentaryMinutesForCap,
  createRequestBudget,
  DEFAULT_COMMENTARY_INTERVAL_MS,
  msUntilNextUtcMidnight,
  parseRetryAfterMs,
  resolveDailyCommentaryCap,
  resolveProviderDailyRequestLimit,
} from './requestBudget.js';

const OPENAI_COMPAT_URLS = {
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
};
const REASONING_MODEL_RE =
  /(gpt-oss|deepseek[-_]?r1|qwq|qwen3|thinking|reasoner|gpt-5|(^|\/)o[134](\b|-))/i;
const DEFAULT_MAX_COMPLETION_TOKENS = 300;
const DEFAULT_REASONING_EFFORT = 'low';
const LOG_REASON_MAX = 240;
const MIN_LOW_PRIORITY_CALL_BUDGET_MS = 250;
const DAILY_LIMIT_RE =
  /(requests?\s+per\s+day|tokens?\s+per\s+day|\bRPD\b|\bTPD\b|daily\s+(?:limit|quota)|per\s+day)/i;

export const LLM_PRIORITY_ORDER = ['moderation', 'ask', 'summary', 'commentary'];
const PRIORITY_ALIASES = {
  moderation: 'moderation',
  high: 'moderation',
  ask: 'ask',
  summary: 'summary',
  normal: 'summary',
  commentary: 'commentary',
  low: 'commentary',
};

export function normalizePriority(priority) {
  const key = String(priority || '').trim().toLowerCase();
  return PRIORITY_ALIASES[key] || 'summary';
}

function truncate(text, max = LOG_REASON_MAX) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

function resolveOpenAiEndpoint(provider, baseUrlRaw) {
  if (baseUrlRaw) {
    const trimmed = baseUrlRaw.replace(/\/+$/, '');
    return /\/chat\/completions$/i.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
  }
  return OPENAI_COMPAT_URLS[provider] || '';
}

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function parseProviderConfig(env, prefix) {
  const provider = String(env[`${prefix}PROVIDER`] || '')
    .trim()
    .toLowerCase();
  const apiKey = String(env[`${prefix}API_KEY`] || '')
    .trim()
    .replace(/^Bearer\s+/i, '');
  const model = String(env[`${prefix}MODEL`] || '').trim();
  const baseUrlRaw = String(env[`${prefix}BASE_URL`] || '').trim();
  const isGemini = provider === 'gemini';
  const endpoint = isGemini ? '' : resolveOpenAiEndpoint(provider, baseUrlRaw);
  const hasCoreConfig = Boolean(provider && apiKey && model);
  const enabled = hasCoreConfig && Boolean(isGemini || endpoint);
  const configuredEffort = String(env[`${prefix}REASONING_EFFORT`] || '')
    .trim()
    .toLowerCase();
  const reasoningEffortOverride = ['low', 'medium', 'high'].includes(configuredEffort)
    ? configuredEffort
    : '';
  return {
    provider,
    apiKey,
    model,
    endpoint,
    isGemini,
    hasCoreConfig,
    enabled,
    reasoningEffortOverride,
  };
}

export function createLlmAdapter(env = {}, options = {}) {
  const requestBudget = options.budget || createRequestBudget();
  const primaryConfig = parseProviderConfig(env, 'LLM_');
  const fallbackConfig = parseProviderConfig(env, 'LLM_FALLBACK_');
  const fallbackEnabled = primaryConfig.enabled && fallbackConfig.enabled;
  const enabled = primaryConfig.enabled;

  const providerDailyLimit = resolveProviderDailyRequestLimit({
    provider: primaryConfig.provider,
    explicitLimit:
      env.LLM_DAILY_REQUEST_LIMIT !== undefined
        ? env.LLM_DAILY_REQUEST_LIMIT
        : env.LLM_PROVIDER_DAILY_REQUEST_LIMIT,
  });
  const envDailyCap = env.LLM_DAILY_COMMENTARY_CAP;
  const hasEnvDailyCap =
    envDailyCap !== undefined &&
    envDailyCap !== null &&
    String(envDailyCap).trim() !== '';
  const envCapFromProviderDefault =
    env.LLM_DAILY_COMMENTARY_CAP_SOURCE === 'provider_default';
  const hasOptionDailyCap = options.dailyCommentaryLimit !== undefined;
  let dailyCommentaryCap;
  let dailyCommentaryCapSource;
  if (hasOptionDailyCap) {
    dailyCommentaryCap = Number(options.dailyCommentaryLimit);
    dailyCommentaryCapSource = 'option';
  } else if (hasEnvDailyCap && !envCapFromProviderDefault) {
    dailyCommentaryCap = Number(envDailyCap);
    dailyCommentaryCapSource = 'env';
  } else {
    dailyCommentaryCap = resolveDailyCommentaryCap({
      provider: primaryConfig.provider,
      providerDailyLimit,
    });
    dailyCommentaryCapSource = 'provider_default';
  }
  dailyCommentaryCap = Number.isFinite(dailyCommentaryCap)
    ? Math.max(0, Math.floor(dailyCommentaryCap))
    : Math.max(
        0,
        Math.floor(
          resolveDailyCommentaryCap({
            provider: primaryConfig.provider,
            providerDailyLimit,
          })
        )
      );

  const envInterval = Number(env.LLM_COMMENTARY_INTERVAL_MS);
  const commentaryIntervalMs =
    Number.isFinite(envInterval) && envInterval >= 1000
      ? Math.floor(envInterval)
      : DEFAULT_COMMENTARY_INTERVAL_MS;
  // Keep the adapter's direct-call throttle below the configured batch interval
  // so a smaller configured interval is never blocked by the legacy 2s guard.
  const commentaryMinIntervalMs =
    options.commentaryMinIntervalMs !== undefined
      ? Number(options.commentaryMinIntervalMs)
      : Math.min(2000, Math.max(0, commentaryIntervalMs - 500));

  if (primaryConfig.hasCoreConfig && !primaryConfig.enabled) {
    console.warn(
      `[llm] Unsupported LLM_PROVIDER "${primaryConfig.provider}" with no LLM_BASE_URL; LLM features disabled.`
    );
  }
  if (fallbackConfig.hasCoreConfig && !fallbackConfig.enabled) {
    console.warn(
      `[llm] Unsupported LLM_FALLBACK_PROVIDER "${fallbackConfig.provider}" with no LLM_FALLBACK_BASE_URL; fallback disabled.`
    );
  }

  return buildAdapter({
    primaryConfig,
    fallbackConfig,
    fallbackEnabled,
    enabled,
    requestBudget,
    dailyCommentaryCap,
    dailyCommentaryCapSource,
    providerDailyLimit,
    commentaryIntervalMs,
    commentaryMinIntervalMs,
    options,
  });
}

function buildAdapter({
  primaryConfig,
  fallbackConfig,
  fallbackEnabled,
  enabled,
  requestBudget,
  dailyCommentaryCap,
  dailyCommentaryCapSource,
  providerDailyLimit,
  commentaryIntervalMs,
  commentaryMinIntervalMs,
  options,
}) {
  const secrets = [primaryConfig.apiKey, fallbackEnabled ? fallbackConfig.apiKey : ''].filter(
    Boolean
  );

  function redact(text) {
    let out = String(text ?? '');
    for (const secret of secrets) {
      out = out.split(secret).join('[redacted]');
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [redacted]');
    out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1[redacted]');
    return out;
  }

  function logFailure(detail) {
    // Never log the API key, request headers, or raw prompts/user messages.
    console.warn(`[llm] ${redact(detail)}`);
  }

  function logInfo(detail) {
    console.log(`[llm] ${redact(detail)}`);
  }

  const estimatedCommentaryMinutes = commentaryMinutesForCap(
    dailyCommentaryCap,
    commentaryIntervalMs
  );
  if (enabled) {
    logInfo(
      `commentary budget provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
        `providerDailyLimit=${providerDailyLimit} cap=${dailyCommentaryCap} ` +
        `capSource=${dailyCommentaryCapSource} intervalMs=${commentaryIntervalMs} ` +
        `estimatedMinutes=${estimatedCommentaryMinutes}`
    );
  }

  let highPriorityInFlight = 0;
  let highPriorityWaiters = [];
  let lastCommentaryAt = 0;
  let requestCount = 0;
  let cooldownBlocked = 0;
  let budgetDenied = 0;
  let fallbackRequests = 0;
  let fallbackSuccesses = 0;
  let dailyCommentary = {
    dayKey: new Date().toISOString().slice(0, 10),
    count: 0,
  };

  const primary = createProviderRuntime(primaryConfig, { logFailure });
  const fallback = fallbackEnabled
    ? createProviderRuntime(fallbackConfig, { logFailure })
    : null;

  function releaseHighPriorityWaiters() {
    if (highPriorityInFlight > 0 || highPriorityWaiters.length === 0) return;
    const waiters = highPriorityWaiters;
    highPriorityWaiters = [];
    for (const resolve of waiters) resolve(true);
  }

  function waitForHighPriority(maxWaitMs) {
    if (highPriorityInFlight === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(false), Math.max(0, maxWaitMs));
      highPriorityWaiters.push(() => finish(true));
    });
  }

  function refreshDailyCounter(now = Date.now()) {
    const dayKey = new Date(now).toISOString().slice(0, 10);
    if (dailyCommentary.dayKey !== dayKey) {
      dailyCommentary = { dayKey, count: 0 };
    }
    return dailyCommentary;
  }

  function checkDailyCommentaryCap(now = Date.now()) {
    const counter = refreshDailyCounter(now);
    if (counter.count >= dailyCommentaryCap) {
      return {
        allowed: false,
        reason: 'daily_commentary_cap',
        used: counter.count,
        cap: dailyCommentaryCap,
        retryAfterMs: msUntilNextUtcMidnight(now),
      };
    }
    return {
      allowed: true,
      used: counter.count,
      cap: dailyCommentaryCap,
      retryAfterMs: 0,
    };
  }

  function providerSelection(now = Date.now()) {
    const primaryRem = primary.cooldownRemainingMs(now);
    const fallbackRem = fallback ? fallback.cooldownRemainingMs(now) : 0;
    const primaryAvail = primaryConfig.enabled && primaryRem <= 0;
    const fallbackAvail = Boolean(fallback && fallbackRem <= 0);
    let retryAfterMs = 0;
    if (!primaryAvail && !fallbackAvail) {
      const remaining = [];
      if (primaryConfig.enabled) remaining.push(Math.max(0, primaryRem));
      if (fallback) remaining.push(Math.max(0, fallbackRem));
      retryAfterMs = remaining.length
        ? Math.max(1, Math.ceil(Math.min(...remaining)))
        : 1;
    }
    return {
      primaryAvail,
      fallbackAvail,
      primaryRem,
      fallbackRem,
      retryAfterMs,
    };
  }

  function acquireRequestSlot(kind, priority) {
    const now = Date.now();
    const decision = requestBudget.tryAcquire(kind, now);
    if (!decision.allowed) {
      budgetDenied += 1;
      logFailure(
        `request skipped provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
          `status=budget kind=${kind} priority=${priority} reason=${decision.reason} ` +
          `retryAfterMs=${decision.retryAfterMs} ` +
          `totalInWindow=${decision.counts.total} commentaryInWindow=${decision.counts.commentary}`
      );
      throw makeError(
        'LLM_BUDGET_EXHAUSTED',
        `LLM request budget exhausted (${decision.reason})`,
        {
          retryAfterMs: decision.retryAfterMs,
          budgetReason: decision.reason,
          priority,
        }
      );
    }
    requestCount += 1;
  }

  function combined429Error(primaryErr, fallbackErr) {
    const now = Date.now();
    const remaining = [];
    if (primary.cooldownRemainingMs(now) > 0) remaining.push(primary.cooldownRemainingMs(now));
    if (fallback && fallback.cooldownRemainingMs(now) > 0) {
      remaining.push(fallback.cooldownRemainingMs(now));
    }
    const retryAfterMs = remaining.length
      ? Math.min(...remaining)
      : Math.min(primaryErr?.retryAfterMs || 5000, fallbackErr?.retryAfterMs || 5000);
    logFailure(
      `all providers rate limited primary=${primaryConfig.provider} fallback=${fallbackConfig.provider} ` +
        `status=429 retryAfterMs=${Math.ceil(retryAfterMs)} ` +
        `primaryDailyLimit=${Boolean(primaryErr?.dailyLimit)} ` +
        `fallbackDailyLimit=${Boolean(fallbackErr?.dailyLimit)}`
    );
    return makeError('LLM_HTTP_429', 'LLM HTTP 429 on primary and fallback providers', {
      status: 429,
      retryAfterMs: Math.max(1, Math.ceil(retryAfterMs)),
      dailyLimit: Boolean(primaryErr?.dailyLimit || fallbackErr?.dailyLimit),
      primaryRetryAfterMs: primaryErr?.retryAfterMs,
      fallbackRetryAfterMs: fallbackErr?.retryAfterMs,
    });
  }

  async function executeWithProviders({
    system,
    prompt,
    timeoutMs,
    temperature,
    maxTokens,
    priority,
    kind,
    selection,
    deadlineAt,
  }) {
    const sel = selection || providerSelection(Date.now());
    if (!sel.primaryAvail && !sel.fallbackAvail) {
      cooldownBlocked += 1;
      logFailure(
        `request skipped provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
          `status=cooldown reason=retry_delay kind=${kind} priority=${priority} ` +
          `retryAfterMs=${sel.retryAfterMs}`
      );
      throw makeError(
        'LLM_RATE_LIMITED',
        `LLM rate limit cooldown (${sel.retryAfterMs}ms remaining)`,
        { status: 429, retryAfterMs: sel.retryAfterMs, priority, kind }
      );
    }

    if (!sel.primaryAvail && sel.fallbackAvail) {
      cooldownBlocked += 1;
      logFailure(
        `primary cooling provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
          `status=cooldown reason=retry_delay kind=${kind} priority=${priority} ` +
          `retryAfterMs=${Math.max(1, Math.ceil(sel.primaryRem))} usingFallback=${fallbackConfig.provider}`
      );
      fallbackRequests += 1;
      try {
        const out = await fallback.callProvider({
          system,
          prompt,
          timeoutMs,
          temperature,
          maxTokens,
        });
        fallbackSuccesses += 1;
        logInfo(
          `fallback succeeded provider=${fallbackConfig.provider} model=${fallbackConfig.model} ` +
            `status=ok kind=${kind} priority=${priority}`
        );
        return out;
      } catch (err) {
        if (err?.code === 'LLM_HTTP_429') {
          throw combined429Error(err, err);
        }
        throw err;
      }
    }

    // Primary is available: try it first.
    try {
      return await primary.callProvider({
        system,
        prompt,
        timeoutMs,
        temperature,
        maxTokens,
      });
    } catch (err) {
      if (err?.code !== 'LLM_HTTP_429') throw err;
      if (!fallback || fallback.cooldownRemainingMs(Date.now()) > 0) throw err;

      const remaining = Math.max(0, deadlineAt - Date.now());
      if (remaining < 50) {
        logFailure(
          `fallback skipped provider=${fallbackConfig.provider} model=${fallbackConfig.model} ` +
            `status=fallback reason=timeout_budget remainingMs=${Math.ceil(remaining)} priority=${priority} kind=${kind}`
        );
        throw err;
      }
      fallbackRequests += 1;
      logFailure(
        `fallback attempt provider=${fallbackConfig.provider} model=${fallbackConfig.model} ` +
          `status=fallback reason=primary_status_429 priority=${priority} kind=${kind} timeoutMs=${Math.ceil(remaining)}`
      );
      try {
        const out = await fallback.callProvider({
          system,
          prompt,
          timeoutMs: remaining,
          temperature,
          maxTokens,
        });
        fallbackSuccesses += 1;
        logInfo(
          `fallback succeeded provider=${fallbackConfig.provider} model=${fallbackConfig.model} ` +
            `status=ok kind=${kind} priority=${priority}`
        );
        return out;
      } catch (fallbackErr) {
        if (fallbackErr?.code === 'LLM_HTTP_429') {
          throw combined429Error(err, fallbackErr);
        }
        logFailure(
          `fallback failure provider=${fallbackConfig.provider} model=${fallbackConfig.model} ` +
            `status=error reason=${fallbackErr?.code || 'LLM_ERROR'} priority=${priority} kind=${kind}`
        );
        // Keep the original 429 so callers respect the primary provider's retry delay.
        throw err;
      }
    }
  }

  function getCommentaryAvailability(now = Date.now()) {
    const daily = checkDailyCommentaryCap(now);
    if (!daily.allowed) {
      return {
        available: false,
        reason: 'daily_commentary_cap',
        retryAfterMs: daily.retryAfterMs,
        used: daily.used,
        cap: daily.cap,
      };
    }
    const selection = providerSelection(now);
    if (!selection.primaryAvail && !selection.fallbackAvail) {
      return {
        available: false,
        reason: 'rate_limited',
        retryAfterMs: selection.retryAfterMs,
      };
    }
    return { available: true, reason: null, retryAfterMs: 0 };
  }

  async function generate({
    system,
    prompt,
    priority = 'summary', // moderation | ask | summary | commentary (legacy: high/normal/low)
    timeoutMs = 4000,
    temperature = 0.2,
    maxTokens = DEFAULT_MAX_COMPLETION_TOKENS,
  } = {}) {
    if (!enabled) {
      throw makeError('LLM_DISABLED', 'LLM is not configured');
    }

    const normalizedPriority = normalizePriority(priority);

    if (normalizedPriority === 'commentary') {
      const startedAt = Date.now();
      const deadlineAt = startedAt + timeoutMs;

      if (highPriorityInFlight > 0) {
        // Lowest priority: never compete with moderation/Ask/summary, but wait
        // briefly for them to finish instead of instantly falling back.
        const waitBudget = Math.max(
          0,
          deadlineAt - Date.now() - MIN_LOW_PRIORITY_CALL_BUDGET_MS
        );
        if (waitBudget > 0) {
          console.log(
            `[llm] low priority waiting provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
              `reason=high_priority_in_flight waitBudgetMs=${waitBudget}`
          );
          const idle = await waitForHighPriority(waitBudget);
          if (!idle) {
            logFailure(
              `low priority deferred provider=${primaryConfig.provider} model=${primaryConfig.model} status=deferred ` +
                `reason=high_priority_in_flight waitBudgetMs=${waitBudget}`
            );
            throw makeError(
              'LLM_PRIORITY_DEFERRED',
              `LLM deferred for high-priority request after waiting ${waitBudget}ms`
            );
          }
        } else {
          logFailure(
            `low priority deferred provider=${primaryConfig.provider} model=${primaryConfig.model} status=deferred ` +
              `reason=high_priority_in_flight waitBudgetMs=0`
          );
          throw makeError(
            'LLM_PRIORITY_DEFERRED',
            'LLM deferred for high-priority request (no time budget to wait)'
          );
        }
      }

      const now = Date.now();
      const daily = checkDailyCommentaryCap(now);
      if (!daily.allowed) {
        logFailure(
          `commentary daily cap reached provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
            `status=daily_cap reason=daily_commentary_cap used=${daily.used} cap=${daily.cap} ` +
            `retryAfterMs=${daily.retryAfterMs} kind=commentary priority=commentary`
        );
        throw makeError(
          'LLM_DAILY_COMMENTARY_CAP',
          `LLM daily commentary cap reached (${daily.used}/${daily.cap})`,
          { retryAfterMs: daily.retryAfterMs, status: 429, dailyLimit: true }
        );
      }

      const selection = providerSelection(now);
      if (!selection.primaryAvail && !selection.fallbackAvail) {
        cooldownBlocked += 1;
        logFailure(
          `request skipped provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
            `status=cooldown reason=retry_delay kind=commentary priority=commentary ` +
            `retryAfterMs=${selection.retryAfterMs}`
        );
        throw makeError(
          'LLM_RATE_LIMITED',
          `LLM rate limit cooldown (${selection.retryAfterMs}ms remaining)`,
          { status: 429, retryAfterMs: selection.retryAfterMs, priority: 'commentary', kind: 'commentary' }
        );
      }

      const sinceLast = now - lastCommentaryAt;
      if (sinceLast < commentaryMinIntervalMs) {
        const waitMs = Math.ceil(commentaryMinIntervalMs - sinceLast);
        logFailure(
          `commentary throttled provider=${primaryConfig.provider} model=${primaryConfig.model} status=throttled ` +
            `reason=min_interval remainingMs=${waitMs}`
        );
        throw makeError(
          'LLM_COMMENTARY_THROTTLED',
          `LLM commentary throttled (${waitMs}ms remaining)`
        );
      }

      acquireRequestSlot('commentary', 'commentary');
      refreshDailyCounter(now).count += 1;
      lastCommentaryAt = Date.now();
      const remaining = Math.max(
        MIN_LOW_PRIORITY_CALL_BUDGET_MS,
        deadlineAt - lastCommentaryAt
      );
      return executeWithProviders({
        system,
        prompt,
        timeoutMs: remaining,
        temperature,
        maxTokens,
        priority: 'commentary',
        kind: 'commentary',
        selection,
        deadlineAt: lastCommentaryAt + remaining,
      });
    }

    highPriorityInFlight += 1;
    try {
      const selection = providerSelection(Date.now());
      if (!selection.primaryAvail && !selection.fallbackAvail) {
        cooldownBlocked += 1;
        logFailure(
          `request skipped provider=${primaryConfig.provider} model=${primaryConfig.model} ` +
            `status=cooldown reason=retry_delay kind=other priority=${normalizedPriority} ` +
            `retryAfterMs=${selection.retryAfterMs}`
        );
        throw makeError(
          'LLM_RATE_LIMITED',
          `LLM rate limit cooldown (${selection.retryAfterMs}ms remaining)`,
          {
            status: 429,
            retryAfterMs: selection.retryAfterMs,
            priority: normalizedPriority,
            kind: 'other',
          }
        );
      }
      acquireRequestSlot('other', normalizedPriority);
      return await executeWithProviders({
        system,
        prompt,
        timeoutMs,
        temperature,
        maxTokens,
        priority: normalizedPriority,
        kind: 'other',
        selection,
        deadlineAt: Date.now() + timeoutMs,
      });
    } finally {
      highPriorityInFlight -= 1;
      releaseHighPriorityWaiters();
    }
  }

  function getStats() {
    const primaryStats = primary.getStats();
    const fallbackStats = fallback ? fallback.getStats() : null;
    refreshDailyCounter();
    const budgetSnapshot = requestBudget.snapshot();
    return {
      requests: requestCount,
      rateLimited429:
        primaryStats.rateLimited429 + (fallbackStats ? fallbackStats.rateLimited429 : 0),
      dailyLimit429:
        primaryStats.dailyLimit429 + (fallbackStats ? fallbackStats.dailyLimit429 : 0),
      cooldownBlocked,
      budgetDenied,
      fallbackRequests,
      fallbackSuccesses,
      cooldownRemainingMs: primary.cooldownRemainingMs(),
      primaryCooldownRemainingMs: primary.cooldownRemainingMs(),
      fallbackCooldownRemainingMs: fallback ? fallback.cooldownRemainingMs() : 0,
      dailyCommentary: {
        dayKey: dailyCommentary.dayKey,
        used: dailyCommentary.count,
        cap: dailyCommentaryCap,
        remaining: Math.max(0, dailyCommentaryCap - dailyCommentary.count),
        capSource: dailyCommentaryCapSource,
        provider: primaryConfig.provider,
        providerDailyLimit,
        intervalMs: commentaryIntervalMs,
        estimatedMinutes: estimatedCommentaryMinutes,
      },
      budget: budgetSnapshot,
    };
  }

  return {
    enabled,
    provider: primaryConfig.provider,
    model: primaryConfig.model,
    endpoint:
      primaryConfig.endpoint || (primaryConfig.isGemini ? 'gemini:generateContent' : null),
    fallback: fallback
      ? {
          enabled: true,
          provider: fallbackConfig.provider,
          model: fallbackConfig.model,
          endpoint:
            fallbackConfig.endpoint ||
            (fallbackConfig.isGemini ? 'gemini:generateContent' : null),
        }
      : { enabled: false },
    priorities: LLM_PRIORITY_ORDER,
    generate,
    getStats,
    getCommentaryAvailability,
    getCooldownRemainingMs: () => primary.cooldownRemainingMs(),
  };
}

function createProviderRuntime(config, { logFailure }) {
  const { provider, model, apiKey, endpoint, isGemini, reasoningEffortOverride } = config;
  let cooldownUntil = 0;
  let rateLimited429 = 0;
  let dailyLimit429 = 0;
  let requestAttempts = 0;

  function cooldownRemainingMs(now = Date.now()) {
    return Math.max(0, cooldownUntil - now);
  }

  async function postJson(url, headers, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text = '';
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      text = await res.text();
    } catch (err) {
      if (
        controller.signal.aborted ||
        err?.name === 'AbortError' ||
        err?.name === 'TimeoutError'
      ) {
        logFailure(
          `request failed provider=${provider} model=${model} status=timeout reason=exceeded ${timeoutMs}ms`
        );
        throw makeError('LLM_TIMEOUT', `LLM request timed out after ${timeoutMs}ms`);
      }
      const reason = truncate(err?.message || err?.name || 'network error');
      logFailure(
        `request failed provider=${provider} model=${model} status=network reason=${reason}`
      );
      throw makeError('LLM_NETWORK', `LLM network error: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      let reason = text;
      let upstreamCode = '';
      let rawMessage = text;
      try {
        const parsed = JSON.parse(text);
        reason =
          parsed?.error?.message ||
          (typeof parsed?.error === 'string' ? parsed.error : '') ||
          parsed?.error?.code ||
          parsed?.message ||
          text;
        rawMessage = reason;
        upstreamCode = parsed?.error?.code || parsed?.error?.type || '';
      } catch {
        // Non-JSON error body: use raw text.
      }
      reason = truncate(reason || res.statusText || 'request failed');
      if (res.status === 429) {
        const isDailyLimit = DAILY_LIMIT_RE.test(String(text)) ||
          DAILY_LIMIT_RE.test(String(rawMessage)) ||
          DAILY_LIMIT_RE.test(String(reason));
        const retryAfterMs = parseRetryAfterMs({
          headerValue: res.headers?.get?.('retry-after') ?? null,
          bodyText: text,
          now: Date.now(),
          defaultMs: isDailyLimit ? msUntilNextUtcMidnight(Date.now()) : 5000,
        });
        cooldownUntil = Math.max(cooldownUntil, Date.now() + retryAfterMs);
        rateLimited429 += 1;
        if (isDailyLimit) dailyLimit429 += 1;
        logFailure(
          (isDailyLimit ? 'daily limit' : 'rate limited') +
            ` provider=${provider} model=${model} status=429 ` +
            `reason=${reason} retryAfterMs=${retryAfterMs}` +
            (isDailyLimit ? ' dailyLimit=true' : '') +
            (upstreamCode ? ` code=${truncate(upstreamCode, 60)}` : '')
        );
        throw makeError('LLM_HTTP_429', `LLM HTTP 429: ${reason}`, {
          status: 429,
          upstreamCode,
          retryAfterMs,
          dailyLimit: isDailyLimit,
        });
      }
      logFailure(
        `request failed provider=${provider} model=${model} status=${res.status} reason=${reason}` +
          (upstreamCode ? ` code=${truncate(upstreamCode, 60)}` : '')
      );
      throw makeError(`LLM_HTTP_${res.status}`, `LLM HTTP ${res.status}: ${reason}`, {
        status: res.status,
        upstreamCode,
      });
    }

    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      logFailure(
        `request failed provider=${provider} model=${model} status=${res.status} reason=invalid JSON response`
      );
      throw makeError('LLM_INVALID_RESPONSE', 'LLM returned invalid JSON');
    }
  }

  async function callProvider({
    system,
    prompt,
    timeoutMs = 4000,
    temperature = 0.2,
    maxTokens = DEFAULT_MAX_COMPLETION_TOKENS,
  }) {
    if (!config.enabled) {
      throw makeError('LLM_DISABLED', 'LLM is not configured');
    }
    requestAttempts += 1;

    if (isGemini) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const { status, data } = await postJson(
        url,
        { 'Content-Type': 'application/json' },
        {
          systemInstruction: system ? { parts: [{ text: system }] } : undefined,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature,
            maxOutputTokens: Math.max(maxTokens, 400),
          },
        },
        timeoutMs
      );
      const candidate = data?.candidates?.[0];
      const text =
        candidate?.content?.parts
          ?.map((part) => part?.text || '')
          .join('')
          .trim() || '';
      if (!text) {
        const finishReason =
          candidate?.finishReason || data?.promptFeedback?.blockReason || 'unknown';
        logFailure(
          `empty response provider=${provider} model=${model} status=${status} reason=empty_content finish_reason=${finishReason}`
        );
        throw makeError(
          'LLM_EMPTY_CONTENT',
          `LLM returned empty content (finish_reason=${finishReason})`,
          { finishReason }
        );
      }
      return text;
    }

    const body = {
      model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: prompt },
      ],
      // Reasoning tokens count against this cap; `max_tokens` is deprecated on Groq/OpenAI.
      max_completion_tokens: maxTokens,
    };
    if (temperature !== undefined && temperature !== null) {
      body.temperature = temperature;
    }
    const reasoningEffort =
      reasoningEffortOverride ||
      (REASONING_MODEL_RE.test(model) ? DEFAULT_REASONING_EFFORT : '');
    if (reasoningEffort) {
      body.reasoning_effort = reasoningEffort;
    }

    const { status, data } = await postJson(
      endpoint,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body,
      timeoutMs
    );

    const choice = data?.choices?.[0];
    let content = choice?.message?.content;
    if (Array.isArray(content)) {
      content = content
        .map((part) => (typeof part === 'string' ? part : part?.text || ''))
        .join('');
    }
    const text = typeof content === 'string' ? content.trim() : '';
    const finishReason = choice?.finish_reason || 'unknown';

    if (!text) {
      const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens;
      logFailure(
        `empty response provider=${provider} model=${model} status=${status} reason=empty_content finish_reason=${finishReason}` +
          ` reasoning_tokens=${reasoningTokens ?? 0} completion_tokens=${data?.usage?.completion_tokens ?? '?'}`
      );
      throw makeError(
        'LLM_EMPTY_CONTENT',
        `LLM returned empty content (finish_reason=${finishReason})`,
        { finishReason }
      );
    }

    if (finishReason === 'length') {
      logFailure(
        `truncated response provider=${provider} model=${model} status=${status} reason=finish_reason=length content_chars=${text.length}`
      );
      throw makeError('LLM_TRUNCATED', 'LLM response was truncated (finish_reason=length)', {
        finishReason,
      });
    }

    return text;
  }

  function getStats() {
    return {
      requests: requestAttempts,
      rateLimited429,
      dailyLimit429,
      cooldownRemainingMs: cooldownRemainingMs(),
    };
  }

  return {
    callProvider,
    cooldownRemainingMs,
    getStats,
  };
}
