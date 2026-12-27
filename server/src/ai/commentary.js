import {
  allowedNumbersFromBall,
  extractNumbers,
  hasOnlyAllowedNumbers,
} from './guardrails.js';

export const COMMENTARY_BATCH_INTERVAL_MS = 12_000;
export const COMMENTARY_BATCH_TIMEOUT_MS = 10_000;
export const COMMENTARY_BATCH_MAX_TOKENS = 2048;
const MAX_COMMENTARY_CHARS = 220;

function truncateDetail(text, max = 180) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

function classifyFailure(err) {
  const code = String(err?.code || '');
  if (code === 'LLM_TIMEOUT') return 'reason=timeout';
  if (code.startsWith('LLM_HTTP_')) {
    const status = err?.status ?? code.slice('LLM_HTTP_'.length);
    const extra =
      status === 429
        ? ` retryAfterMs=${err?.retryAfterMs ?? '?'}${
            err?.dailyLimit ? ' dailyLimit=true' : ''
          }`
        : '';
    return `reason=http status=${status}${extra}`;
  }
  if (code === 'LLM_RATE_LIMITED') {
    return `reason=rate_limited retryAfterMs=${err?.retryAfterMs ?? '?'}`;
  }
  if (code === 'LLM_DAILY_COMMENTARY_CAP') {
    return `reason=daily_commentary_cap retryAfterMs=${err?.retryAfterMs ?? '?'}`;
  }
  if (code === 'LLM_BUDGET_EXHAUSTED') {
    return `reason=request_budget retryAfterMs=${err?.retryAfterMs ?? '?'}`;
  }
  if (code === 'LLM_EMPTY_CONTENT') {
    return `reason=empty_content finish_reason=${err?.finishReason || 'unknown'}`;
  }
  if (code === 'LLM_TRUNCATED') return `reason=truncated finish_reason=length`;
  if (code === 'LLM_NETWORK') return 'reason=network';
  if (code === 'LLM_INVALID_RESPONSE') return 'reason=invalid_json';
  if (code === 'LLM_PRIORITY_DEFERRED') return 'reason=deferred_high_priority';
  if (code === 'LLM_COMMENTARY_THROTTLED') return 'reason=throttled';
  if (code === 'LLM_DISABLED') return 'reason=llm_disabled';
  return `reason=error${code ? ` code=${code}` : ''}`;
}

export function buildTemplateCommentary(ball) {
  const bowler = ball.bowler || 'The bowler';
  const batter = ball.batter || 'the batter';

  if (ball.wicket) {
    const out = ball.wicket.playerOut || batter;
    const kind = ball.wicket.kind || 'out';
    if (kind === 'runout') {
      return `WICKET! ${out} is run out after a sharp piece of fielding!`;
    }
    return `WICKET! ${bowler} gets ${out} (${kind}).`;
  }

  if (ball.extraType === 'wide') {
    return `${bowler} drifts down the leg side, wide called (${ball.extras}).`;
  }
  if (ball.extraType === 'noball') {
    if (ball.runsBat >= 4) {
      return `No-ball (${ball.extras}) and ${batter} still smashes it for ${ball.runsBat}!`;
    }
    return `No-ball called against ${bowler}, ${ball.runsBat + ball.extras} added.`;
  }
  if (ball.extraType === 'bye' || ball.extraType === 'legbye') {
    return `${ball.extras} ${ball.extraType}${ball.extras === 1 ? '' : 's'} taken off ${bowler}.`;
  }
  if (ball.runsBat === 6) {
    return `SIX! ${batter} launches ${bowler} cleanly over the ropes!`;
  }
  if (ball.runsBat === 4) {
    return `FOUR! Crisp boundary by ${batter} off ${bowler}.`;
  }
  if (ball.runsBat === 0) {
    return `Dot ball. Good control from ${bowler} to ${batter}.`;
  }
  return `${batter} works ${bowler} away for ${ball.runsBat} run${ball.runsBat === 1 ? '' : 's'}.`;
}

