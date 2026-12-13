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

// ------------------------------------------------------------------ layout saves

type RenamePair = { from: string; to: string };
export type LayoutRenames = { towers?: RenamePair[]; units?: RenamePair[] };

const changed = (pairs: RenamePair[] = []) => pairs.map((p) => ({ from: p.from.trim(), to: p.to.trim() })).filter((p) => p.from && p.to && p.from !== p.to);

/**
 * Renames an older client did not spell out, read from the layout by position.
 *
 * The layout editor keeps rows in place: house N is still row N after its name is
 * edited, and tower N is still tower N. A row whose old name is gone from the new
 * layout and whose new name was not there before is a rename, not a removal.
 */
function inferRenames(type: string, previous: any, next: any): LayoutRenames {
  const pairs = (before: string[], after: string[]) => {
    const was = new Set(before.map((n) => n.toLowerCase()));
    const now = new Set(after.map((n) => n.toLowerCase()));
    const out: RenamePair[] = [];
    for (let i = 0; i < Math.min(before.length, after.length); i++) {
      const from = before[i];
      const to = after[i];
      if (from !== to && !now.has(from.toLowerCase()) && !was.has(to.toLowerCase())) out.push({ from, to });
    }
    return out;
  };
  if (type === 'SINGLE_FAMILY') return { units: pairs(houseNames(previous?.singleFamily), houseNames(next?.singleFamily)) };
  return { towers: pairs((previous?.towers ?? []).map((t: any) => t.name), (next?.towers ?? []).map((t: any) => t.name)) };
}

/**
 * Checks the renames sent with a layout save and returns them with an
 * old-label -> new-label map for the shrink check. Nothing is written yet.
 */
export async function planLayoutRenames(societyId: string, type: string, previous: any, next: any, explicit?: LayoutRenames) {
  const source = explicit ?? inferRenames(type, previous, next);
  const towers = changed(source.towers);
  const units = changed(source.units);

  const [towerDocs, flatDocs]: [any[], any[]] = await Promise.all([
    towers.length ? Tower.find({ societyId }).select('name').lean() : Promise.resolve([]),
    units.length ? Flat.find({ societyId }).select('label').lean() : Promise.resolve([]),
  ]);

  const check = (pairs: RenamePair[], existing: string[], noun: string) => {
    const names = new Set(existing);
    const leaving = new Set(pairs.map((p) => p.from.toLowerCase()));
    const staying = new Set(existing.filter((n) => !leaving.has(n.toLowerCase())).map((n) => n.toLowerCase()));
    const targets = new Set<string>();
    const kept = pairs.filter((p) => names.has(p.from));
    for (const p of kept) {
      const key = p.to.toLowerCase();
      if (staying.has(key) || targets.has(key)) throw ApiError.conflict(`Cannot rename ${p.from} to "${p.to}": that ${noun} name is already used`, 'UNIT_NAME_EXISTS');
      targets.add(key);
    }
    return kept;
  };

  const towerPlan = check(towers, towerDocs.map((t) => t.name), 'tower');
  const unitPlan = check(units, flatDocs.map((f) => f.label), 'unit');
  // Two units trading names would collide halfway through; ask for it in two saves.
  const froms = new Set(unitPlan.map((p) => p.from.toLowerCase()));
  const swap = unitPlan.find((p) => froms.has(p.to.toLowerCase()));
  if (swap) throw ApiError.conflict(`"${swap.to}" is itself being renamed. Save one of these renames first, then the other.`, 'UNIT_RENAME_SWAP');
  const tFroms = new Set(towerPlan.map((p) => p.from.toLowerCase()));
  const tSwap = towerPlan.find((p) => tFroms.has(p.to.toLowerCase()));
  if (tSwap) throw ApiError.conflict(`Tower "${tSwap.to}" is itself being renamed. Save one of these renames first, then the other.`, 'TOWER_RENAME_SWAP');

  return { towers: towerPlan, units: unitPlan, unitMap: new Map(unitPlan.map((p) => [p.from, p.to])) };
}

/** Applies planned renames. Ids never change, so residents, history and links stay intact. */
export async function applyLayoutRenames(societyId: string, plan: { towers: RenamePair[]; units: RenamePair[] }, actorId: string) {
  for (const r of plan.towers) {
    const tower: any = await Tower.findOne({ societyId, name: r.from }).select('_id');
    if (tower) await renameTower(societyId, String(tower._id), r.to, actorId);
  }
  for (const r of plan.units) {
    const flat: any = await Flat.findOne({ societyId, label: r.from }).select('_id');
    if (flat) await renameFlat(societyId, String(flat._id), r.to, actorId);
  }
}
