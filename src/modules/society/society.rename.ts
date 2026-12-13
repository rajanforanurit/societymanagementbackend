import { ApiError } from '../../common/utils/apiError';
import { logger } from '../../common/utils/logger';
import { escapeRegex } from '../../common/utils/pagination';
import { withTransaction } from '../../common/utils/transaction';
import { realtime } from '../../realtime/socket';
import { writeAudit } from '../audit/audit.service';
import { Call } from '../calls/call.model';
import { CommunityPost } from '../community/community.model';
import { Complaint } from '../complaints/complaint.model';
import { Delivery } from '../delivery/delivery.model';
import { DomesticHelp } from '../domestic-help/domestic.model';
import { EmergencyAlert, EmergencyStaffMessage } from '../emergency/emergency.model';
import { MarketplaceListing } from '../marketplace/marketplace.model';
import { Invoice } from '../payments/payment.model';
import { Visitor, VisitorInvitation } from '../visitors/visitor.model';
import { expandTower, houseNames, summarize, TowerLayout } from './society.layout';
import { Flat, Society, Tower } from './society.model';

/**
 * Super Admin renames of towers, flats and villas.
 *
 * A rename replaces the old name everywhere: the unit itself, the society's layout
 * (so later layout edits still match), and every record that keeps a copy of the
 * label (visitors, deliveries, complaints, invoices, Daily Help assignments, posts, calls...).
 * Ids never change, so memberships, approvals and history stay linked.
 */

const sameName = (value: string) => ({ $regex: `^${escapeRegex(value)}$`, $options: 'i' });
const all = { includeDeleted: true };

export async function societyUnits(societyId: string) {
  const society: any = await Society.findById(societyId).select('name propertyType');
  if (!society) throw ApiError.notFound('Society not found');
  const [towers, flats]: [any[], any[]] = await Promise.all([
    Tower.find({ societyId }).select('name').sort({ name: 1 }).lean(),
    Flat.find({ societyId }).select('label towerId').sort({ label: 1 }).lean(),
  ]);
  const flatView = (f: any) => ({ id: String(f._id), label: f.label as string });
  const towerIds = new Set(towers.map((t) => String(t._id)));
  return {
    societyId,
    societyName: society.name as string,
    propertyType: society.propertyType as string | undefined,
    towers: towers.map((t) => ({ id: String(t._id), name: t.name as string, flats: flats.filter((f) => String(f.towerId) === String(t._id)).map(flatView) })),
    // Villas / houses of a Single Family property, and any unit without a tower.
    units: flats.filter((f) => !f.towerId || !towerIds.has(String(f.towerId))).map(flatView),
  };
}

function layoutWithRenamedFlat(details: any, type: string | undefined, from: string, to: string) {
  const next = { ...details };
  if (type === 'SINGLE_FAMILY' || (!details.towers?.length && details.singleFamily)) {
    const names = houseNames(details.singleFamily);
    if (names.includes(from)) next.singleFamily = { houses: names.map((h) => (h === from ? to : h)) };
    return next;
  }
  next.towers = (details.towers ?? []).map((t: TowerLayout & { _id?: unknown }) => {
    const labels = expandTower(t).map((u) => u.label);
    if (!labels.includes(from)) return t;
    // Generated (floor-based) towers become an explicit list so the new name sticks.
    return { name: t.name, flats: labels.map((l) => (l === from ? to : l)) };
  });
  return next;
}