function toPromptBall(ball) {
  return {
    seq: ball.seq,
    batter: ball.batter,
    bowler: ball.bowler,
    runsBat: ball.runsBat,
    extras: ball.extras,
    extraType: ball.extraType || null,
    wicket: ball.wicket || null,
  };
}

/**
 * Validate one LLM line against that ball's own data only, logging the
 * per-ball outcome and falling back to the template on any problem.
 */
function finalizeBallCommentary(ball, rawLine, { viewers, latencyMs }) {
  const seq = ball?.seq ?? '?';
  const template = buildTemplateCommentary(ball);
  const line = typeof rawLine === 'string' ? rawLine.trim() : '';

  if (!line) {
    console.warn(
      `[commentary] seq=${seq} viewers=${viewers} source=template reason=empty latencyMs=${latencyMs}`
    );
    return { text: template, source: 'template' };
  }

  if (line.length > MAX_COMMENTARY_CHARS) {
    console.warn(
      `[commentary] seq=${seq} viewers=${viewers} source=template reason=too_long chars=${line.length} latencyMs=${latencyMs}`
    );
    return { text: template, source: 'template' };
  }

  const allowed = allowedNumbersFromBall(ball);
  if (!hasOnlyAllowedNumbers(line, allowed)) {
    const found = extractNumbers(line);
    console.warn(
      `[commentary] seq=${seq} viewers=${viewers} source=template reason=number_guardrail ` +
        `found=[${found.join(',')}] allowed=[${[...allowed].sort((a, b) => a - b).join(',')}] ` +
        `latencyMs=${latencyMs}`
    );
    return { text: template, source: 'template' };
  }

  console.log(
    `[commentary] seq=${seq} viewers=${viewers} source=ai latencyMs=${latencyMs} chars=${line.length}`
  );
  return { text: line, source: 'ai' };
}

