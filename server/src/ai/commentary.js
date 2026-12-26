import { allowedNumbersFromBall, hasOnlyAllowedNumbers } from './guardrails.js';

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

export async function generateBallCommentary(
  ball,
  { adapter = null, getViewerCount = () => 1, timeoutMs = 2500 } = {}
) {
  const template = buildTemplateCommentary(ball);

  // Skip LLM if disabled or no live viewers are watching.
  if (!adapter?.enabled || getViewerCount(ball.matchId) <= 0) {
    return { text: template, source: 'template' };
  }

  try {
    const ballData = {
      batter: ball.batter,
      bowler: ball.bowler,
      runsBat: ball.runsBat,
      extras: ball.extras,
      extraType: ball.extraType || null,
      wicket: ball.wicket || null,
    };

    const line = await adapter.generate({
      priority: 'low',
      timeoutMs,
      temperature: 0.4,
      system:
        'Write exactly ONE crisp cricket commentary sentence using ONLY the provided ball JSON. ' +
        'Never invent scores, match totals, strike rates, or numbers not present in the JSON.',
      prompt: JSON.stringify(ballData),
    });

    if (!line || line.length > 220) {
      return { text: template, source: 'template' };
    }

    const allowed = allowedNumbersFromBall(ball);
    if (!hasOnlyAllowedNumbers(line, allowed)) {
      return { text: template, source: 'template' };
    }

    return { text: line, source: 'ai' };
  } catch {
    return { text: template, source: 'template' };
  }
}

/**
 * Non-blocking async commentary queue.
 * Guarantees commentary errors/timeouts never block or crash the live ball feed.
 */
export function createCommentaryQueue({
  adapter = null,
  getViewerCount = () => 1,
  onCommentary = async () => {},
  timeoutMs = 2500,
} = {}) {
  const queue = [];
  let running = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const ball = queue.shift();
        try {
          const commentary = await generateBallCommentary(ball, {
            adapter,
            getViewerCount,
            timeoutMs,
          });
          await onCommentary(ball, commentary);
        } catch {
          // Never allow commentary failures to interrupt the feed.
        }
      }
    } finally {
      running = false;
    }
  }

  function enqueue(ball) {
    queue.push(ball);
    // Run asynchronously off the caller's synchronous path.
    setImmediate(() => {
      drain();
    });
  }

  function size() {
    return queue.length;
  }

  return {
    enqueue,
    size,
    drain,
  };
}
