import { NotificationType } from '../../common/constants/enums';
import { hmac } from '../../common/utils/crypto';
import { logger } from '../../common/utils/logger';
import { env } from '../../config/env';
import { realtime } from '../../realtime/socket';
import { notifyUsers, residentUserIdsOfFlat } from '../notifications/notify.service';
import { sendPushToUsers } from '../notifications/push.service';

/**
 * Real-time resident approval requests for visitors and deliveries at the gate.
 *
 * Every resident of the flat who may approve gets their OWN push, carrying a
 * short-lived signed action token. The phone's native code uses that token to
 * call POST /api/v1/gate-actions/respond straight from the floating card, the
 * lock screen or the notification buttons, so the app never has to open and
 * never needs a (15-minute) login token.
 */

export type GateApprovalType = 'VISITOR' | 'DELIVERY';

const CATEGORY: Record<GateApprovalType, string> = {
  VISITOR: 'GATE_APPROVAL_VISITOR',
  DELIVERY: 'GATE_APPROVAL_DELIVERY',
};

const ARRIVED_EVENT: Record<GateApprovalType, string> = { VISITOR: 'visitor:arrived', DELIVERY: 'delivery:arrived' };
const DECISION_EVENT: Record<GateApprovalType, string> = { VISITOR: 'visitor:decision', DELIVERY: 'delivery:decision' };

/** Socket events the resident app listens to for the in-app card. */
export const GateEvents = {
  request: 'gate:approval-request',
  resolved: 'gate:approval-resolved',
} as const;

/** HMAC bound to type + entity + resident + expiry. Never stored, never reused for anything else. */
export const signGateAction = (type: GateApprovalType, id: string, userId: string, exp: number) =>
  hmac(`gate-action:v1:${type}:${id}:${userId}:${exp}`).slice(0, 48);

const fmtType = (s?: string) => (s ? s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '');

export interface GateApprovalRequest {
  societyId: string;
  flatId: string;
  type: GateApprovalType;
  entity: any;
  title: string;
  body: string;
}

/** Card fields shared by every recipient (no secrets in here: this also goes to the inbox). */
function cardFields(type: GateApprovalType, e: any): Record<string, string> {
  const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  const id = String(e._id);
  if (type === 'VISITOR') {
    return {
      approvalType: type,
      entityId: id,
      visitorId: id,
      name: str(e.name ?? 'Visitor'),
      subtitle: fmtType(e.visitorType) + (e.company ? ` · ${e.company}` : ''),
      purpose: str(e.purpose ?? ''),
      mobile: str(e.mobile ?? ''),
      vehicleNumber: str(e.vehicleNumber ?? ''),
      flatLabel: str(e.flatLabel ?? ''),
      requestedAt: new Date(e.requestedAt ?? e.createdAt ?? Date.now()).toISOString(),
      hasPhoto: e.photoFileId ? 'true' : 'false',
      decisions: 'APPROVE,REJECT',
    };
  }
  return {
    approvalType: type,
    entityId: id,
    deliveryId: id,
    name: str(e.company ?? 'Delivery'),
    subtitle: `${fmtType(e.deliveryType) || 'Parcel'} delivery · ${e.agentName ?? 'Agent'}`,
    purpose: str(e.note ?? ''),
    mobile: str(e.agentMobile ?? ''),
    vehicleNumber: '',
    flatLabel: str(e.flatLabel ?? ''),
    requestedAt: new Date(e.createdAt ?? Date.now()).toISOString(),
    hasPhoto: e.photoFileId ? 'true' : 'false',
    decisions: 'APPROVE,LEAVE_AT_GATE,REJECT',
  };
}

/** Per-resident payload: card fields + signed action URLs. */
function signedPayload(type: GateApprovalType, card: Record<string, string>, userId: string, exp: number, title: string, body: string) {
  const id = card.entityId;
  const sig = signGateAction(type, id, userId, exp);
  const q = new URLSearchParams({ type, id, u: userId, exp: String(exp), sig }).toString();
  return {
    kind: type === 'VISITOR' ? 'VISITOR_APPROVAL' : 'DELIVERY_APPROVAL',
    ...card,
    requiresApproval: 'true',
    title,
    body,
    u: userId,
    exp: String(exp),
    sig,
    expiresAt: new Date(exp).toISOString(),
    actionUrl: `${env.PUBLIC_BASE_URL}/api/v1/gate-actions/respond`,
    photoUrl: card.hasPhoto === 'true' ? `${env.PUBLIC_BASE_URL}/api/v1/gate-actions/photo?${q}` : '',
    route: type === 'VISITOR' ? 'visitors' : 'deliveries',
  };
}

/** Send (or re-send) an approval request to every resident of the flat who may approve. */
export async function requestGateApproval(p: GateApprovalRequest) {
  const userIds = await residentUserIdsOfFlat(p.societyId, p.flatId, 'canApproveVisitors');
  if (!userIds.length) return;

  const card = cardFields(p.type, p.entity);
  const inboxData = { ...card, kind: p.type === 'VISITOR' ? 'VISITOR_APPROVAL' : 'DELIVERY_APPROVAL', requiresApproval: true, route: card.approvalType === 'VISITOR' ? 'visitors' : 'deliveries' };

  // Inbox entry + the existing visitor:arrived / delivery:arrived events (lists refresh on these).
  await notifyUsers({
    societyId: p.societyId,
    userIds,
    type: p.type === 'VISITOR' ? NotificationType.VISITOR : NotificationType.DELIVERY,
    title: p.title,
    body: p.body,
    data: inboxData,
    event: ARRIVED_EVENT[p.type],
    skipPush: true,
  });
  realtime.toFlat(p.flatId, ARRIVED_EVENT[p.type], { title: p.title, body: p.body, ...inboxData });

  const exp = Date.now() + env.GATE_ACTION_TTL_MINUTES * 60_000;
  await Promise.all(
    userIds.map(async (uid) => {
      const data = signedPayload(p.type, card, uid, exp, p.title, p.body);
      realtime.toUser(uid, GateEvents.request, data);
      try {
        await sendPushToUsers([uid], {
          title: p.title,
          body: p.body,
          data,
          urgent: true,
          ttlSeconds: 300,
          approval: { category: CATEGORY[p.type], threadId: `gate-${card.entityId}` },
        });
      } catch (err) {
        logger.warn('gate_approval_push_failed', { error: (err as Error).message });
      }
    }),
  );
}

/**
 * Close the card on every phone of the flat: someone decided, the guard denied,
 * or the request timed out.
 */
export async function resolveGateApproval(societyId: string, flatId: string, type: GateApprovalType, entityId: string, decision: string) {
  try {
    const userIds = await residentUserIdsOfFlat(societyId, flatId);
    const data = { kind: 'GATE_APPROVAL_RESOLVED', approvalType: type, entityId, decision };
    userIds.forEach((uid) => realtime.toUser(uid, GateEvents.resolved, data));
    realtime.toFlat(flatId, DECISION_EVENT[type], { ...data, visitorId: type === 'VISITOR' ? entityId : undefined, deliveryId: type === 'DELIVERY' ? entityId : undefined });
    if (userIds.length) {
      await sendPushToUsers(userIds, { title: 'Request handled', body: decision, data, silent: true, ttlSeconds: 300 });
    }
  } catch (err) {
    logger.warn('gate_approval_resolve_failed', { error: (err as Error).message });
  }
}