export async function generateBallCommentary(
  ball,
  { adapter = null, getViewerCount = () => 1, timeoutMs = 2500 } = {}
) {
  const template = buildTemplateCommentary(ball);
  const startedAt = Date.now();
  const seq = ball?.seq ?? '?';
  const viewers = getViewerCount(ball.matchId);

  // Skip LLM if disabled or no live viewers are watching (per spec: template on no viewers).
  if (!adapter?.enabled) {
    console.log(
      `[commentary] seq=${seq} viewers=${viewers} source=template reason=llm_disabled`
    );
    return { text: template, source: 'template' };
  }
  if (viewers <= 0) {
    console.log(
      `[commentary] seq=${seq} viewers=0 source=template reason=no_viewers`
    );
    return { text: template, source: 'template' };
  }

  try {
    const line = await adapter.generate({
      priority: 'commentary',
      timeoutMs,
      temperature: 0.4,
      system:
        'Write exactly ONE crisp cricket commentary sentence using ONLY the provided ball JSON. ' +
        'Never invent scores, match totals, strike rates, or numbers not present in the JSON.',
      prompt: JSON.stringify(toPromptBall(ball)),
    });
    return finalizeBallCommentary(ball, line, {
      viewers,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const failure = classifyFailure(err);
    console.warn(
      `[commentary] seq=${seq} viewers=${viewers} source=template ${failure} ` +
        `latencyMs=${Date.now() - startedAt} detail="${truncateDetail(
          err?.message || err?.code || 'unknown error'
        )}"`
    );
    return { text: template, source: 'template' };
  }
}

/**
 * Parse the batch response: a single JSON object mapping seq (string) to one
 * commentary line. Returns null when the payload is not a JSON object.
 */
export function parseBatchCommentary(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  text = text.slice(start, end + 1);
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * One LLM call for all pending balls. Returns per-ball results (AI or template)
 * and the retry delay if the provider asked us to back off (429 / cooldown).
 */
export async function generateCommentaryBatch(
  balls,
  {
    adapter = null,
    getViewerCount = () => 1,
    timeoutMs = COMMENTARY_BATCH_TIMEOUT_MS,
    maxTokens = COMMENTARY_BATCH_MAX_TOKENS,
  } = {}
) {
  if (!Array.isArray(balls) || balls.length === 0) {
    return { items: [], retryAfterMs: 0 };
  }

  const startedAt = Date.now();
  const seqs = balls.map((ball) => ball?.seq ?? '?').join(',');
  const viewers = getViewerCount(balls[0].matchId);
  const templateFor = (ball) => ({ text: buildTemplateCommentary(ball), source: 'template' });
  const templateItems = (reason) =>
    balls.map((ball) => ({ ball, commentary: templateFor(ball), reason }));

  if (!adapter?.enabled) {
    for (const ball of balls) {
      console.log(
        `[commentary] seq=${ball?.seq ?? '?'} viewers=${viewers} source=template reason=llm_disabled`
      );
    }
    console.log(
      `[commentary] batch balls=${balls.length} seqs=${seqs} ai=0 template=${balls.length} reason=llm_disabled`
    );
    return {
      items: balls.map((ball) => ({ ball, commentary: templateFor(ball) })),
      retryAfterMs: 0,
    };
  }

  if (viewers <= 0) {
    for (const ball of balls) {
      console.log(
        `[commentary] seq=${ball?.seq ?? '?'} viewers=0 source=template reason=no_viewers`
      );
    }
    console.log(
      `[commentary] batch balls=${balls.length} seqs=${seqs} ai=0 template=${balls.length} reason=no_viewers`
    );
    return {
      items: balls.map((ball) => ({ ball, commentary: templateFor(ball) })),
      retryAfterMs: 0,
    };
  }

  const prompt = JSON.stringify({ balls: balls.map(toPromptBall) });
  const system =
    'You write live cricket commentary for several balls in one response. ' +
    'The user message is JSON like {"balls":[{seq, batter, bowler, runsBat, extras, extraType, wicket}, ...]}. ' +
    'For EACH ball write exactly ONE crisp cricket commentary sentence (max 220 characters) using ONLY that ball\'s fields. ' +
    'Never invent scores, match totals, strike rates, or numbers that are not present in that ball. ' +
    'Return ONLY a JSON object mapping each ball\'s seq as a string key to its sentence, ' +
    'e.g. {"101":"...","102":"..."}. Include every seq exactly once. No markdown, no code fences, no extra text.';

  let raw;
  try {
    raw = await adapter.generate({
      priority: 'commentary',
      timeoutMs,
      temperature: 0.4,
      maxTokens,
      system,
      prompt,
    });
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const failure = classifyFailure(err);
    const detail = truncateDetail(err?.message || err?.code || 'unknown error');
    console.warn(
      `[commentary] batch balls=${balls.length} seqs=${seqs} source=template ${failure} ` +
        `latencyMs=${latencyMs} detail="${detail}"`
    );
    for (const ball of balls) {
      console.warn(
        `[commentary] seq=${ball?.seq ?? '?'} viewers=${viewers} source=template ${failure} latencyMs=${latencyMs}`
      );
    }
    return {
      items: templateItems(failure).map(({ ball, commentary }) => ({ ball, commentary })),
      retryAfterMs: Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : 0,
    };
  }

  const latencyMs = Date.now() - startedAt;
  const parsed = parseBatchCommentary(raw);
  if (!parsed) {
    console.warn(
      `[commentary] batch balls=${balls.length} seqs=${seqs} source=template reason=invalid_batch_json latencyMs=${latencyMs}`
    );
    for (const ball of balls) {
      console.warn(
        `[commentary] seq=${ball?.seq ?? '?'} viewers=${viewers} source=template reason=invalid_batch_json latencyMs=${latencyMs}`
      );
    }
    return {
      items: balls.map((ball) => ({ ball, commentary: templateFor(ball) })),
      retryAfterMs: 0,
    };
  }

  let aiCount = 0;
  const items = balls.map((ball) => {
    const key = String(ball?.seq);
    const hasKey = Object.prototype.hasOwnProperty.call(parsed, key);
    const value = hasKey ? parsed[key] : undefined;

    if (typeof value !== 'string' || !value.trim()) {
      console.warn(
        `[commentary] seq=${ball?.seq ?? '?'} viewers=${viewers} source=template reason=missing_in_batch latencyMs=${latencyMs}`
      );
      return { ball, commentary: templateFor(ball) };
    }

    const commentary = finalizeBallCommentary(ball, value, { viewers, latencyMs });
    if (commentary.source === 'ai') aiCount += 1;
    return { ball, commentary };
  });

  console.log(
    `[commentary] batch balls=${balls.length} seqs=${seqs} ai=${aiCount} template=${balls.length - aiCount} latencyMs=${latencyMs}`
  );
  return { items, retryAfterMs: 0 };
}

/**
 * Non-blocking async commentary queue with batching.
 * Pending balls are flushed at most once every `batchIntervalMs` (default 12 s)
 * in one LLM call, then each ball's commentary is stored and broadcast.
 * Balls with no viewers (or when the LLM is disabled) get their template
 * commentary immediately without waiting for a batch.
 * Commentary errors/timeouts never block or crash the live ball feed.
 */
export function createCommentaryQueue({
  adapter = null,
  getViewerCount = () => 1,
  onCommentary = async () => {},
  batchIntervalMs = COMMENTARY_BATCH_INTERVAL_MS,
  timeoutMs = COMMENTARY_BATCH_TIMEOUT_MS,
  maxTokens = COMMENTARY_BATCH_MAX_TOKENS,
} = {}) {
  const pending = [];
  let timer = null;
  let flushing = false;
  let closed = false;
  let lastBatchStartedAt = 0;
  let nextAllowedAt = 0;

  async function deliver(ball, commentary) {
    try {
      await onCommentary(ball, commentary);
    } catch (err) {
      // Never allow commentary failures to interrupt the feed.
      console.warn(
        `[commentary] delivery failed seq=${ball?.seq}: ${err?.message || 'unknown error'}`
      );
    }
  }

  function getAvailability(now = Date.now()) {
    if (typeof adapter?.getCommentaryAvailability === 'function') {
      return adapter.getCommentaryAvailability(now);
    }
    return { available: true, reason: null, retryAfterMs: 0 };
  }

  function formatRetrySuffix(retryAfterMs) {
    return Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? ` retryAfterMs=${Math.ceil(retryAfterMs)}`
      : '';
  }

  function immediateTemplate(ball, reason, retryAfterMs = 0) {
    const viewers = getViewerCount(ball.matchId);
    const shownViewers = reason === 'no_viewers' ? 0 : viewers;
    console.log(
      `[commentary] seq=${ball?.seq ?? '?'} viewers=${shownViewers} source=template reason=${reason}` +
        formatRetrySuffix(retryAfterMs)
    );
    const commentary = { text: buildTemplateCommentary(ball), source: 'template' };
    setImmediate(() => {
      deliver(ball, commentary);
    });
  }

  function computeDelay() {
    const nowMs = Date.now();
    const cadenceDelay =
      lastBatchStartedAt > 0
        ? Math.max(0, batchIntervalMs - (nowMs - lastBatchStartedAt))
        : batchIntervalMs;
    const retryDelay = Math.max(0, nextAllowedAt - nowMs);
    return Math.max(cadenceDelay, retryDelay);
  }

  function scheduleFlush() {
    if (closed || timer || flushing || pending.length === 0) return;
    const delay = computeDelay();
    timer = setTimeout(() => {
      timer = null;
      flush().catch((err) => {
        console.warn(`[commentary] batch flush failed: ${err?.message || 'unknown error'}`);
      });
    }, delay);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (flushing) return;
    if (pending.length === 0) return;

    flushing = true;
    const batch = pending.splice(0);
    let batchRetryAfterMs = 0;
    try {
      const now = Date.now();
      const backoffRemaining = Math.max(0, nextAllowedAt - now);
      const availability = getAvailability(now);
      const availabilityBlocked = !availability.available;
      const blockedRetryAfterMs = Math.max(
        backoffRemaining,
        Number(availability.retryAfterMs) || 0
      );
      if (availabilityBlocked && blockedRetryAfterMs > 0) {
        nextAllowedAt = Math.max(nextAllowedAt, now + blockedRetryAfterMs + 100);
        batchRetryAfterMs = blockedRetryAfterMs;
      }

      const eligible = [];
      const ineligible = [];
      for (const ball of batch) {
        if (!adapter?.enabled) {
          ineligible.push({ ball, reason: 'llm_disabled', retryAfterMs: 0 });
        } else if (getViewerCount(ball.matchId) <= 0) {
          ineligible.push({ ball, reason: 'no_viewers', retryAfterMs: 0 });
        } else if (backoffRemaining > 0 || availabilityBlocked) {
          ineligible.push({
            ball,
            reason: availabilityBlocked
              ? availability.reason || 'rate_limited'
              : 'rate_limited',
            retryAfterMs: blockedRetryAfterMs,
          });
        } else {
          eligible.push(ball);
        }
      }

      for (const { ball, reason, retryAfterMs } of ineligible) {
        const viewers = getViewerCount(ball.matchId);
        console.log(
          `[commentary] seq=${ball?.seq ?? '?'} viewers=${
            reason === 'no_viewers' ? 0 : viewers
          } source=template reason=${reason}` + formatRetrySuffix(retryAfterMs)
        );
        await deliver(ball, { text: buildTemplateCommentary(ball), source: 'template' });
      }

      if (eligible.length > 0) {
        lastBatchStartedAt = Date.now();
        const { items, retryAfterMs } = await generateCommentaryBatch(eligible, {
          adapter,
          getViewerCount,
          timeoutMs,
          maxTokens,
        });
        if (retryAfterMs > 0) {
          nextAllowedAt = Math.max(nextAllowedAt, Date.now() + retryAfterMs + 100);
          batchRetryAfterMs = Math.max(batchRetryAfterMs, retryAfterMs);
        }
        for (const { ball, commentary } of items) {
          await deliver(ball, commentary);
        }
      }
    } finally {
      flushing = false;
      if (pending.length > 0) {
        const now = Date.now();
        const backoffRemaining = Math.max(0, nextAllowedAt - now);
        if (backoffRemaining > 0) {
          // Rate-limited / daily-capped: deliver templates now instead of
          // holding balls until the provider cooldown ends.
          const blocked = pending.splice(0);
          for (const ball of blocked) {
            const viewers = getViewerCount(ball.matchId);
            console.log(
              `[commentary] seq=${ball?.seq ?? '?'} viewers=${viewers} source=template ` +
                `reason=rate_limited` + formatRetrySuffix(backoffRemaining)
            );
            await deliver(ball, {
              text: buildTemplateCommentary(ball),
              source: 'template',
            });
          }
        } else {
          scheduleFlush();
        }
      }
      if (batchRetryAfterMs > 0) {
        console.log(
          `[commentary] backoff active retryAfterMs=${Math.ceil(
            batchRetryAfterMs
          )}; using templates until retry time`
        );
      }
    }
  }

  function enqueue(ball) {
    if (closed) return;
    if (!adapter?.enabled) {
      immediateTemplate(ball, 'llm_disabled');
      return;
    }
    if (getViewerCount(ball.matchId) <= 0) {
      immediateTemplate(ball, 'no_viewers');
      return;
    }
    const now = Date.now();
    const backoffRemaining = Math.max(0, nextAllowedAt - now);
    if (backoffRemaining > 0) {
      immediateTemplate(ball, 'rate_limited', backoffRemaining);
      return;
    }
    const availability = getAvailability(now);
    if (!availability.available) {
      const retryAfterMs = Number(availability.retryAfterMs) || 0;
      if (retryAfterMs > 0) {
        nextAllowedAt = Math.max(nextAllowedAt, now + retryAfterMs + 100);
      }
      immediateTemplate(
        ball,
        availability.reason || 'rate_limited',
        retryAfterMs
      );
      return;
    }
    pending.push(ball);
    scheduleFlush();
  }

  function size() {
    return pending.length;
  }

  function close() {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    enqueue,
    size,
    drain: flush,
    getBatchIntervalMs: () => batchIntervalMs,
    close,
  };
}
