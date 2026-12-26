import { describe, expect, it } from 'vitest';
import { generateBall } from '../src/engine/generator.js';
import {
  applyBall,
  calcRunRate,
  createInitialState,
  formatOvers,
  getActiveInnings,
  getScorecard,
  getScoreSnapshot,
  MAX_BOWLER_LEGAL_BALLS,
  MAX_OVERS,
  MAX_WICKETS,
} from '../src/engine/scoring.js';
import { DEMO_MATCH } from '../src/engine/teams.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBall(state, overrides = {}) {
  const inn = getActiveInnings(state);
  return {
    matchId: state.matchId,
    seq: state.seq + 1,
    cycle: state.cycle,
    innings: state.currentInnings,
    over: Math.floor(inn.legalBalls / 6) + 1,
    ball: (inn.legalBalls % 6) + 1,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    batter: inn.striker,
    nonStriker: inn.nonStriker,
    bowler: inn.currentBowler || DEMO_MATCH.teams[1].bowlers[0],
    runsBat: 0,
    extras: 0,
    extraType: null,
    wicket: null,
    ...overrides,
  };
}

describe('Scoring helpers', () => {
  it('formats overs and computes run rate including zero legal balls', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(1)).toBe('0.1');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(119)).toBe('19.5');
    expect(formatOvers(120)).toBe('20.0');

    expect(calcRunRate(10, 0)).toBe(0);
    expect(calcRunRate(0, 6)).toBe(0);
    expect(calcRunRate(36, 24)).toBe(9);
  });
});

