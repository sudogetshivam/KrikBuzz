import mongoose from 'mongoose';

const predictionSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      index: true,
    },
    cycle: {
      type: Number,
      required: true,
      min: 1,
    },
    innings: {
      type: Number,
      required: true,
      enum: [1, 2],
    },
    over: {
      type: Number,
      required: true,
      min: 1,
      max: 20,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    bucket: {
      type: String,
      required: true,
      enum: ['0-5', '6-10', '11+'],
    },
    status: {
      type: String,
      required: true,
      enum: ['open', 'scored', 'void'],
      default: 'open',
      index: true,
    },
    points: {
      type: Number,
      default: null,
    },
    actualRuns: {
      type: Number,
      default: null,
    },
    actualBucket: {
      type: String,
      enum: ['0-5', '6-10', '11+', null],
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

predictionSchema.index(
  { matchId: 1, cycle: 1, innings: 1, over: 1, userId: 1 },
  { unique: true }
);

export const Prediction =
  mongoose.models.Prediction || mongoose.model('Prediction', predictionSchema);
