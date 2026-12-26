import { getActiveInnings, getEligibleBowlers } from './scoring.js';

const WICKET_KINDS = ['bowled', 'caught', 'lbw', 'stumped', 'runout'];

export function pickNextBowler(state, rng = Math.random) {
  const inn = getActiveInnings(state);
  if (inn.currentBowler && inn.legalBalls % 6 !== 0) {
    return inn.currentBowler;
  }
  const eligible = getEligibleBowlers(state);
  if (eligible.length === 0) {
    throw new Error('No eligible bowlers available');
  }
  const idx = Math.floor(rng() * eligible.length);
  return eligible[Math.min(idx, eligible.length - 1)];
}

/**
 * Generate the next ball for the active match state.
 * Does NOT mutate state; call applyBall(state, ball) to advance.
 */
export function generateBall(state, { seq, rng = Math.random } = {}) {
  if (state.status === 'completed') {
    throw new Error('Cannot generate a ball for a completed match');
  }

  const inn = getActiveInnings(state);
  const bowler = pickNextBowler(state, rng);
  const over = Math.floor(inn.legalBalls / 6) + 1;
  const ballInOver = (inn.legalBalls % 6) + 1;

  const roll = rng();

  let runsBat = 0;
  let extras = 0;
  let extraType = null;
  let wicket = null;

  if (roll < 0.04) {
    // Wide
    extraType = 'wide';
    extras = rng() < 0.1 ? 2 : 1;
  } else if (roll < 0.065) {
    // No-ball
    extraType = 'noball';
    extras = 1;
    const batRoll = rng();
    if (batRoll < 0.45) runsBat = 0;
    else if (batRoll < 0.7) runsBat = 1;
    else if (batRoll < 0.85) runsBat = 4;
    else runsBat = 6;
  } else if (roll < 0.085) {
    // Bye / leg-bye
    extraType = rng() < 0.5 ? 'bye' : 'legbye';
    extras = rng() < 0.7 ? 1 : 2;
  } else if (roll < 0.14) {
    // Wicket
    const wRoll = rng();
    let kind;
    if (wRoll < 0.25) kind = WICKET_KINDS[0];
    else if (wRoll < 0.65) kind = WICKET_KINDS[1];
    else if (wRoll < 0.78) kind = WICKET_KINDS[2];
    else if (wRoll < 0.86) kind = WICKET_KINDS[3];
    else kind = WICKET_KINDS[4];

    const playerOut =
      kind === 'runout' && rng() < 0.35 ? inn.nonStriker : inn.striker;
    wicket = { kind, playerOut };
    if (kind === 'runout' && rng() < 0.25) {
      runsBat = 1;
    }
  } else if (roll < 0.42) {
    runsBat = 0;
  } else if (roll < 0.72) {
    runsBat = 1;
  } else if (roll < 0.83) {
    runsBat = 2;
  } else if (roll < 0.85) {
    runsBat = 3;
  } else if (roll < 0.945) {
    runsBat = 4;
  } else {
    runsBat = 6;
  }

  return {
    matchId: state.matchId,
    seq: seq ?? state.seq + 1,
    cycle: state.cycle,
    innings: state.currentInnings,
    over,
    ball: ballInOver,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    batter: inn.striker,
    nonStriker: inn.nonStriker,
    bowler,
    runsBat,
    extras,
    extraType,
    wicket,
  };
}
