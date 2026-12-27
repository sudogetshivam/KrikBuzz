import { describe, expect, it } from 'vitest';
import {
  commentaryMinutesForCap,
  createRequestBudget,
  msUntilNextUtcMidnight,
  parseRetryAfterMs,
  resolveDailyCommentaryCap,
  resolveProviderDailyRequestLimit,
} from '../src/ai/requestBudget.js';

describe('Commentary daily cap sizing', () => {
  it('uses provider daily request presets and lets env override them', () => {
    expect(resolveProviderDailyRequestLimit({ provider: 'groq' })).toBe(100);
    expect(resolveProviderDailyRequestLimit({ provider: 'gemini' })).toBe(200);
    expect(resolveProviderDailyRequestLimit({ provider: 'openai' })).toBe(1000);
    expect(resolveProviderDailyRequestLimit({ provider: 'unknown' })).toBe(100);
    expect(
      resolveProviderDailyRequestLimit({ provider: 'groq', explicitLimit: 50 })
    ).toBe(50);
  });

  it('derives 30% of the limit by default and honours explicit caps', () => {
    expect(resolveDailyCommentaryCap({ provider: 'groq' })).toBe(30);
    expect(resolveDailyCommentaryCap({ provider: 'gemini' })).toBe(60);
    expect(resolveDailyCommentaryCap({ provider: 'unknown' })).toBe(30);
    expect(resolveDailyCommentaryCap({ provider: 'groq', envCap: '17' })).toBe(17);
    expect(resolveDailyCommentaryCap({ provider: 'groq', envCap: 0 })).toBe(0);
    expect(resolveDailyCommentaryCap({ provider: 'groq', envCap: '' })).toBe(30);
  });

  it('translates cap calls into minutes of continuous AI commentary', () => {
    expect(commentaryMinutesForCap(30, 12_000)).toBe(6);
    expect(commentaryMinutesForCap(60, 12_000)).toBe(12);
    expect(commentaryMinutesForCap(17, 5000)).toBe(1.42);
    expect(commentaryMinutesForCap(0, 12_000)).toBe(0);
  });
});

describe('Shared LLM request budget', () => {
  it('caps commentary at 5/min and total at 10/min in a sliding 60s window', () => {
    let now = 1_000_000;
    const budget = createRequestBudget({ now: () => now });

    // 5 commentary calls are allowed, the 6th commentary call is denied.
    for (let i = 0; i < 5; i += 1) {
      expect(budget.tryAcquire('commentary').allowed).toBe(true);
      now += 100;
    }
    const deniedCommentary = budget.tryAcquire('commentary');
    expect(deniedCommentary.allowed).toBe(false);
    expect(deniedCommentary.reason).toBe('commentary_budget');
    expect(deniedCommentary.counts.commentary).toBe(5);
    expect(deniedCommentary.counts.total).toBe(5);

    // The other 5 requests remain reserved for moderation/Ask/summary.
    for (let i = 0; i < 5; i += 1) {
      expect(budget.tryAcquire('other').allowed).toBe(true);
      now += 100;
    }
    const deniedTotal = budget.tryAcquire('other');
    expect(deniedTotal.allowed).toBe(false);
    expect(deniedTotal.reason).toBe('total_budget');
    expect(deniedTotal.counts.total).toBe(10);
    expect(deniedTotal.retryAfterMs).toBeGreaterThan(0);
    expect(deniedTotal.retryAfterMs).toBeLessThanOrEqual(60_000);

    // Once the old calls leave the 60s window, the budget resets.
    now = 1_000_000 + 61_000;
    expect(budget.tryAcquire('commentary').allowed).toBe(true);
    expect(budget.snapshot().commentary).toBe(1);
  });

  it('never lets commentary consume the requests reserved for other features', () => {
    const budget = createRequestBudget({ now: () => 5000 });
    for (let i = 0; i < 5; i += 1) budget.tryAcquire('commentary');
    // Other calls still have 5 slots even when commentary is maxed out.
    for (let i = 0; i < 5; i += 1) {
      expect(budget.tryAcquire('other').allowed).toBe(true);
    }
    expect(budget.tryAcquire('other').allowed).toBe(false);
    expect(budget.tryAcquire('commentary').allowed).toBe(false);
  });

  it('supports custom limits and returns retryAfterMs for the oldest entry', () => {
    let now = 0;
    const budget = createRequestBudget({
      totalLimit: 3,
      commentaryLimit: 1,
      windowMs: 10_000,
      now: () => now,
    });
    expect(budget.tryAcquire('commentary', 1000).allowed).toBe(true);
    now = 4000;
    const denied = budget.tryAcquire('commentary', 4000);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(7000);
  });
});

describe('parseRetryAfterMs', () => {
  it('uses Retry-After seconds header first', () => {
    expect(parseRetryAfterMs({ headerValue: '7' })).toBe(7000);
    expect(parseRetryAfterMs({ headerValue: '0.5' })).toBe(500);
  });

  it('parses Retry-After HTTP dates', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const headerValue = 'Thu, 01 Jan 2026 00:00:05 GMT';
    expect(parseRetryAfterMs({ headerValue, now })).toBe(5000);
  });

  it('parses Groq retry delay from the error body message', () => {
    const bodyText = JSON.stringify({
      error: {
        message: 'Rate limit reached for model. Please try again in 6.3s.',
        type: 'rate_limit_exceeded',
      },
    });
    expect(parseRetryAfterMs({ bodyText })).toBe(6300);
    expect(
      parseRetryAfterMs({
        bodyText: JSON.stringify({ error: { message: 'Please try again in 1m2.4s.' } }),
      })
    ).toBe(62_400);
    expect(
      parseRetryAfterMs({
        bodyText: JSON.stringify({ error: { message: 'Please try again in 420ms.' } }),
      })
    ).toBe(420);
  });

  it('parses a structured retry_after field and falls back to a default', () => {
    expect(
      parseRetryAfterMs({
        bodyText: JSON.stringify({ error: { retry_after: 3.2, message: 'slow down' } }),
      })
    ).toBe(3200);
    expect(parseRetryAfterMs({ bodyText: 'not json', defaultMs: 1234 })).toBe(1234);
  });

  it('parses Gemini retry delays ("Please retry in Xs" and RetryInfo retryDelay)', () => {
    expect(
      parseRetryAfterMs({
        bodyText: JSON.stringify({
          error: { code: 429, message: 'Quota exceeded. Please retry in 34.5s.' },
        }),
      })
    ).toBe(34_500);
    expect(
      parseRetryAfterMs({
        bodyText: JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' }],
          },
        }),
      })
    ).toBe(30_000);
  });

  it('computes milliseconds until the next UTC midnight for daily quota resets', () => {
    expect(msUntilNextUtcMidnight(Date.parse('2026-01-01T23:30:00.000Z'))).toBe(
      30 * 60 * 1000
    );
    expect(msUntilNextUtcMidnight(Date.parse('2026-01-01T00:00:00.000Z'))).toBe(
      24 * 60 * 60 * 1000
    );
  });
});