/** Copies of the flat label kept on other records. */
async function propagateFlatLabel(societyId: string, flatId: string, from: string, to: string) {
  const byId = { societyId, flatId };
  const byLabel = { societyId, flatLabel: from };
  const results = await Promise.allSettled([
    Visitor.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    VisitorInvitation.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    Delivery.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    Complaint.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    Invoice.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    EmergencyAlert.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    MarketplaceListing.updateMany(byId, { $set: { flatLabel: to } }).setOptions(all),
    CommunityPost.updateMany(byLabel, { $set: { flatLabel: to } }).setOptions(all),
    EmergencyStaffMessage.updateMany(byLabel, { $set: { flatLabel: to } }).setOptions(all),
    DomesticHelp.updateMany({ societyId, 'flats.flatId': flatId }, { $set: { 'flats.$[f].flatLabel': to } }, { arrayFilters: [{ 'f.flatId': flatId }] } as any).setOptions(all),
    Call.updateMany({ societyId, callerRole: 'RESIDENT', callerLabel: from }, { $set: { callerLabel: to } }).setOptions(all),
    Call.updateMany({ societyId, calleeRole: 'RESIDENT', calleeLabel: from }, { $set: { calleeLabel: to } }).setOptions(all),
  ]);
  results.forEach((r) => r.status === 'rejected' && logger.warn('flat_rename_propagation_failed', { societyId, flatId, error: (r.reason as Error)?.message }));
}

export async function renameFlat(societyId: string, flatId: string, label: string, actorId: string) {
  const to = label.trim();
  const society: any = await Society.findById(societyId).select('propertyType propertyDetails');
  if (!society) throw ApiError.notFound('Society not found');
  const flat: any = await Flat.findOne({ _id: flatId, societyId });
  if (!flat) throw ApiError.notFound('Flat or villa not found');
  const from: string = flat.label;
  if (from === to) return { id: flatId, label: to };
  if (await Flat.exists({ societyId, _id: { $ne: flatId }, label: sameName(to) })) throw ApiError.conflict(`"${to}" is already used by another unit in this society`, 'UNIT_NAME_EXISTS');

  const details = society.propertyDetails?.toObject?.() ?? society.propertyDetails ?? {};
  const type = society.propertyType ?? (details.singleFamily ? 'SINGLE_FAMILY' : 'MULTIFAMILY');
  const layout = layoutWithRenamedFlat(details, type, from, to);
  await withTransaction(async (session) => {
    await Flat.updateOne({ _id: flatId, societyId }, { $set: { label: to, ...(flat.unitNumber === from ? { unitNumber: to } : {}), updatedBy: actorId } }, { session });
    await Society.updateOne({ _id: societyId }, { $set: { propertyDetails: { ...layout, ...summarize(layout, type) }, updatedBy: actorId } }, { session });
  });
  await propagateFlatLabel(societyId, flatId, from, to);
  await writeAudit({ actorId, actorRole: 'SUPER_ADMIN', societyId, action: 'SOCIETY_UNIT_RENAMED', entityType: 'Flat', entityId: flatId, before: { label: from }, after: { label: to } });
  realtime.toSociety(societyId, 'society:property-info-changed', { societyId, flatId, label: to });
  return { id: flatId, label: to };
}

export async function renameTower(societyId: string, towerId: string, name: string, actorId: string) {
  const to = name.trim();
  const society: any = await Society.findById(societyId).select('propertyDetails');
  if (!society) throw ApiError.notFound('Society not found');
  const tower: any = await Tower.findOne({ _id: towerId, societyId });
  if (!tower) throw ApiError.notFound('Tower not found');
  const from: string = tower.name;
  if (from === to) return { id: towerId, name: to };
  if (await Tower.exists({ societyId, _id: { $ne: towerId }, name: sameName(to) })) throw ApiError.conflict(`A tower named "${to}" already exists`, 'TOWER_NAME_EXISTS');

  const details = society.propertyDetails?.toObject?.() ?? society.propertyDetails ?? {};
  const towers = (details.towers ?? []).map((t: any) => (t.name === from ? { ...t, name: to } : t));
  await withTransaction(async (session) => {
    await Tower.updateOne({ _id: towerId, societyId }, { $set: { name: to, updatedBy: actorId } }, { session });
    await Society.updateOne({ _id: societyId }, { $set: { 'propertyDetails.towers': towers, updatedBy: actorId } }, { session });
  });
  await writeAudit({ actorId, actorRole: 'SUPER_ADMIN', societyId, action: 'SOCIETY_TOWER_RENAMED', entityType: 'Tower', entityId: towerId, before: { name: from }, after: { name: to } });
  realtime.toSociety(societyId, 'society:property-info-changed', { societyId, towerId, name: to });
  return { id: towerId, name: to };
}
