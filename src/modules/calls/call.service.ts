import { NotificationType, ProfileStatus, ResidentStatus, UserType } from '../../common/constants/enums';
import { ApiError } from '../../common/utils/apiError';
import { logger } from '../../common/utils/logger';
import { escapeRegex, applyListFilters, paginate } from '../../common/utils/pagination';
import { env } from '../../config/env';
import { realtime, registerCallSignalHandler } from '../../realtime/socket';
import { AdminProfile } from '../admin/admin.model';
import { User } from '../auth/auth.model';
import { DomesticHelp, helpTypeLabel, ServiceProvider } from '../domestic-help/domestic.model';
import { Guard } from '../guard/guard.model';
import { notifyUsers } from '../notifications/notify.service';
import { type CallEndKind, sendCallEndedPush, sendIncomingCallPush } from '../notifications/push.service';
import { Resident } from '../resident/resident.model';
import { Flat, Gate } from '../society/society.model';
import { Staff, Vendor } from '../staff/staff.model';
import { Call } from './call.model';
import { signCallToken, verifyCallToken } from './call-token';

type Role = 'RESIDENT' | 'GUARD' | 'SOCIETY_ADMIN';
export interface Caller {
  societyId: string;
  userId: string;
  role: Role;
  flatIds: string[];
  gateId?: string;
}

const ALLOWED: Record<Role, Role[]> = {
  RESIDENT: ['GUARD', 'SOCIETY_ADMIN'],
  GUARD: ['SOCIETY_ADMIN', 'GUARD', 'RESIDENT'],
  SOCIETY_ADMIN: ['RESIDENT', 'GUARD'],
};
const MAX_CALL_MS = 2 * 3600 * 1000;
/** Signals one call may store (an audio call needs an offer, an answer and ~10-40 candidates). */
const MAX_SIGNALS = 400;
const MAX_SIGNAL_CHARS = 32000;
const ringMs = () => env.CALL_RING_SECONDS * 1000;
const ids = (c: any) => [String(c.callerId), String(c.calleeId)];

// ICE servers (Cloudflare / coturn / static TURN) live in ice.service.ts.
export { iceServers } from './ice.service';

/**
 * Android channel of the old incoming-call notification. Calls now ring through the phone's
 * own call screen (data-only push); this is only used for the iOS alert fallback.
 */
export const CALL_CHANNEL = 'habito_calls_v1';

const idOrUndefined = (v: unknown) => (v ? String(v) : undefined);

/** Stops the ringing on the callee's closed Android phones (no socket there). */
function pushCallEnded(calleeId: unknown, callId: string, kind: CallEndKind) {
  sendCallEndedPush([String(calleeId)], callId, kind).catch((err) =>
    logger.warn('call_end_push_failed', { callId, error: (err as Error)?.message ?? String(err) }),
  );
}

/** "Missed call" in the callee's inbox, with a push: for a call that timed out or was cancelled. */
async function notifyMissed(call: any) {
  await notifyUsers({
    societyId: String(call.societyId),
    userIds: [call.calleeId],
    type: NotificationType.CALL,
    title: 'Missed call',
    body: `${call.callerName ?? 'Someone'} called you`,
    data: { callId: String(call._id), kind: 'missed_call', route: 'calls' },
  });
}

async function membership(societyId: string, userId: string, role: Role): Promise<{ label?: string } | null> {
  if (role === 'GUARD') {
    const g: any = await Guard.findOne({ societyId, userId, status: ProfileStatus.ACTIVE });
    if (!g) return null;
    const gate: any = await Gate.findOne({ _id: g.gateId, societyId }).select('name');
    return { label: gate?.name };
  }
  if (role === 'SOCIETY_ADMIN') {
    const a: any = await AdminProfile.findOne({ societyId, userId, status: ProfileStatus.ACTIVE });
    return a ? { label: a.designation ?? 'Society admin' } : null;
  }
  const r: any = await Resident.findOne({ societyId, userId, status: ResidentStatus.APPROVED });
  if (!r) return null;
  const f: any = await Flat.findOne({ _id: r.flatId, societyId }).select('label');
  return { label: f?.label };
}

