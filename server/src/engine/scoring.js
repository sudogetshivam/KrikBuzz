import { DEMO_MATCH } from './teams.js';

export const MAX_OVERS = 20;
export const MAX_WICKETS = 10;
export const MAX_BOWLER_LEGAL_BALLS = 24; // 4 overs
export const BOWLER_CREDITED_WICKETS = new Set(['bowled', 'caught', 'lbw', 'stumped']);

export function formatOvers(legalBalls) {
  const safe = Math.max(0, legalBalls || 0);
  const overs = Math.floor(safe / 6);
  const balls = safe % 6;
  return `${overs}.${balls}`;
}

export function calcRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function createInningsState(battingTeam, bowlingTeam, target = null) {
  return {
    battingTeam: battingTeam.name,
    bowlingTeam: bowlingTeam.name,
    battingShort: battingTeam.shortName,
    bowlingShort: bowlingTeam.shortName,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    target,
    extras: {
      total: 0,
      wides: 0,
      noballs: 0,
      byes: 0,
      legbyes: 0,
    },
    striker: battingTeam.squad[0],
    nonStriker: battingTeam.squad[1],
    nextBatterIdx: 2,
    currentBowler: null,
    lastBowler: null,
    battingStats: battingTeam.squad.reduce((acc, name, idx) => {
      acc[name] = {
        name,
        order: idx,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        out: false,
        dismissal: idx < 2 ? 'not out' : null,
      };
      return acc;
    }, {}),
    bowlingStats: bowlingTeam.bowlers.reduce((acc, name) => {
      acc[name] = {
        name,
        legalBalls: 0,
        runs: 0,
        wickets: 0,
        wides: 0,
        noballs: 0,
      };
      return acc;
    }, {}),
    runOuts: 0,
    thisOver: [],
    lastOver: [],
    completed: false,
    completedReason: null, // 'all_out' | 'overs_complete' | 'target_reached'
  };
}

export function createInitialState(matchConfig = DEMO_MATCH, { cycle = 1, seq = 0 } = {}) {
  const [teamA, teamB] = matchConfig.teams;
  return {
    matchId: matchConfig._id,
    teams: matchConfig.teams,
    cycle,
    seq,
    currentInnings: 1,
    status: 'live', // 'live' | 'completed'
    result: null,
    innings: [createInningsState(teamA, teamB, null)],
  };
}

function cloneInnings(inn) {
  return {
    ...inn,
    extras: { ...inn.extras },
    battingStats: Object.fromEntries(
      Object.entries(inn.battingStats).map(([k, v]) => [k, { ...v }])
    ),
    bowlingStats: Object.fromEntries(
      Object.entries(inn.bowlingStats).map(([k, v]) => [k, { ...v }])
    ),
    thisOver: [...inn.thisOver],
    lastOver: [...inn.lastOver],
  };
}

export function getActiveInnings(state) {
  return state.innings[state.currentInnings - 1];
}

export function getEligibleBowlers(state) {
  const inn = getActiveInnings(state);
  const bowlers = Object.values(inn.bowlingStats);
  return bowlers
    .filter(
      (b) => b.legalBalls < MAX_BOWLER_LEGAL_BALLS && b.name !== inn.lastBowler
    )
    .map((b) => b.name);
}

function formatBallChip(ball) {
  if (ball.wicket) return 'W';
  if (ball.extraType === 'wide') return ball.extras > 1 ? `${ball.extras}Wd` : 'Wd';
  if (ball.extraType === 'noball') {
    const total = ball.runsBat + ball.extras;
    return total > 1 ? `${total}Nb` : 'Nb';
  }
  if (ball.extraType === 'bye') return `${ball.extras}B`;
  if (ball.extraType === 'legbye') return `${ball.extras}Lb`;
  return String(ball.runsBat);
}

function ensureBowlerEntry(inn, bowlerName) {
  if (!inn.bowlingStats[bowlerName]) {
    inn.bowlingStats[bowlerName] = {
      name: bowlerName,
      legalBalls: 0,
      runs: 0,
      wickets: 0,
      wides: 0,
      noballs: 0,
    };
  }
  return inn.bowlingStats[bowlerName];
}

function ensureBatterEntry(inn, batterName) {
  if (!inn.battingStats[batterName]) {
    inn.battingStats[batterName] = {
      name: batterName,
      order: Object.keys(inn.battingStats).length,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      out: false,
      dismissal: 'not out',
    };
  }
  return inn.battingStats[batterName];
}

/**
 * Pure scoring function. Owns all cricket scoring rules and never mutates input state.
 */
