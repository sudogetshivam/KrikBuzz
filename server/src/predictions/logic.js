export const BUCKETS = ['0-5', '6-10', '11+'];
export const MAX_OVERS = 20;

export function bucketForRuns(runs) {
  const safe = Math.max(0, Number(runs) || 0);
  if (safe <= 5) return '0-5';
  if (safe <= 10) return '6-10';
  return '11+';
}

export function scorePrediction(predictedBucket, actualRuns) {
  const actualBucket = bucketForRuns(actualRuns);
  const pIdx = BUCKETS.indexOf(predictedBucket);
  const aIdx = BUCKETS.indexOf(actualBucket);

  if (pIdx === -1 || aIdx === -1) {
    throw new Error(`Invalid prediction bucket: ${predictedBucket}`);
  }

  const diff = Math.abs(pIdx - aIdx);
  const points = diff === 0 ? 10 : diff === 1 ? 3 : 0;

  return { points, actualRuns: Math.max(0, Number(actualRuns) || 0), actualBucket };
}

/**
 * Compute the single open prediction window from authoritative server match state.
 * Only the next over that has not started is open.
 */
export function getOpenPredictionWindow(state) {
  if (!state) return null;

  if (state.status === 'completed') {
    return {
      cycle: state.cycle + 1,
      innings: 1,
      over: 1,
    };
  }

  const inn = state.innings?.[state.currentInnings - 1];
  if (!inn) {
    return {
      cycle: state.cycle,
      innings: state.currentInnings || 1,
      over: 1,
    };
  }

  const currentOver = Math.floor((inn.legalBalls || 0) / 6) + 1;
  const overStarted = Array.isArray(inn.thisOver) && inn.thisOver.length > 0;

  if (!overStarted) {
    if (currentOver > MAX_OVERS) {
      return state.currentInnings === 1
        ? { cycle: state.cycle, innings: 2, over: 1 }
        : { cycle: state.cycle + 1, innings: 1, over: 1 };
    }
    return {
      cycle: state.cycle,
      innings: state.currentInnings,
      over: currentOver,
    };
  }

  // Current over has started -> open the next over
  if (currentOver < MAX_OVERS) {
    return {
      cycle: state.cycle,
      innings: state.currentInnings,
      over: currentOver + 1,
    };
  }

  // During over 20: open over 1 of next innings (or next loop)
  if (state.currentInnings === 1) {
    return {
      cycle: state.cycle,
      innings: 2,
      over: 1,
    };
  }

  return {
    cycle: state.cycle + 1,
    innings: 1,
    over: 1,
  };
}

/**
 * Verify a submitted { innings, over } matches the currently open server window.
 */
export function checkWindowOpen(state, { innings, over }) {
  const open = getOpenPredictionWindow(state);
  if (!open) return { open: false, window: null };
  const matches = open.innings === innings && open.over === over;
  return { open: matches, window: open };
}

/**
 * Compute whether an over should be voided vs scored when an innings ends or match restarts.
 * Returns { score: boolean, void: boolean }.
 */
export function classifyOverOutcome({ ballsBowledInOver }) {
  if (ballsBowledInOver > 0) {
    return { score: true, void: false };
  }
  return { score: false, void: true };
}
