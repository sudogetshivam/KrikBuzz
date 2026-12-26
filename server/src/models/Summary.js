import mongoose from 'mongoose';

const summarySchema = new mongoose.Schema(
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
    text: {
      type: String,
      required: true,
    },
    highlights: {
      type: [String],
      default: [],
    },
    source: {
      type: String,
      enum: ['ai', 'template'],
      required: true,
      default: 'template',
    },
  },
  {
    timestamps: true,
  }
);

summarySchema.index({ matchId: 1, cycle: 1, innings: 1 }, { unique: true });

export const Summary =
  mongoose.models.Summary || mongoose.model('Summary', summarySchema);
