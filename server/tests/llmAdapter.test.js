import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLlmAdapter,
  LLM_PRIORITY_ORDER,
  normalizePriority,
} from '../src/ai/llmAdapter.js';
import { createRequestBudget } from '../src/ai/requestBudget.js';
import { loadEnv } from '../src/config/env.js';

const BASE_ENV = {
  LLM_PROVIDER: 'groq',
  LLM_API_KEY: 'gsk_unit_secret_key_1234567890',
  LLM_MODEL: 'openai/gpt-oss-20b',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function okCompletion(content, finishReason = 'stop', extra = {}) {
  return jsonResponse({
    choices: [{ finish_reason: finishReason, message: { content, ...extra } }],
    usage: { completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 20 } },
  });
}

describe('LLM adapter', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('calls Groq chat completions with max_completion_tokens and reasoning_effort=low (no max_tokens)', async () => {
    const fetchMock = vi.fn(async () => okCompletion('Rohan Mehta smashes a four.'));
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createLlmAdapter(BASE_ENV);
    expect(adapter.enabled).toBe(true);
    expect(adapter.endpoint).toBe('https://api.groq.com/openai/v1/chat/completions');

    const out = await adapter.generate({ system: 'sys', prompt: 'ball', priority: 'high' });
    expect(out).toBe('Rohan Mehta smashes a four.');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(init.headers.Authorization).toBe(`Bearer ${BASE_ENV.LLM_API_KEY}`);
    const body = JSON.parse(init.body);
    expect(body.model).toBe('openai/gpt-oss-20b');
    expect(body.max_completion_tokens).toBe(300);
    expect(body.max_tokens).toBeUndefined();
    expect(body.reasoning_effort).toBe('low');
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
  });

  it('does not send reasoning_effort to non-reasoning models', async () => {
    const fetchMock = vi.fn(async () => okCompletion('Dot ball.'));
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createLlmAdapter({ ...BASE_ENV, LLM_MODEL: 'llama-3.3-70b-versatile' });
    await adapter.generate({ prompt: 'hi', priority: 'high' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.max_completion_tokens).toBe(300);
  });

  it('normalizes custom base URLs to /chat/completions and honours LLM_REASONING_EFFORT', async () => {
    const fetchMock = vi.fn(async () => okCompletion('ok'));
    vi.stubGlobal('fetch', fetchMock);

    const base = createLlmAdapter({
      ...BASE_ENV,
      LLM_PROVIDER: 'custom',
      LLM_BASE_URL: 'https://openrouter.ai/api/v1',
    });
    await base.generate({ prompt: 'hi', priority: 'high' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/chat/completions');

    const full = createLlmAdapter({
      ...BASE_ENV,
      LLM_PROVIDER: 'custom',
      LLM_BASE_URL: 'https://example.com/v1/chat/completions',
      LLM_REASONING_EFFORT: 'medium',
    });
    await full.generate({ prompt: 'hi', priority: 'high' });
    expect(fetchMock.mock.calls[1][0]).toBe('https://example.com/v1/chat/completions');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).reasoning_effort).toBe('medium');
  });

  it('logs empty content with finish_reason=length and throws LLM_EMPTY_CONTENT', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okCompletion('', 'length')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(adapter.generate({ prompt: 'hi', priority: 'high' })).rejects.toMatchObject({
      code: 'LLM_EMPTY_CONTENT',
    });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=200');
    expect(logged).toContain('reason=empty_content');
    expect(logged).toContain('finish_reason=length');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
  });

  it('rejects truncated content (finish_reason=length) and logs it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okCompletion('Rohan Me', 'length')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(adapter.generate({ prompt: 'hi', priority: 'high' })).rejects.toMatchObject({
      code: 'LLM_TRUNCATED',
    });
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('reason=finish_reason=length');
  });

  it('logs HTTP failures with status and reason but never the API key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } },
          401
        )
      )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(adapter.generate({ prompt: 'hi', priority: 'high' })).rejects.toMatchObject({
      code: 'LLM_HTTP_401',
      status: 401,
    });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=401');
    expect(logged).toContain('reason=Invalid API Key');
    expect(logged).toContain('code=invalid_api_key');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
  });

  it('logs timeout with status=timeout and throws LLM_TIMEOUT', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('This operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(
      adapter.generate({ prompt: 'hi', priority: 'high', timeoutMs: 25 })
    ).rejects.toMatchObject({ code: 'LLM_TIMEOUT' });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=timeout');
    expect(logged).toContain('reason=exceeded 25ms');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
  });

  it('is disabled without provider/key/model or for unknown providers without LLM_BASE_URL', () => {
    expect(createLlmAdapter({}).enabled).toBe(false);
    expect(createLlmAdapter({ ...BASE_ENV, LLM_API_KEY: '' }).enabled).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(createLlmAdapter({ ...BASE_ENV, LLM_PROVIDER: 'mystery' }).enabled).toBe(false);
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('Unsupported LLM_PROVIDER');
  });

  it('waits for an in-flight high-priority call instead of immediately falling back on low priority', async () => {
    let finishHigh;
    const fetchMock = vi.fn(() => {
      if (fetchMock.mock.calls.length === 1) {
        return new Promise((resolve) => {
          finishHigh = () => resolve(okCompletion('{"allow":true}'));
        });
      }
      return Promise.resolve(okCompletion('Rohan Mehta smashes a four.'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    // Start high priority first so highPriorityInFlight > 0 before low starts.
    const high = adapter.generate({ prompt: 'moderate this', priority: 'high', timeoutMs: 2000 });
    const low = adapter.generate({ prompt: 'ball data', priority: 'low', timeoutMs: 1500 });

    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    finishHigh();
    await expect(high).resolves.toBe('{"allow":true}');
    await expect(low).resolves.toBe('Rohan Mehta smashes a four.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.groq.com/openai/v1/chat/completions');
    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('low priority waiting');
    expect(logged).toContain('reason=high_priority_in_flight');
  });

  it('defers low priority and logs status=deferred when the wait budget is exhausted', async () => {
    let finishHigh;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          finishHigh = () => resolve(okCompletion('{"allow":true}'));
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    const high = adapter.generate({ prompt: 'moderate this', priority: 'high', timeoutMs: 2000 });
    const low = adapter.generate({ prompt: 'ball data', priority: 'low', timeoutMs: 300 });

    await expect(low).rejects.toMatchObject({ code: 'LLM_PRIORITY_DEFERRED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=deferred');
    expect(logged).toContain('reason=high_priority_in_flight');

    finishHigh();
    await expect(high).resolves.toBe('{"allow":true}');
  });

  it('throttles a second low-priority call within 2s and logs status=throttled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okCompletion('Line one.')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(adapter.generate({ prompt: 'ball 1', priority: 'low' })).resolves.toBe('Line one.');
    await expect(adapter.generate({ prompt: 'ball 2', priority: 'low' })).rejects.toMatchObject({
      code: 'LLM_COMMENTARY_THROTTLED',
    });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=throttled');
    expect(logged).toContain('reason=min_interval');
  });

  it('enforces one shared budget: commentary max 2, total max 3 across low and high priority', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const fetchMock = vi.fn(async () => okCompletion('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const budget = createRequestBudget({
      totalLimit: 3,
      commentaryLimit: 2,
      windowMs: 60_000,
    });
    const adapter = createLlmAdapter(BASE_ENV, { budget });

    // Two commentary calls allowed (spaced past the adapter's 2s throttle).
    await expect(adapter.generate({ prompt: 'b1', priority: 'low' })).resolves.toBe('ok');
    vi.setSystemTime(new Date('2026-01-01T00:00:03.000Z'));
    await expect(adapter.generate({ prompt: 'b2', priority: 'low' })).resolves.toBe('ok');

    // Third commentary call is denied by the commentary cap.
    vi.setSystemTime(new Date('2026-01-01T00:00:06.000Z'));
    await expect(adapter.generate({ prompt: 'b3', priority: 'low' })).rejects.toMatchObject({
      code: 'LLM_BUDGET_EXHAUSTED',
      budgetReason: 'commentary_budget',
    });

    // One high-priority call fits in the remaining total slot; the next does not.
    await expect(adapter.generate({ prompt: 'm1', priority: 'high' })).resolves.toBe('ok');
    await expect(adapter.generate({ prompt: 'm2', priority: 'high' })).rejects.toMatchObject({
      code: 'LLM_BUDGET_EXHAUSTED',
      budgetReason: 'total_budget',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=budget');
    expect(logged).toContain('reason=commentary_budget');
    expect(logged).toContain('reason=total_budget');
    const stats = adapter.getStats();
    expect(stats.requests).toBe(3);
    expect(stats.budgetDenied).toBe(2);
    expect(stats.budget.commentary).toBe(2);
    expect(stats.budget.other).toBe(1);
  });

  it('respects the 429 retry delay with a shared cooldown before calling again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Rate limit reached. Please try again in 7s.' },
          }),
          {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '7' },
          }
        )
      )
      .mockResolvedValueOnce(okCompletion('ok after cooldown'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(
      adapter.generate({ prompt: 'm1', priority: 'high' })
    ).rejects.toMatchObject({ code: 'LLM_HTTP_429', status: 429, retryAfterMs: 7000 });
    expect(adapter.getStats().rateLimited429).toBe(1);
    expect(adapter.getCooldownRemainingMs()).toBe(7000);

    // While cooling down, another call is skipped locally and never hits fetch.
    await expect(
      adapter.generate({ prompt: 'm2', priority: 'high' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED', retryAfterMs: 7000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter.getStats().cooldownBlocked).toBe(1);

    // Still blocked just before the retry delay elapses.
    vi.setSystemTime(start + 6999);
    await expect(
      adapter.generate({ prompt: 'm3', priority: 'high' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Once the retry delay has passed the request goes through.
    vi.setSystemTime(start + 7001);
    await expect(adapter.generate({ prompt: 'm4', priority: 'high' })).resolves.toBe(
      'ok after cooldown'
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('status=429');
    expect(logged).toContain('retryAfterMs=7000');
    expect(logged).toContain('status=cooldown');
    expect(logged).toContain('reason=retry_delay');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
  });

  it('caps commentary per UTC day with LLM_DAILY_COMMENTARY_CAP without blocking other features', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.parse('2026-01-01T10:00:00.000Z');
    vi.setSystemTime(now);
    const fetchMock = vi.fn(async () => okCompletion('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter({ ...BASE_ENV, LLM_DAILY_COMMENTARY_CAP: '2' });
    await expect(
      adapter.generate({ prompt: 'b1', priority: 'commentary' })
    ).resolves.toBe('ok');
    now += 2500;
    vi.setSystemTime(now);
    await expect(
      adapter.generate({ prompt: 'b2', priority: 'commentary' })
    ).resolves.toBe('ok');

    now += 2500;
    vi.setSystemTime(now);
    const availability = adapter.getCommentaryAvailability();
    expect(availability).toMatchObject({
      available: false,
      reason: 'daily_commentary_cap',
      used: 2,
      cap: 2,
    });
    expect(availability.retryAfterMs).toBeGreaterThan(0);
    await expect(
      adapter.generate({ prompt: 'b3', priority: 'commentary' })
    ).rejects.toMatchObject({
      code: 'LLM_DAILY_COMMENTARY_CAP',
      status: 429,
      dailyLimit: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Moderation/Ask/summary are not blocked by the commentary cap.
    await expect(
      adapter.generate({ prompt: 'moderate', priority: 'moderation' })
    ).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(adapter.getStats().dailyCommentary).toMatchObject({
      used: 2,
      cap: 2,
      remaining: 0,
    });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('commentary daily cap reached');
    expect(logged).toContain('status=daily_cap reason=daily_commentary_cap used=2 cap=2');

    // The counter resets on the next UTC day.
    vi.setSystemTime(Date.parse('2026-01-02T00:00:01.000Z'));
    await expect(
      adapter.generate({ prompt: 'next day', priority: 'commentary' })
    ).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(adapter.getStats().dailyCommentary.used).toBe(1);
  });

  it('sizes the default daily commentary cap from the provider limit and reports estimated minutes', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const groq = createLlmAdapter(BASE_ENV);
    expect(groq.getStats().dailyCommentary).toMatchObject({
      cap: 30,
      capSource: 'provider_default',
      provider: 'groq',
      providerDailyLimit: 100,
      intervalMs: 12_000,
      estimatedMinutes: 6,
    });
    const logged = log.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('providerDailyLimit=100 cap=30 capSource=provider_default');
    expect(logged).toContain('estimatedMinutes=6');

    const gemini = createLlmAdapter({
      LLM_PROVIDER: 'gemini',
      LLM_API_KEY: 'gemini_unit_key',
      LLM_MODEL: 'gemini-2.0-flash',
    });
    expect(gemini.getStats().dailyCommentary).toMatchObject({
      cap: 60,
      capSource: 'provider_default',
      provider: 'gemini',
      providerDailyLimit: 200,
      estimatedMinutes: 12,
    });

    const customLimited = createLlmAdapter({
      ...BASE_ENV,
      LLM_PROVIDER: 'custom',
      LLM_BASE_URL: 'https://example.com/v1',
      LLM_DAILY_REQUEST_LIMIT: '50',
    });
    expect(customLimited.getStats().dailyCommentary).toMatchObject({
      cap: 15,
      capSource: 'provider_default',
      providerDailyLimit: 50,
      estimatedMinutes: 3,
    });

    const overridden = createLlmAdapter({
      ...BASE_ENV,
      LLM_DAILY_COMMENTARY_CAP: '7',
      LLM_COMMENTARY_INTERVAL_MS: '12000',
    });
    expect(overridden.getStats().dailyCommentary).toMatchObject({
      cap: 7,
      capSource: 'env',
      estimatedMinutes: 1.4,
    });
  });

  it('on a daily-limit 429 stops all priorities until retry-after, then resumes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-01-01T10:00:00.000Z');
    vi.setSystemTime(start);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              message:
                'Rate limit reached for model on requests per day (RPD): Limit 100, Used 100, Requested 1. Please try again in 1m2.5s.',
              type: 'rate_limit_exceeded',
            },
          },
          429
        )
      )
      .mockResolvedValue(okCompletion('back online'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(
      adapter.generate({ prompt: 'mod', priority: 'moderation' })
    ).rejects.toMatchObject({
      code: 'LLM_HTTP_429',
      status: 429,
      retryAfterMs: 62_500,
      dailyLimit: true,
    });
    expect(adapter.getStats()).toMatchObject({ rateLimited429: 1, dailyLimit429: 1 });

    // Every priority (including commentary) fails fast without calling fetch.
    await expect(
      adapter.generate({ prompt: 'ask', priority: 'ask' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED', retryAfterMs: 62_500 });
    await expect(
      adapter.generate({ prompt: 'sum', priority: 'summary' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED' });
    await expect(
      adapter.generate({ prompt: 'ball', priority: 'commentary' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter.getStats().cooldownBlocked).toBe(3);

    // Still stopped just before retry-after; resumes once it passes.
    vi.setSystemTime(start + 62_499);
    await expect(
      adapter.generate({ prompt: 'still', priority: 'moderation' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED' });
    vi.setSystemTime(start + 62_501);
    await expect(
      adapter.generate({ prompt: 'resume', priority: 'moderation' })
    ).resolves.toBe('back online');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('daily limit provider=groq model=openai/gpt-oss-20b status=429');
    expect(logged).toContain('dailyLimit=true');
    expect(logged).toContain('retryAfterMs=62500');
    expect(logged).toContain('status=cooldown reason=retry_delay');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
  });

  it('defaults a daily-limit 429 cooldown to the next UTC midnight when no retry delay is present', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-01-01T23:30:00.000Z');
    vi.setSystemTime(start);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { message: 'You exceeded requests per day (RPD): Limit 100' } },
          429
        )
      )
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    await expect(
      adapter.generate({ prompt: 'x', priority: 'moderation' })
    ).rejects.toMatchObject({
      code: 'LLM_HTTP_429',
      dailyLimit: true,
      retryAfterMs: 30 * 60 * 1000,
    });
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('dailyLimit=true');
  });

  it('uses the configured Gemini fallback on primary 429 and returns to primary after cooldown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-01-01T10:00:00.000Z');
    vi.setSystemTime(start);
    const fallbackKey = 'gemini_unit_secret_key_123456';
    let groqCalls = 0;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('api.groq.com')) {
        groqCalls += 1;
        if (groqCalls === 1) {
          return new Response(
            JSON.stringify({
              error: { message: 'Rate limit reached. Please try again in 5s.' },
            }),
            {
              status: 429,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
            }
          );
        }
        return okCompletion('primary back');
      }
      return jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Gemini fallback line.' }] } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter({
      ...BASE_ENV,
      LLM_FALLBACK_PROVIDER: 'gemini',
      LLM_FALLBACK_API_KEY: fallbackKey,
      LLM_FALLBACK_MODEL: 'gemini-2.0-flash',
    });
    expect(adapter.fallback).toMatchObject({
      enabled: true,
      provider: 'gemini',
      model: 'gemini-2.0-flash',
    });

    await expect(
      adapter.generate({
        system: 'sys',
        prompt: 'moderate me',
        priority: 'moderation',
        maxTokens: 120,
      })
    ).resolves.toBe('Gemini fallback line.');
    expect(groqCalls).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[1];
    expect(fallbackUrl).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${fallbackKey}`
    );
    const fallbackBody = JSON.parse(fallbackInit.body);
    expect(fallbackBody.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
    expect(fallbackBody.contents[0].parts[0].text).toBe('moderate me');
    expect(fallbackBody.generationConfig.maxOutputTokens).toBeGreaterThanOrEqual(400);
    expect(adapter.getStats()).toMatchObject({
      rateLimited429: 1,
      fallbackRequests: 1,
      fallbackSuccesses: 1,
    });
    expect(adapter.getStats().primaryCooldownRemainingMs).toBe(5000);

    // While the primary is cooling down, the fallback is used directly.
    await expect(
      adapter.generate({ prompt: 'ask me', priority: 'ask' })
    ).resolves.toBe('Gemini fallback line.');
    expect(groqCalls).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(adapter.getStats().fallbackRequests).toBe(2);

    // Once the primary cooldown expires, the primary is tried first again.
    vi.setSystemTime(start + 5001);
    await expect(
      adapter.generate({ prompt: 'summary', priority: 'summary' })
    ).resolves.toBe('primary back');
    expect(groqCalls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const warned = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(warned).toContain('rate limited provider=groq');
    expect(warned).toContain('retryAfterMs=5000');
    expect(warned).toContain('fallback attempt provider=gemini');
    expect(warned).toContain('primary cooling provider=groq');
    expect(warned).not.toContain(BASE_ENV.LLM_API_KEY);
    expect(warned).not.toContain(fallbackKey);
    const logged = log.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('fallback succeeded provider=gemini');
    expect(logged).not.toContain(BASE_ENV.LLM_API_KEY);
    expect(logged).not.toContain(fallbackKey);
  });

  it('does not call the fallback for non-429 primary errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { message: 'bad request' } }, 400)
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter({
      ...BASE_ENV,
      LLM_FALLBACK_PROVIDER: 'gemini',
      LLM_FALLBACK_API_KEY: 'fallback-key',
      LLM_FALLBACK_MODEL: 'gemini-2.0-flash',
    });
    await expect(
      adapter.generate({ prompt: 'x', priority: 'moderation' })
    ).rejects.toMatchObject({ code: 'LLM_HTTP_400' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(adapter.getStats().fallbackRequests).toBe(0);
  });

  it('sets a combined cooldown when both primary and fallback return 429', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-01-02T10:00:00.000Z');
    vi.setSystemTime(start);
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('api.groq.com')) {
        return jsonResponse(
          { error: { message: 'Rate limit reached. Please try again in 20s.' } },
          429
        );
      }
      return jsonResponse(
        {
          error: {
            code: 429,
            message: 'Quota exceeded. Please retry in 7.5s.',
            status: 'RESOURCE_EXHAUSTED',
          },
        },
        429
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter({
      ...BASE_ENV,
      LLM_FALLBACK_PROVIDER: 'gemini',
      LLM_FALLBACK_API_KEY: 'gemini-key',
      LLM_FALLBACK_MODEL: 'gemini-2.0-flash',
    });
    await expect(
      adapter.generate({ prompt: 'x', priority: 'moderation' })
    ).rejects.toMatchObject({
      code: 'LLM_HTTP_429',
      status: 429,
      retryAfterMs: 7500,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Stays blocked until the earlier of the two retry delays (fallback's 7.5s).
    await expect(
      adapter.generate({ prompt: 'y', priority: 'moderation' })
    ).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED', retryAfterMs: 7500 });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('all providers rate limited');
    expect(logged).toContain('status=429 retryAfterMs=7500');
  });

  it('exposes priority order moderation > ask > summary > commentary (with legacy aliases)', () => {
    expect(LLM_PRIORITY_ORDER).toEqual(['moderation', 'ask', 'summary', 'commentary']);
    expect(normalizePriority('moderation')).toBe('moderation');
    expect(normalizePriority('ask')).toBe('ask');
    expect(normalizePriority('summary')).toBe('summary');
    expect(normalizePriority('commentary')).toBe('commentary');
    expect(normalizePriority('high')).toBe('moderation');
    expect(normalizePriority('normal')).toBe('summary');
    expect(normalizePriority('low')).toBe('commentary');
  });

  it('makes canonical commentary wait for an in-flight summary call', async () => {
    let calls = 0;
    let finishSummary;
    const fetchMock = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          finishSummary = () => resolve(okCompletion('Summary done.'));
        });
      }
      return Promise.resolve(okCompletion('Ball line.'));
    });
    vi.stubGlobal('fetch', fetchMock);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const adapter = createLlmAdapter(BASE_ENV);
    const summary = adapter.generate({ prompt: 's', priority: 'summary', timeoutMs: 2000 });
    const commentary = adapter.generate({
      prompt: 'c',
      priority: 'commentary',
      timeoutMs: 1500,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finishSummary();
    await expect(summary).resolves.toBe('Summary done.');
    await expect(commentary).resolves.toBe('Ball line.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'low priority waiting'
    );
  });

  it('parses LLM_COMMENTARY_INTERVAL_MS, LLM_DAILY_COMMENTARY_CAP, and fallback env vars', () => {
    const base = {
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
      JWT_SECRET: 'adapter-test-secret-at-least-16-chars',
      LLM_PROVIDER: 'groq',
      LLM_API_KEY: 'test-key',
      LLM_MODEL: 'openai/gpt-oss-20b',
    };
    const defaults = loadEnv(base);
    expect(defaults.LLM_COMMENTARY_INTERVAL_MS).toBe(12_000);
    expect(defaults.LLM_DAILY_COMMENTARY_CAP).toBe(30);
    expect(defaults.LLM_DAILY_REQUEST_LIMIT).toBe(100);
    expect(defaults.LLM_DAILY_COMMENTARY_CAP_SOURCE).toBe('provider_default');
    expect(defaults.llmFallbackEnabled).toBe(false);

    // Blank env values fall back to the provider-derived default (not 0).
    const blank = loadEnv({ ...base, LLM_DAILY_COMMENTARY_CAP: '', LLM_DAILY_REQUEST_LIMIT: '' });
    expect(blank.LLM_DAILY_COMMENTARY_CAP).toBe(30);
    expect(blank.LLM_DAILY_COMMENTARY_CAP_SOURCE).toBe('provider_default');

    // The default cap follows the provider's real daily request limit.
    const gemini = loadEnv({
      ...base,
      LLM_PROVIDER: 'gemini',
      LLM_MODEL: 'gemini-2.0-flash',
      LLM_DAILY_COMMENTARY_CAP: '',
    });
    expect(gemini.LLM_DAILY_REQUEST_LIMIT).toBe(200);
    expect(gemini.LLM_DAILY_COMMENTARY_CAP).toBe(60);
    const custom = loadEnv({
      ...base,
      LLM_PROVIDER: 'custom',
      LLM_BASE_URL: 'https://example.com/v1',
      LLM_DAILY_REQUEST_LIMIT: '50',
      LLM_DAILY_COMMENTARY_CAP: '',
    });
    expect(custom.LLM_DAILY_REQUEST_LIMIT).toBe(50);
    expect(custom.LLM_DAILY_COMMENTARY_CAP).toBe(15);

    const env = loadEnv({
      ...base,
      LLM_COMMENTARY_INTERVAL_MS: '8000',
      LLM_DAILY_COMMENTARY_CAP: '12',
      LLM_FALLBACK_PROVIDER: 'gemini',
      LLM_FALLBACK_API_KEY: 'fallback-test-key',
      LLM_FALLBACK_MODEL: 'gemini-2.0-flash',
    });
    expect(env.LLM_COMMENTARY_INTERVAL_MS).toBe(8000);
    expect(env.LLM_DAILY_COMMENTARY_CAP).toBe(12);
    expect(env.LLM_DAILY_COMMENTARY_CAP_SOURCE).toBe('env');
    expect(env.llmFallbackEnabled).toBe(true);
    expect(env.LLM_FALLBACK_PROVIDER).toBe('gemini');
  });

  it('parses LLM_REASONING_EFFORT in env validation (case-insensitive)', () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/krikbuzz-test',
      JWT_SECRET: 'adapter-test-secret-at-least-16-chars',
      LLM_PROVIDER: 'groq',
      LLM_API_KEY: 'test-key',
      LLM_MODEL: 'openai/gpt-oss-20b',
      LLM_REASONING_EFFORT: 'LOW',
    });
    expect(env.LLM_REASONING_EFFORT).toBe('low');
    expect(env.llmEnabled).toBe(true);
  });
});
