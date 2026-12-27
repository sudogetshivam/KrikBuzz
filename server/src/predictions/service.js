import { Prediction } from '../models/Prediction.js';
import {
  checkWindowOpen,
  getOpenPredictionWindow,
  scorePrediction,
} from './logic.js';

export class PredictionError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createMongoosePredictionRepo() {
  return {
    async create(doc) {
      const created = await Prediction.create(doc);
      return created.toObject();
    },

    async findOpenForOver({ matchId, cycle, innings, over }) {
      return Prediction.find({
        matchId,
        cycle,
        innings,
        over,
        status: 'open',
      }).lean();
    },

    async markScoredById(id, { points, actualRuns, actualBucket }) {
      const res = await Prediction.updateOne(
        { _id: id, status: 'open' },
        {
          $set: {
            status: 'scored',
            points,
            actualRuns,
            actualBucket,
          },
        }
      );
      return res.modifiedCount;
    },

    async voidByFilter(filter) {
      const res = await Prediction.updateMany(
        { ...filter, status: 'open' },
        {
          $set: {
            status: 'void',
            points: 0,
          },
        }
      );
      return res.modifiedCount;
    },

    async findByUser(matchId, userId, limit = 30) {
      const docs = await Prediction.find({ matchId, userId })
        .sort({ cycle: -1, innings: -1, over: -1 })
        .limit(limit)
        .lean();
      return docs.map((d) => ({
        ...d,
        _id: String(d._id),
        userId: String(d.userId),
      }));
    },

    async getLeaderboard(matchId) {
      return Prediction.aggregate([
        { $match: { matchId, status: 'scored' } },
        {
          $group: {
            _id: '$userId',
            points: { $sum: '$points' },
            exactCount: {
              $sum: { $cond: [{ $eq: ['$points', 10] }, 1, 0] },
            },
            closeCount: {
              $sum: { $cond: [{ $eq: ['$points', 3] }, 1, 0] },
            },
            predictions: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: 'users',
            localField: '_id',
            foreignField: '_id',
            as: 'user',
          },
        },
        { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            userId: { $toString: '$_id' },
            name: { $ifNull: ['$user.name', 'Fan'] },
            points: 1,
            exactCount: 1,
            closeCount: 1,
            predictions: 1,
          },
        },
        { $sort: { points: -1, exactCount: -1, name: 1 } },
      ]);
    },
  };
}

export function createPredictionService({
  repo = createMongoosePredictionRepo(),
  getMatchState = () => null,
  broadcast = () => {},
} = {}) {
  async function getWindow(matchId) {
    const state = getMatchState(matchId);
    if (!state) return null;
    return getOpenPredictionWindow(state);
  }

  async function submitPrediction({ matchId, userId, innings, over, bucket }) {
    const state = getMatchState(matchId);
    if (!state) {
      throw new PredictionError('Match not found', 404);
    }

    const { open, window } = checkWindowOpen(state, { innings, over });
    if (!open) {
      throw new PredictionError(
        window
          ? `Predictions locked. Only innings ${window.innings} over ${window.over} is open.`
          : 'Predictions are currently locked.',
        409
      );
    }

    try {
      const created = await repo.create({
        matchId,
        cycle: window.cycle,
        innings: window.innings,
        over: window.over,
        userId,
        bucket,
        status: 'open',
        points: null,
        actualRuns: null,
        actualBucket: null,
      });

      return {
        id: String(created._id),
        matchId: created.matchId,
        cycle: created.cycle,
        innings: created.innings,
        over: created.over,
        userId: String(created.userId),
        bucket: created.bucket,
        status: created.status,
        points: created.points,
      };
    } catch (err) {
      if (err?.code === 11000) {
        throw new PredictionError(
          'You have already predicted for this over.',
          409
        );
      }
      throw err;
    }
  }

  /**
   * Idempotently score all open predictions for { matchId, cycle, innings, over }.
   * Safe to call multiple times: already-scored or voided docs are untouched.
   */
  async function scoreOver({ matchId, cycle, innings, over, actualRuns }) {
    const openDocs = await repo.findOpenForOver({
      matchId,
      cycle,
      innings,
      over,
    });

    let modified = 0;
    const results = [];

    for (const doc of openDocs) {
      const scored = scorePrediction(doc.bucket, actualRuns);
      const changed = await repo.markScoredById(doc._id, scored);
      if (changed > 0) {
        modified += changed;
        results.push({
          userId: String(doc.userId),
          bucket: doc.bucket,
          ...scored,
        });
      }
    }

    if (modified > 0) {
      const leaderboard = await repo.getLeaderboard(matchId);
      broadcast(matchId, {
        type: 'leaderboard',
        leaderboard,
        scoredOver: { cycle, innings, over, actualRuns },
      });
    }

    return { modifiedCount: modified, results };
  }

  async function voidUnbowledOvers({ matchId, cycle, innings, fromOver }) {
    const modified = await repo.voidByFilter({
      matchId,
      cycle,
      innings,
      over: { $gte: fromOver },
    });
    return { modifiedCount: modified };
  }

  async function voidCycle({ matchId, cycle }) {
    const modified = await repo.voidByFilter({ matchId, cycle });
    return { modifiedCount: modified };
  }

  async function getLeaderboard(matchId) {
    const state = getMatchState(matchId);
    if (!state) {
      throw new PredictionError('Match not found', 404);
    }
    return repo.getLeaderboard(matchId);
  }

  async function getUserPredictions({ matchId, userId, limit = 30 }) {
    const state = getMatchState(matchId);
    if (!state) {
      throw new PredictionError('Match not found', 404);
    }
    if (typeof repo.findByUser !== 'function') return [];
    const docs = await repo.findByUser(matchId, userId, limit);
    return docs.map((d) => ({
      id: String(d._id ?? d.id),
      matchId: d.matchId,
      cycle: d.cycle,
      innings: d.innings,
      over: d.over,
      userId: String(d.userId),
      bucket: d.bucket,
      status: d.status,
      points: d.points ?? null,
      actualRuns: d.actualRuns ?? null,
      actualBucket: d.actualBucket ?? null,
      createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
    }));
  }

  return {
    getWindow,
    submitPrediction,
    scoreOver,
    voidUnbowledOvers,
    voidCycle,
    getLeaderboard,
    getUserPredictions,
  };
}
