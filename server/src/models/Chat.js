import mongoose from 'mongoose';

const chatSchema = new mongoose.Schema(
  {
    matchId: {
      type: String,
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    userName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

chatSchema.index({ matchId: 1, createdAt: -1 });

export function toPublicChat(doc) {
  return {
    id: String(doc._id),
    matchId: doc.matchId,
    userId: String(doc.userId),
    userName: doc.userName,
    text: doc.text,
    createdAt:
      doc.createdAt instanceof Date
        ? doc.createdAt.toISOString()
        : String(doc.createdAt || new Date().toISOString()),
  };
}

export const Chat = mongoose.models.Chat || mongoose.model('Chat', chatSchema);