describe('applyBall rules', () => {
  it('does not mutate input state', () => {
    const state = createInitialState(DEMO_MATCH);
    const before = JSON.stringify(state);
    const next = applyBall(state, makeBall(state, { runsBat: 4 }));
    expect(JSON.stringify(state)).toBe(before);
    expect(getActiveInnings(next).runs).toBe(4);
  });

  it('handles wides as illegal balls without charging batter', () => {
    const state = createInitialState(DEMO_MATCH);
    const next = applyBall(
      state,
      makeBall(state, { extras: 1, extraType: 'wide', runsBat: 0 })
    );
    const inn = getActiveInnings(next);
    const batter = inn.battingStats[DEMO_MATCH.teams[0].squad[0]];
    const bowler = inn.bowlingStats[DEMO_MATCH.teams[1].bowlers[0]];

    expect(inn.runs).toBe(1);
    expect(inn.legalBalls).toBe(0);
    expect(inn.extras.wides).toBe(1);
    expect(inn.extras.total).toBe(1);
    expect(batter.balls).toBe(0);
    expect(batter.runs).toBe(0);
    expect(bowler.legalBalls).toBe(0);
    expect(bowler.runs).toBe(1);
    expect(bowler.wides).toBe(1);
    expect(inn.striker).toBe(DEMO_MATCH.teams[0].squad[0]);
  });

  it('handles no-balls with bat runs as illegal balls', () => {
    const state = createInitialState(DEMO_MATCH);
    const next = applyBall(
      state,
      makeBall(state, { extras: 1, extraType: 'noball', runsBat: 4 })
    );
    const inn = getActiveInnings(next);
    const batter = inn.battingStats[DEMO_MATCH.teams[0].squad[0]];
    const bowler = inn.bowlingStats[DEMO_MATCH.teams[1].bowlers[0]];

    expect(inn.runs).toBe(5);
    expect(inn.legalBalls).toBe(0);
    expect(inn.extras.noballs).toBe(1);
    expect(batter.runs).toBe(4);
    expect(batter.fours).toBe(1);
    expect(batter.balls).toBe(1);
    expect(bowler.legalBalls).toBe(0);
    expect(bowler.runs).toBe(5);
    expect(bowler.noballs).toBe(1);
  });

  it('rotates strike on odd runs and at end of over', () => {
    let state = createInitialState(DEMO_MATCH);
    const [open1, open2] = DEMO_MATCH.teams[0].squad;

    // Ball 1: single -> rotate
    state = applyBall(state, makeBall(state, { runsBat: 1 }));
    expect(getActiveInnings(state).striker).toBe(open2);

    // Ball 2..5: dots -> still open2
    for (let i = 0; i < 4; i += 1) {
      state = applyBall(state, makeBall(state, { runsBat: 0 }));
    }
    expect(getActiveInnings(state).striker).toBe(open2);

    // Ball 6: single -> rotate for run AND rotate for end of over => stays open2
    state = applyBall(state, makeBall(state, { runsBat: 1 }));
    expect(getActiveInnings(state).legalBalls).toBe(6);
    expect(getActiveInnings(state).striker).toBe(open2);
    expect(getActiveInnings(state).nonStriker).toBe(open1);
  });

  it('enforces no consecutive overs and max 4 overs per bowler', () => {
    let state = createInitialState(DEMO_MATCH);
    const bowler1 = DEMO_MATCH.teams[1].bowlers[0];
    const bowler2 = DEMO_MATCH.teams[1].bowlers[1];

    // Complete over 1 with bowler1
    for (let i = 0; i < 6; i += 1) {
      state = applyBall(state, makeBall(state, { bowler: bowler1 }));
    }
    expect(() => applyBall(state, makeBall(state, { bowler: bowler1 }))).toThrow(
      /consecutive overs/
    );

    // Alternate bowler1 and bowler2 until bowler1 reaches 4 overs (24 legal balls)
    for (let ov = 2; ov <= 8; ov += 1) {
      const b = ov % 2 === 0 ? bowler2 : bowler1;
      for (let i = 0; i < 6; i += 1) {
        state = applyBall(state, makeBall(state, { bowler: b }));
      }
    }
    // Over 9: bowler1 has already bowled 4 overs
    expect(getActiveInnings(state).bowlingStats[bowler1].legalBalls).toBe(
      MAX_BOWLER_LEGAL_BALLS
    );
    expect(() => applyBall(state, makeBall(state, { bowler: bowler1 }))).toThrow(
      /4-over limit/
    );
  });

  it('does not credit run outs to the bowler and brings in the next batter', () => {
    const state = createInitialState(DEMO_MATCH);
    const [open1, open2, three] = DEMO_MATCH.teams[0].squad;
    const bowler1 = DEMO_MATCH.teams[1].bowlers[0];

    const next = applyBall(
      state,
      makeBall(state, {
        bowler: bowler1,
        wicket: { kind: 'runout', playerOut: open2 },
      })
    );
    const inn = getActiveInnings(next);

    expect(inn.wickets).toBe(1);
    expect(inn.runOuts).toBe(1);
    expect(inn.bowlingStats[bowler1].wickets).toBe(0);
    expect(inn.battingStats[open2].out).toBe(true);
    expect(inn.striker).toBe(open1);
    expect(inn.nonStriker).toBe(three);
  });

  it('ends innings 1 on all out (10 wickets) and starts innings 2 with target', () => {
    let state = createInitialState(DEMO_MATCH);
    const bowler1 = DEMO_MATCH.teams[1].bowlers[0];
    const bowler2 = DEMO_MATCH.teams[1].bowlers[1];

    // Score a quick 6 first
    state = applyBall(state, makeBall(state, { bowler: bowler1, runsBat: 6 }));

    // Take 10 wickets
    for (let w = 0; w < 10; w += 1) {
      const inn = getActiveInnings(state);
      const b = Math.floor(inn.legalBalls / 6) % 2 === 0 ? bowler1 : bowler2;
      state = applyBall(
        state,
        makeBall(state, {
          bowler: b,
          wicket: { kind: 'bowled', playerOut: inn.striker },
        })
      );
    }

    expect(state.currentInnings).toBe(2);
    expect(state.innings[0].completed).toBe(true);
    expect(state.innings[0].completedReason).toBe('all_out');
    expect(state.innings[0].runs).toBe(6);
    expect(state.innings[1].target).toBe(7);
  });

  it('ends match immediately when chase target is reached and computes scorecard totals', () => {
    let state = createInitialState(DEMO_MATCH);
    const bowler1 = DEMO_MATCH.teams[1].bowlers[0];
    const bowler2 = DEMO_MATCH.teams[1].bowlers[1];

    // Put up 6 runs then lose all 10 wickets in innings 1
    state = applyBall(state, makeBall(state, { bowler: bowler1, runsBat: 6 }));
    for (let w = 0; w < 10; w += 1) {
      const inn = getActiveInnings(state);
      const b = Math.floor(inn.legalBalls / 6) % 2 === 0 ? bowler1 : bowler2;
      state = applyBall(
        state,
        makeBall(state, {
          bowler: b,
          wicket: { kind: 'caught', playerOut: inn.striker },
        })
      );
    }

    // Innings 2: chase 7 with a wide + six
    const chaserBowler = DEMO_MATCH.teams[0].bowlers[0];
    state = applyBall(
      state,
      makeBall(state, { bowler: chaserBowler, extras: 1, extraType: 'wide' })
    );
    state = applyBall(state, makeBall(state, { bowler: chaserBowler, runsBat: 6 }));

    expect(state.status).toBe('completed');
    expect(state.result).toBe('Chennai Comets won by 10 wickets');
    expect(state.innings[1].completedReason).toBe('target_reached');

    const card = getScorecard(state);
    expect(card.innings[1].runs).toBe(7);
    expect(card.innings[1].extras.wides).toBe(1);
    const snap = getScoreSnapshot(state);
    expect(snap.status).toBe('completed');
  });
});

