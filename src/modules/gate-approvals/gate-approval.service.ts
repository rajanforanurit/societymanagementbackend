import fs from 'fs';
import path from 'path';
import { ApiError } from '../../common/utils/apiError';
import { safeEqual } from '../../common/utils/crypto';
import { env } from '../../config/env';
import { writeAudit } from '../audit/audit.service';
import { User } from '../auth/auth.model';
import { deliveryService } from '../delivery/delivery.service';
import { Delivery } from '../delivery/delivery.model';
import { File } from '../files/files.model';
import { Resident } from '../resident/resident.model';
import { visitorService } from '../visitors/visitor.service';
import { Visitor } from '../visitors/visitor.model';
import { GateActionType, signGateAction } from './gate-approval.push';

export interface GateActionRef {
  type: GateActionType;
  id: string;
  u: string;
  exp: number;
  sig: string;
}

const uploadDir = path.resolve(env.UPLOAD_DIR);

function verify(ref: GateActionRef) {
  if (!Number.isFinite(ref.exp) || Date.now() > ref.exp) {
    throw ApiError.badRequest('This approval request has expired. Open the app to see its current status.', 'ACTION_EXPIRED');
  }
  if (!safeEqual(ref.sig, signGateAction(ref.type, ref.id, ref.u, ref.exp))) {
    throw ApiError.unauthorized('Invalid approval link', 'ACTION_INVALID');
  }
}

async function load(ref: GateActionRef) {
  const Model: any = ref.type === 'VISITOR' ? Visitor : Delivery;
  const doc: any = await Model.findById(ref.id).select('societyId flatId status photoFileId');
  if (!doc) throw ApiError.notFound(ref.type === 'VISITOR' ? 'Visitor not found' : 'Delivery not found');
  return doc;
}

export const gateActionService = {
  /** Approve / reject (/ leave-at-gate) from the native card or notification button. */
  async respond(body: GateActionRef & { decision: 'APPROVE' | 'REJECT' | 'LEAVE_AT_GATE'; reason?: string }) {
    verify(body);
    // "Send test alert": the signature proves the round trip; nothing to update.
    if (body.type === 'TEST') return { type: body.type, id: body.id, decision: body.decision, status: 'TEST_OK' };
    if (body.type === 'VISITOR' && body.decision === 'LEAVE_AT_GATE') {
      throw ApiError.badRequest('Leave at gate applies to deliveries only', 'INVALID_DECISION');
    }
    const doc = await load(body);
    const societyId = String(doc.societyId);

    if (!(await User.exists({ _id: body.u, isActive: true }))) throw ApiError.forbidden('Account is inactive', 'ACCOUNT_INACTIVE');
    const rows: any[] = await Resident.find({ userId: body.u, societyId, status: 'APPROVED' }).select('flatId permissions');
    const residents = rows.map((r) => ({
      flatId: String(r.flatId),
      permissions: r.permissions?.toObject ? r.permissions.toObject() : { ...(r.permissions ?? {}) },
    }));
    if (!residents.length) throw ApiError.forbidden('No approved residency in this society', 'NO_RESIDENCY');
    const actor = { societyId, userId: body.u, flatIds: residents.map((r) => r.flatId), residents };

    const result: any =
      body.type === 'VISITOR'
        ? await visitorService.respond(actor, body.id, { decision: body.decision, reason: body.reason })
        : await deliveryService.respond(actor, body.id, { decision: body.decision, reason: body.reason });

    await writeAudit({
      actorId: body.u,
      actorRole: 'RESIDENT',
      societyId,
      action: 'GATE_APPROVAL_ACTION',
      entityType: body.type === 'VISITOR' ? 'Visitor' : 'Delivery',
      entityId: body.id,
      metadata: { decision: body.decision, via: 'native-card' },
    } as any);

    return { type: body.type, id: body.id, decision: body.decision, status: result?.status };
  },

  /** Visitor / delivery-agent photo for the native card, authorised by the same signed link. */
  async photo(ref: GateActionRef) {
    verify(ref);
    if (ref.type === 'TEST') throw ApiError.notFound('No photo');
    const doc = await load(ref);
    if (!doc.photoFileId) throw ApiError.notFound('No photo');
    const file: any = await File.findOne({ _id: doc.photoFileId, societyId: doc.societyId }).select('+storageName');
    if (!file?.storageName) throw ApiError.notFound('No photo');
    if (!String(file.mimeType).startsWith('image/')) throw ApiError.notFound('No photo');
    const fullPath = path.join(uploadDir, file.storageName);
    if (!fs.existsSync(fullPath)) throw ApiError.notFound('No photo');
    return { fullPath, mimeType: String(file.mimeType) };
  },
};
