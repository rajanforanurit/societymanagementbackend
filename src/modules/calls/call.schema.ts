import { z } from 'zod';
import { entity } from '../../common/responses/schemas';
import { dateTime, listQuery, objectId } from '../../common/validators/common';
import { CALL_STATUSES } from './call.model';

export const startCallBody = z.object({ calleeId: objectId });
export const contactsQuery = z.object({ role: z.enum(['RESIDENT', 'GUARD', 'SOCIETY_ADMIN']).optional(), search: z.string().trim().min(1).max(60).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
export const historyQuery = listQuery.extend({ status: z.enum(CALL_STATUSES).optional() });
export const signalBody = z.object({ callId: objectId, type: z.enum(['offer', 'answer', 'candidate']), data: z.any() });
const signalIn = z.object({ type: z.enum(['offer', 'answer', 'candidate']), data: z.record(z.string(), z.any()) });
export const sendSignalsBody = z.object({ signals: z.array(signalIn).min(1).max(50) });
export const signalsQuery = z.object({ after: z.coerce.number().int().min(0).default(0) });
export const signalsItem = z.object({
  status: z.enum(CALL_STATUSES),
  endReason: z.string().optional(),
  signals: z.array(z.object({ seq: z.number().int(), type: z.enum(['offer', 'answer', 'candidate']), data: z.any() })),
});

export const contactItem = z.object({ userId: objectId, name: z.string(), role: z.enum(['RESIDENT', 'GUARD', 'SOCIETY_ADMIN']), label: z.string().optional(), avatarFileId: objectId.optional() });
export const staffContactItem = contactItem.extend({ id: objectId, userId: objectId.optional(), role: z.string(), roleLabel: z.string().optional(), phone: z.string().optional() });
export const callItem = entity({
  callerId: objectId,
  calleeId: objectId,
  callerRole: z.string(),
  calleeRole: z.string(),
  callerName: z.string().optional(),
  callerLabel: z.string().optional(),
  calleeName: z.string().optional(),
  calleeLabel: z.string().optional(),
  callerAvatarFileId: objectId.optional(),
  calleeAvatarFileId: objectId.optional(),
  status: z.enum(CALL_STATUSES),
  answeredAt: dateTime.optional(),
  endedAt: dateTime.optional(),
  endReason: z.string().optional(),
});
export const activeItem = callItem.extend({ isCaller: z.boolean(), ringSecondsLeft: z.number().int() });
/** GET /call-actions/:id and its POST actions. */
export const callActionItem = z.object({ id: objectId, status: z.enum(CALL_STATUSES) });
export const iceItem = z.object({ iceServers: z.array(z.object({ urls: z.array(z.string()), username: z.string().optional(), credential: z.string().optional() })), ringSeconds: z.number().int(), expiresInSeconds: z.number().int(), relayConfigured: z.boolean(), provider: z.enum(['cloudflare', 'coturn', 'static', 'stun-only']) });