describe('100 full match invariant simulation', () => {
  it('simulates 100 full T20 matches and satisfies all cricket invariants', () => {
    for (let m = 0; m < 100; m += 1) {
      const rng = mulberry32(1000 + m);
      let state = createInitialState(DEMO_MATCH, { cycle: m + 1, seq: 0 });
      let safety = 0;
      let prevOver = null;
      let prevInnings = 1;
      let prevBowler = null;

      while (state.status !== 'completed') {
        safety += 1;
        expect(safety).toBeLessThan(600);

        const ball = generateBall(state, { seq: state.seq + 1, rng });

        // No bowler bowls consecutive overs within the same innings
        if (ball.innings === prevInnings && ball.over !== prevOver) {
          expect(ball.bowler).not.toBe(prevBowler);
        }

        state = applyBall(state, ball);
        prevInnings = ball.innings;
        prevOver = ball.over;
        prevBowler = ball.bowler;
      }

      expect(state.innings).toHaveLength(2);
      expect(state.result).toBeTruthy();

      for (const inn of state.innings) {
        expect(inn.completed).toBe(true);
        expect(inn.legalBalls).toBeLessThanOrEqual(MAX_OVERS * 6);
        expect(inn.wickets).toBeLessThanOrEqual(MAX_WICKETS);

        const battingSum = Object.values(inn.battingStats).reduce(
          (sum, b) => sum + b.runs,
          0
        );
        expect(battingSum + inn.extras.total).toBe(inn.runs);

        const extrasBreakdown =
          inn.extras.wides +
          inn.extras.noballs +
          inn.extras.byes +
          inn.extras.legbyes;
        expect(extrasBreakdown).toBe(inn.extras.total);

        const bowlingBallsSum = Object.values(inn.bowlingStats).reduce(
          (sum, b) => sum + b.legalBalls,
          0
        );
        expect(bowlingBallsSum).toBe(inn.legalBalls);

        const bowlingRunsSum = Object.values(inn.bowlingStats).reduce(
          (sum, b) => sum + b.runs,
          0
        );
        expect(bowlingRunsSum + inn.extras.byes + inn.extras.legbyes).toBe(inn.runs);

        const bowlingWicketsSum = Object.values(inn.bowlingStats).reduce(
          (sum, b) => sum + b.wickets,
          0
        );
        expect(bowlingWicketsSum + inn.runOuts).toBe(inn.wickets);

        for (const bowler of Object.values(inn.bowlingStats)) {
          expect(bowler.legalBalls).toBeLessThanOrEqual(MAX_BOWLER_LEGAL_BALLS);
        }
      }

      const [inn1, inn2] = state.innings;
      expect(inn2.target).toBe(inn1.runs + 1);
      if (inn2.runs > inn1.runs) {
        expect(inn2.completedReason).toBe('target_reached');
      }

      const card = getScorecard(state);
      expect(card.innings).toHaveLength(2);
      expect(card.innings[0].runs).toBe(inn1.runs);
      expect(card.innings[1].runs).toBe(inn2.runs);
    }
  });
});
