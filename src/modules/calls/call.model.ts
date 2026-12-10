import { Schema } from 'mongoose';
import { defineModel, makeSchema, ref, refReq } from '../../common/models/makeSchema';

export const CALL_STATUSES = ['RINGING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'MISSED', 'ENDED'] as const;

export const Call = defineModel(
  'Call',
  makeSchema(
    {
      callerId: refReq('User', { index: true }),
      calleeId: refReq('User', { index: true }),
      callerRole: { type: String, required: true },
      calleeRole: { type: String, required: true },
      callerName: String,
      callerLabel: String,
      calleeName: String,
      calleeLabel: String,
      /** Profile photos at the time of the call, for the call screens (GET /files/:id). */
      callerAvatarFileId: ref('File'),
      calleeAvatarFileId: ref('File'),
      status: { type: String, enum: CALL_STATUSES, default: 'RINGING', index: true },
      answeredAt: Date,
      endedAt: Date,
      endedBy: ref('User'),
      endReason: String,
      /**
       * WebRTC signaling log (offer / answer / ICE candidates), so a phone whose socket is
       * down can still fetch them with GET /calls/:id/signals. Cleared when the call ends.
       * (`kind`, not `type`: `type` is a reserved key in Mongoose schemas.)
       */
      signals: {
        type: [new Schema({ seq: Number, from: String, kind: String, data: Schema.Types.Mixed, at: Date }, { _id: false })],
        default: [],
        select: false,
      },
      signalSeq: { type: Number, default: 0 },
    },
    { audited: false, indexes: [[{ societyId: 1, status: 1, createdAt: -1 }], [{ societyId: 1, callerId: 1, createdAt: -1 }], [{ societyId: 1, calleeId: 1, createdAt: -1 }]] },
  ),
);