export function applyBall(state, ball) {
  if (state.status === 'completed') {
    throw new Error('Cannot apply ball to a completed match');
  }

  const inningsIndex = state.currentInnings - 1;
  const nextInningsList = state.innings.map(cloneInnings);
  const inn = nextInningsList[inningsIndex];

  const runsBat = Math.max(0, Number(ball.runsBat) || 0);
  const extras = Math.max(0, Number(ball.extras) || 0);
  const extraType = ball.extraType || null;
  const isWide = extraType === 'wide';
  const isNoBall = extraType === 'noball';
  const isBye = extraType === 'bye';
  const isLegBye = extraType === 'legbye';
  const isLegal = !isWide && !isNoBall;

  const strikerName = ball.batter || inn.striker;
  const nonStrikerName = ball.nonStriker || inn.nonStriker;
  const bowlerName = ball.bowler || inn.currentBowler;

  const batter = ensureBatterEntry(inn, strikerName);
  const bowler = ensureBowlerEntry(inn, bowlerName);

  // Guard bowler constraints when starting a new ball
  if (inn.legalBalls % 6 === 0 && inn.currentBowler !== bowlerName) {
    if (inn.lastBowler && inn.lastBowler === bowlerName) {
      throw new Error(`Bowler ${bowlerName} cannot bowl consecutive overs`);
    }
  }
  if (isLegal && bowler.legalBalls >= MAX_BOWLER_LEGAL_BALLS) {
    throw new Error(`Bowler ${bowlerName} has exceeded the 4-over limit`);
  }

  inn.currentBowler = bowlerName;

  // Team runs
  const totalRuns = runsBat + extras;
  inn.runs += totalRuns;

  // Extras tracking
  if (extras > 0) {
    inn.extras.total += extras;
    if (isWide) inn.extras.wides += extras;
    else if (isNoBall) inn.extras.noballs += extras;
    else if (isBye) inn.extras.byes += extras;
    else if (isLegBye) inn.extras.legbyes += extras;
  }

  // Batter stats
  if (!isWide) {
    batter.balls += 1;
    if (!batter.dismissal) batter.dismissal = 'not out';
  }
  if (!isWide && !isBye && !isLegBye && runsBat > 0) {
    batter.runs += runsBat;
    if (runsBat === 4) batter.fours += 1;
    if (runsBat === 6) batter.sixes += 1;
  }

  // Bowler stats (byes/leg-byes are NOT charged to the bowler)
  if (isWide) {
    bowler.wides += extras;
    bowler.runs += extras;
  } else if (isNoBall) {
    bowler.noballs += 1;
    bowler.runs += runsBat + extras;
  } else if (isBye || isLegBye) {
    bowler.legalBalls += 1;
  } else {
    bowler.legalBalls += 1;
    bowler.runs += runsBat;
  }

  if (isLegal) {
    inn.legalBalls += 1;
  }

  inn.thisOver.push(formatBallChip(ball));

  // Track striker/nonStriker starting from the ball's crease positions
  let striker = strikerName;
  let nonStriker = nonStrikerName;

  // Strike rotation from runs scored on this delivery
  let shouldRotate = false;
  if (isWide) {
    shouldRotate = (extras - 1) % 2 === 1;
  } else if (isNoBall) {
    shouldRotate = runsBat % 2 === 1;
  } else if (isBye || isLegBye) {
    shouldRotate = extras % 2 === 1;
  } else {
    shouldRotate = runsBat % 2 === 1;
  }

  if (shouldRotate) {
    [striker, nonStriker] = [nonStriker, striker];
  }

  // Wicket handling
  if (ball.wicket) {
    const kind = ball.wicket.kind;
    const playerOut = ball.wicket.playerOut || strikerName;
    const outBatter = ensureBatterEntry(inn, playerOut);
    outBatter.out = true;
    inn.wickets += 1;

    if (kind === 'runout') {
      outBatter.dismissal = 'run out';
      inn.runOuts += 1;
    } else {
      outBatter.dismissal = `${kind} b ${bowlerName}`;
      if (BOWLER_CREDITED_WICKETS.has(kind)) {
        bowler.wickets += 1;
      }
    }

    if (inn.wickets < MAX_WICKETS) {
      const battingTeamObj = state.teams.find((t) => t.name === inn.battingTeam);
      const nextBatter = battingTeamObj.squad[inn.nextBatterIdx];
      inn.nextBatterIdx += 1;
      ensureBatterEntry(inn, nextBatter).dismissal = 'not out';

      if (striker === playerOut) {
        striker = nextBatter;
      } else if (nonStriker === playerOut) {
        nonStriker = nextBatter;
      } else {
        striker = nextBatter;
      }
    }
  }

  // Check innings termination conditions
  const targetReached =
    inn.target !== null && inn.runs >= inn.target;
  const allOut = inn.wickets >= MAX_WICKETS;
  const oversComplete = inn.legalBalls >= MAX_OVERS * 6;

  const endOfOver = isLegal && inn.legalBalls % 6 === 0;

  if (targetReached || allOut || oversComplete) {
    inn.completed = true;
    inn.completedReason = targetReached
      ? 'target_reached'
      : allOut
        ? 'all_out'
        : 'overs_complete';
    inn.lastOver = [...inn.thisOver];
  } else if (endOfOver) {
    [striker, nonStriker] = [nonStriker, striker];
    inn.lastBowler = bowlerName;
    inn.lastOver = [...inn.thisOver];
    inn.thisOver = [];
    inn.currentBowler = null;
  }

  inn.striker = striker;
  inn.nonStriker = nonStriker;

  const nextState = {
    ...state,
    seq: ball.seq ?? state.seq + 1,
    innings: nextInningsList,
  };

  if (inn.completed) {
    if (state.currentInnings === 1) {
      const [teamA, teamB] = state.teams;
      nextState.currentInnings = 2;
      nextState.innings.push(createInningsState(teamB, teamA, inn.runs + 1));
    } else {
      nextState.status = 'completed';
      const inn1 = nextState.innings[0];
      const inn2 = nextState.innings[1];
      if (inn2.runs > inn1.runs) {
        const wicketsLeft = MAX_WICKETS - inn2.wickets;
        nextState.result = `${inn2.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
      } else if (inn1.runs > inn2.runs) {
        const runMargin = inn1.runs - inn2.runs;
        nextState.result = `${inn1.battingTeam} won by ${runMargin} run${runMargin === 1 ? '' : 's'}`;
      } else {
        nextState.result = 'Match tied';
      }
    }
  }

  return nextState;
}

export function getScoreSnapshot(state) {
  const inn = getActiveInnings(state);
  const runsNeeded = inn.target !== null ? Math.max(0, inn.target - inn.runs) : null;
  const ballsRemaining =
    inn.target !== null ? Math.max(0, MAX_OVERS * 6 - inn.legalBalls) : null;
  const requiredRunRate =
    runsNeeded !== null && ballsRemaining > 0
      ? calcRunRate(runsNeeded, ballsRemaining)
      : null;

  return {
    matchId: state.matchId,
    cycle: state.cycle,
    seq: state.seq,
    status: state.status,
    result: state.result,
    innings: state.currentInnings,
    battingTeam: inn.battingTeam,
    battingShort: inn.battingShort,
    bowlingTeam: inn.bowlingTeam,
    bowlingShort: inn.bowlingShort,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: formatOvers(inn.legalBalls),
    runRate: calcRunRate(inn.runs, inn.legalBalls),
    target: inn.target,
    requiredRunRate,
    thisOver: [...inn.thisOver],
    striker: inn.striker,
    nonStriker: inn.nonStriker,
    bowler: inn.currentBowler,
  };
}

export function getScorecard(state) {
  return {
    matchId: state.matchId,
    cycle: state.cycle,
    status: state.status,
    result: state.result,
    currentInnings: state.currentInnings,
    innings: state.innings.map((inn, idx) => {
      const ballsRemaining = MAX_OVERS * 6 - inn.legalBalls;
      const runsNeeded = inn.target !== null ? Math.max(0, inn.target - inn.runs) : null;
      return {
        number: idx + 1,
        battingTeam: inn.battingTeam,
        bowlingTeam: inn.bowlingTeam,
        runs: inn.runs,
        wickets: inn.wickets,
        legalBalls: inn.legalBalls,
        overs: formatOvers(inn.legalBalls),
        runRate: calcRunRate(inn.runs, inn.legalBalls),
        target: inn.target,
        requiredRunRate:
          runsNeeded !== null && ballsRemaining > 0
            ? calcRunRate(runsNeeded, ballsRemaining)
            : null,
        extras: { ...inn.extras },
        thisOver: [...inn.thisOver],
        lastOver: [...inn.lastOver],
        completed: inn.completed,
        completedReason: inn.completedReason,
        batting: Object.values(inn.battingStats)
          .filter((b) => b.dismissal !== null)
          .sort((a, b) => a.order - b.order)
          .map((b) => ({
            ...b,
            strikeRate: b.balls > 0 ? Number(((b.runs * 100) / b.balls).toFixed(1)) : 0,
          })),
        bowling: Object.values(inn.bowlingStats)
          .filter((b) => b.legalBalls > 0 || b.wides > 0 || b.noballs > 0)
          .map((b) => ({
            ...b,
            overs: formatOvers(b.legalBalls),
            economy: calcRunRate(b.runs, b.legalBalls),
          })),
      };
    }),
  };
}
