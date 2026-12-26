import mongoose from 'mongoose';

const wicketSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      enum: ['bowled', 'caught', 'lbw', 'stumped', 'runout'],
      required: true,
    },
    playerOut: { type: String, required: true },
  },
  { _id: false }
);

const commentarySchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    source: { type: String, enum: ['ai', 'template'], required: true },
  },
  { _id: false }
);

const ballSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      index: true,
    },
    seq: {
      type: Number,
      required: true,
      min: 1,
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
    ball: {
      type: Number,
      required: true,
      min: 1,
      max: 6,
    },
    battingTeam: { type: String, required: true },
    bowlingTeam: { type: String, required: true },
    batter: { type: String, required: true },
    nonStriker: { type: String, required: true },
    bowler: { type: String, required: true },
    runsBat: { type: Number, required: true, default: 0 },
    extras: { type: Number, required: true, default: 0 },
    extraType: {
      type: String,
      enum: ['wide', 'noball', 'bye', 'legbye', null],
      default: null,
    },
    wicket: {
      type: wicketSchema,
      default: null,
    },
    commentary: {
      type: commentarySchema,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
ballSchema.index({ matchId: 1, cycle: 1, seq: 1 });

export const Ball = mongoose.models.Ball || mongoose.model('Ball', ballSchema);