export const callService = {
  async contacts(c: Caller, q: { role?: Role; search?: string; limit: number }) {
    const want = ALLOWED[c.role].filter((r) => !q.role || r === q.role);
    const out: { userId: string; name: string; role: Role; label?: string; avatarFileId?: string }[] = [];
    const rx = q.search ? new RegExp(escapeRegex(q.search), 'i') : undefined;
    const name = async (uids: unknown[]) => {
      const found: any[] = await User.find({ _id: { $in: uids }, isActive: true, ...(rx ? { name: rx } : {}) }).select('name avatarFileId');
      found.forEach((u) => avatars.set(String(u._id), idOrUndefined(u.avatarFileId)));
      return new Map(found.map((u) => [String(u._id), u.name as string]));
    };
    const avatars = new Map<string, string | undefined>();

    if (want.includes('SOCIETY_ADMIN')) {
      const rows: any[] = await AdminProfile.find({ societyId: c.societyId, status: ProfileStatus.ACTIVE }).limit(100);
      const names = await name(rows.map((r) => r.userId));
      rows.forEach((r) => names.has(String(r.userId)) && String(r.userId) !== c.userId && out.push({ userId: String(r.userId), name: names.get(String(r.userId))!, role: 'SOCIETY_ADMIN', label: r.designation ?? 'Society admin' }));
    }
    if (want.includes('GUARD')) {
      const rows: any[] = await Guard.find({ societyId: c.societyId, status: ProfileStatus.ACTIVE }).limit(100);
      const names = await name(rows.map((r) => r.userId));
      const gates: any[] = await Gate.find({ societyId: c.societyId, _id: { $in: rows.map((r) => r.gateId) } }).select('name');
      const gateName = new Map(gates.map((g) => [String(g._id), g.name]));
      rows.forEach((r) => names.has(String(r.userId)) && String(r.userId) !== c.userId && out.push({ userId: String(r.userId), name: names.get(String(r.userId))!, role: 'GUARD', label: gateName.get(String(r.gateId)) }));
    }
    if (want.includes('RESIDENT')) {
      const rows: any[] = await Resident.find({ societyId: c.societyId, status: ResidentStatus.APPROVED, residentType: { $ne: 'FAMILY_MEMBER' } }).limit(500);
      const names = await name(rows.map((r) => r.userId));
      const flats: any[] = await Flat.find({ societyId: c.societyId, _id: { $in: rows.map((r) => r.flatId) } }).select('label');
      const label = new Map(flats.map((f) => [String(f._id), f.label]));
      const seen = new Set<string>();
      rows.forEach((r) => {
        const uid = String(r.userId);
        if (!names.has(uid) || uid === c.userId || seen.has(uid)) return;
        seen.add(uid);
        out.push({ userId: uid, name: names.get(uid)!, role: 'RESIDENT', label: label.get(String(r.flatId)) });
      });
    }
    return out
      .map((o) => ({ ...o, avatarFileId: avatars.get(o.userId) }))
      .sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name))
      .slice(0, q.limit);
  },

  async guardStaff(c: Caller, q: { search?: string; limit: number }) {
    const filter = {
      societyId: c.societyId,
      ...(q.search ? { name: new RegExp(escapeRegex(q.search), 'i') } : {}),
    };
    const projections = 'name mobile photoFileId staffType helpType workType category contactPerson';
    const [admins, guards, staff, helpers, providers, vendors] = await Promise.all([
      callService.contacts(c, { ...q, role: 'SOCIETY_ADMIN' }),
      callService.contacts(c, { ...q, role: 'GUARD' }),
      Staff.find({ ...filter, status: 'ACTIVE' }).sort({ name: 1 }).limit(q.limit).select(projections).lean(),
      DomesticHelp.find({
        ...filter,
        $or: [{ status: 'VERIFIED' }, { helpType: 'MAID', status: 'PENDING_VERIFICATION', allowPendingGateAttendance: true }],
      }).sort({ name: 1 }).limit(q.limit).select(projections).lean(),
      ServiceProvider.find({ ...filter, status: 'ACTIVE' }).sort({ name: 1 }).limit(q.limit).select(projections).lean(),
      Vendor.find({ ...filter, status: 'ACTIVE' }).sort({ name: 1 }).limit(q.limit).select(projections).lean(),
    ]);
    const entry = (record: any, role: string, label?: string, roleLabel?: string) => ({
      id: String(record._id),
      name: record.name as string,
      role,
      roleLabel,
      label,
      phone: record.mobile as string | undefined,
      avatarFileId: idOrUndefined(record.photoFileId),
    });
    return [
      ...[...admins, ...guards].map((account) => ({ ...account, id: account.userId })),
      ...staff.map((record) => entry(record, record.staffType ?? 'STAFF')),
      // helpType stays MAID; roleLabel shows it as "Daily Help".
      ...helpers.map((record) => entry(record, record.helpType ?? 'DOMESTIC_HELP', record.workType, helpTypeLabel(record.helpType))),
      ...providers.map((record) => entry(record, 'SERVICE_PROVIDER', record.category)),
      ...vendors.map((record) => entry(record, 'VENDOR', record.contactPerson ?? record.category)),
    ].sort((a, b) => a.name.localeCompare(b.name)).slice(0, q.limit);
  },

  async start(c: Caller, calleeId: string) {
    if (calleeId === c.userId) throw ApiError.badRequest('You cannot call yourself', 'CALL_SELF');
    const callee: any = await User.findById(calleeId).select('name userType isActive avatarFileId');
    if (!callee || !callee.isActive || !ALLOWED[c.role].includes(callee.userType)) throw ApiError.forbidden('You cannot call this person', 'CALL_NOT_ALLOWED');
    const calleeMember = await membership(c.societyId, calleeId, callee.userType);
    if (!calleeMember) throw ApiError.forbidden('You cannot call this person', 'CALL_NOT_ALLOWED');
    const callerMember = await membership(c.societyId, c.userId, c.role);
    const me: any = await User.findById(c.userId).select('name avatarFileId');

    const now = Date.now();
    const busy = await Call.exists({
      societyId: c.societyId,
      $and: [
        { $or: [{ callerId: { $in: [c.userId, calleeId] } }, { calleeId: { $in: [c.userId, calleeId] } }] },
        { $or: [{ status: 'RINGING', createdAt: { $gte: new Date(now - ringMs() - 10000) } }, { status: 'ACCEPTED', answeredAt: { $gte: new Date(now - MAX_CALL_MS) } }] },
      ],
    });
    if (busy) throw ApiError.conflict('You or the other person is already on a call', 'CALL_BUSY');

    const call: any = await Call.create({
      societyId: c.societyId,
      callerId: c.userId,
      calleeId,
      callerRole: c.role,
      calleeRole: callee.userType,
      callerName: me?.name,
      callerLabel: callerMember?.label,
      calleeName: callee.name,
      calleeLabel: calleeMember.label,
      callerAvatarFileId: me?.avatarFileId,
      calleeAvatarFileId: callee.avatarFileId,
    });
    const callId = String(call._id);
    const callerAvatarFileId = idOrUndefined(me?.avatarFileId);
    const payload = { callId, callerId: c.userId, callerName: me?.name, callerRole: c.role, callerLabel: callerMember?.label, callerAvatarFileId, societyId: c.societyId, ringSeconds: env.CALL_RING_SECONDS };
    realtime.toUser(calleeId, 'call:incoming', payload);
    // Push so the phone rings like a phone call when the app is in the background or closed
    // (Android: data-only push -> the phone's call screen; iOS: VoIP push -> CallKit). No inbox
    // entry: a missed call gets one; an answered call should not leave a notification.
    sendIncomingCallPush(
      calleeId,
      callee.userType,
      { ...payload, callerName: me?.name ?? 'Someone', callToken: signCallToken(callId, calleeId) },
      {
        title: `Incoming call from ${me?.name ?? 'someone'}`,
        body: callerMember?.label ? `${c.role === 'RESIDENT' ? 'Flat' : c.role === 'GUARD' ? 'Gate' : ''} ${callerMember.label}`.trim() : 'Tap to answer',
        channelId: CALL_CHANNEL,
      },
    ).catch((err) => logger.warn('call_push_failed', { callId, error: (err as Error)?.message ?? String(err) }));
    setTimeout(() => void callService.expireOne(callId), ringMs() + 1000).unref();
    return call;
  },

  /**
   * My live call, if any: one ringing me (or rung by me) inside the ring window, or one in
   * progress. The apps call this when they start or come back to the foreground, so an
   * incoming call whose socket event was missed (app closed, phone asleep) still shows.
   */
  async active(c: { societyId: string; userId: string }) {
    const now = Date.now();
    const call: any = await Call.findOne({
      societyId: c.societyId,
      $and: [
        { $or: [{ callerId: c.userId }, { calleeId: c.userId }] },
        { $or: [{ status: 'RINGING', createdAt: { $gte: new Date(now - ringMs()) } }, { status: 'ACCEPTED', answeredAt: { $gte: new Date(now - MAX_CALL_MS) } }] },
      ],
    }).sort({ createdAt: -1 });
    if (!call) return null;
    const j = call.toJSON();
    const ageMs = now - new Date(call.createdAt).getTime();
    return { ...j, isCaller: String(call.callerId) === c.userId, ringSecondsLeft: Math.max(0, Math.round((ringMs() - ageMs) / 1000)) };
  },

  async load(c: { societyId: string; userId: string }, id: string) {
    const call: any = await Call.findOne({ _id: id, societyId: c.societyId, $or: [{ callerId: c.userId }, { calleeId: c.userId }] });
    if (!call) throw ApiError.notFound('Call not found');
    return call;
  },

  async transition(c: { societyId: string; userId: string }, id: string, to: 'ACCEPTED' | 'REJECTED' | 'CANCELLED' | 'ENDED'): Promise<any> {
    const call = await callService.load(c, id);
    const isCaller = String(call.callerId) === c.userId;
    const from = call.status;
    if (to === 'ACCEPTED' || to === 'REJECTED') {
      if (isCaller) throw ApiError.forbidden('Only the person being called can do this', 'CALL_FORBIDDEN');
      if (from !== 'RINGING') throw ApiError.conflict('This call is no longer ringing', 'CALL_NOT_RINGING');
    }
    if (to === 'CANCELLED' && (!isCaller || from !== 'RINGING')) throw ApiError.conflict('Only the caller can cancel a ringing call', 'CALL_NOT_RINGING');
    if (to === 'ENDED' && from !== 'ACCEPTED') {
      if (from === 'RINGING') return callService.transition(c, id, isCaller ? 'CANCELLED' : 'REJECTED');
      return call;
    }
    const set: Record<string, unknown> = { status: to };
    if (to === 'ACCEPTED') set.answeredAt = new Date();
    else Object.assign(set, { endedAt: new Date(), endedBy: c.userId, endReason: to.toLowerCase(), signals: [] });
    const updated: any = await Call.findOneAndUpdate({ _id: id, societyId: c.societyId, status: from }, { $set: set }, { new: true });
    if (!updated) return callService.load(c, id);
    const evt = { ACCEPTED: 'call:accepted', REJECTED: 'call:rejected', CANCELLED: 'call:cancelled', ENDED: 'call:ended' }[to];
    ids(updated).forEach((uid) => realtime.toUser(uid, evt, { callId: id, status: to, byUserId: c.userId }));
    if (from === 'RINGING') {
      // The call stopped ringing: stop it on the callee's other / closed phones too.
      const kind: CallEndKind = to === 'ACCEPTED' ? 'call_answered' : to === 'REJECTED' ? 'call_rejected' : 'call_cancelled';
      pushCallEnded(updated.calleeId, id, kind);
      // Like a phone: a call the caller gave up on is a missed call for the callee.
      if (to === 'CANCELLED') void notifyMissed(updated);
    }
    return updated;
  },

  async expireOne(id: string) {
    const call: any = await Call.findOneAndUpdate({ _id: id, status: 'RINGING', createdAt: { $lt: new Date(Date.now() - ringMs()) } }, { $set: { status: 'MISSED', endedAt: new Date(), endReason: 'no_answer', signals: [] } }, { new: true }).setOptions({ skipTenantCheck: true });
    if (!call) return;
    ids(call).forEach((uid) => realtime.toUser(uid, 'call:missed', { callId: id, status: 'MISSED' }));
    pushCallEnded(call.calleeId, id, 'call_missed');
    await notifyMissed(call);
  },

  /**
   * The call, authorised by the call token from the incoming-call push instead of a login
   * (see call-token.ts). Used by /api/v1/call-actions from the callee's lock screen.
   */
  async loadByToken(id: string, token: string | undefined) {
    const call: any = await Call.findOne({ _id: id });
    if (!call || !verifyCallToken(token, id, String(call.calleeId))) {
      throw ApiError.unauthorized('This call link is not valid any more', 'CALL_TOKEN_INVALID');
    }
    return call;
  },

  async statusByToken(id: string, token: string | undefined) {
    const call: any = await callService.loadByToken(id, token);
    return { id, status: call.status as string };
  },

  /** Decline (or end) as the callee. A call that already moved on is not an error. */
  async actByToken(id: string, token: string | undefined, to: 'REJECTED' | 'ENDED') {
    const call: any = await callService.loadByToken(id, token);
    const callee = { societyId: String(call.societyId), userId: String(call.calleeId) };
    try {
      const updated: any = await callService.transition(callee, id, to);
      return { id, status: updated.status as string };
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const latest: any = await callService.load(callee, id);
        return { id, status: latest.status as string };
      }
      throw err;
    }
  },

  async sweep() {
    const ringing: any[] = await Call.find({ status: 'RINGING', createdAt: { $lt: new Date(Date.now() - ringMs()) } }).setOptions({ skipTenantCheck: true }).select('_id').limit(200);
    for (const r of ringing) await callService.expireOne(String(r._id));
    await Call.updateMany({ status: 'ACCEPTED', answeredAt: { $lt: new Date(Date.now() - MAX_CALL_MS) } }, { $set: { status: 'ENDED', endedAt: new Date(), endReason: 'timeout', signals: [] } }).setOptions({ skipTenantCheck: true });
  },

  async history(c: { societyId: string; userId: string }, q: any) {
    const f: Record<string, unknown> = { societyId: c.societyId, $or: [{ callerId: c.userId }, { calleeId: c.userId }] };
    if (q.status) f.status = q.status;
    return paginate(Call, applyListFilters(f, q), q, { sortable: ['createdAt'] });
  },

  /**
   * Stores one WebRTC signal on the call (numbered with seq) and pushes it to the other
   * person over Socket.IO. The other phone also fetches it with GET /calls/:id/signals, so
   * the call connects even when either socket is down or on another server instance.
   */
  async relaySignal(c: { societyId: string; userId: string }, input: { callId: string; type: string; data: unknown }) {
    if (!['offer', 'answer', 'candidate'].includes(input.type)) return false;
    if (JSON.stringify(input.data ?? null).length > MAX_SIGNAL_CHARS) return false;
    const call: any = await Call.findOneAndUpdate(
      { _id: input.callId, societyId: c.societyId, status: { $in: ['RINGING', 'ACCEPTED'] }, $or: [{ callerId: c.userId }, { calleeId: c.userId }], signalSeq: { $lt: MAX_SIGNALS } },
      { $inc: { signalSeq: 1 } },
      { new: true },
    ).select('callerId calleeId signalSeq');
    if (!call) return false;
    const seq = Number(call.signalSeq);
    await Call.updateOne({ _id: call._id, societyId: c.societyId }, { $push: { signals: { seq, from: c.userId, kind: input.type, data: input.data, at: new Date() } } });
    const other = String(call.callerId) === c.userId ? String(call.calleeId) : String(call.callerId);
    realtime.toUser(other, 'call:signal', { callId: input.callId, type: input.type, data: input.data, fromUserId: c.userId, seq });
    return true;
  },

  async sendSignals(c: { societyId: string; userId: string }, id: string, signals: { type: string; data: unknown }[]) {
    let accepted = 0;
    for (const sig of signals) {
      if (await callService.relaySignal(c, { callId: id, type: sig.type, data: sig.data })) accepted++;
    }
    if (!accepted && signals.length) {
      const call: any = await callService.load(c, id);
      throw ApiError.conflict(`This call is ${String(call.status).toLowerCase()}`, 'CALL_NOT_ACTIVE');
    }
    return { accepted };
  },

  /** Call status and the other person's signals with seq greater than [after]. */
  async signalsSince(c: { societyId: string; userId: string }, id: string, after: number) {
    const call: any = await Call.findOne({ _id: id, societyId: c.societyId, $or: [{ callerId: c.userId }, { calleeId: c.userId }] }).select('+signals');
    if (!call) throw ApiError.notFound('Call not found');
    const signals = (call.signals ?? [])
      .filter((x: any) => Number(x.seq) > after && String(x.from) !== c.userId)
      .sort((x: any, y: any) => Number(x.seq) - Number(y.seq))
      .map((x: any) => ({ seq: Number(x.seq), type: x.kind, data: x.data }));
    return { status: call.status, endReason: call.endReason, signals };
  },
};

registerCallSignalHandler((c, i) => callService.relaySignal(c, i));
