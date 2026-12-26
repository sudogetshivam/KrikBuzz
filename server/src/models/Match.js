import mongoose from 'mongoose';

const teamSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    shortName: { type: String, required: true },
    squad: { type: [String], required: true },
    bowlers: { type: [String], required: true },
  },
  { _id: false }
);

const matchSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    teams: {
      type: [teamSchema],
      required: true,
    },
    cycle: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    status: {
      type: String,
      enum: ['live', 'completed'],
      default: 'live',
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

export const Match = mongoose.models.Match || mongoose.model('Match', matchSchema);
