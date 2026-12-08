import { Types } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../common/utils/apiError';
import { oid } from '../../common/utils/objectId';
import { applyListFilters, ListQuery, paginate } from '../../common/utils/pagination';
import { Flat } from '../society/society.model';
import { DomesticHelp, guardMaidFilter } from './domestic.model';
import { adminMaidUpdateBody, staffMaidCreateBody } from './domestic.schema';
import { GateActor, maidRosterChanged, societyAttendanceClock, validateMaidPhoto } from './domestic.service';

type CreateMaid = z.infer<typeof staffMaidCreateBody>;
type UpdateMaid = z.infer<typeof adminMaidUpdateBody>;

const maidView = (maid: any) => ({
  id: String(maid._id),
  name: maid.name,
  photoFileId: maid.photoFileId ? String(maid.photoFileId) : undefined,
  workType: maid.workType ?? 'Domestic help',
  workingHours: maid.workingHours?.start ? { start: maid.workingHours.start, end: maid.workingHours.end } : undefined,
  status: maid.status,
  flats: maid.flats.map((flat: any) => ({ flatId: String(flat.flatId), flatLabel: flat.flatLabel ?? String(flat.flatId) })),
});

async function assignments(societyId: string, ids: string[]) {
  const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (!uniqueIds.length) return [];
  const flats = await Flat.find({ societyId, _id: { $in: uniqueIds } }).select('label').lean();
  if (flats.length !== uniqueIds.length) throw ApiError.badRequest('Select properties in this society', 'INVALID_MAID_PROPERTY');
  const since = new Date();
  return flats.map((flat) => ({ _id: new Types.ObjectId(), flatId: flat._id as Types.ObjectId, flatLabel: flat.label as string, since }));
}

export const maidService = {
  async list(societyId: string, query: ListQuery, guard: boolean) {
    const filters = guard ? guardMaidFilter : { helpType: 'MAID' };
    const [page, clock] = await Promise.all([
      paginate(DomesticHelp, applyListFilters({ societyId, ...filters }, query, ['name', 'workType']), query, { defaultSort: 'name', sortable: ['name'] }),
      societyAttendanceClock(societyId),
    ]);
    return { items: page.items.map(maidView), totalPages: page.meta.totalPages, today: clock.dateOf(new Date()) };
  },
  async properties(societyId: string) {
    const flats = await Flat.find({ societyId }).select('label').sort({ label: 1 }).lean();
    return flats.map((flat) => ({ flatId: String(flat._id), flatLabel: flat.label }));
  },
  async create(actor: GateActor, { flatIds, ...profile }: CreateMaid) {
    const { societyId, userId } = actor;
    const [, flats] = await Promise.all([validateMaidPhoto(actor, profile.photoFileId), assignments(societyId, flatIds)]);
    // The form reuses the uploaded photo ID if a save has to be retried.
    const key = { societyId, staffRegistrationPhotoId: profile.photoFileId };
    let maid;
    try {
      maid = await DomesticHelp.create({
        ...profile, ...key, registeredBy: userId, createdBy: userId, helpType: 'MAID',
        status: 'VERIFIED', verifiedBy: userId, verifiedAt: new Date(), flats,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      maid = await DomesticHelp.findOne(key);
      if (!maid) throw error;
    }
    maidRosterChanged(societyId);
    return maidView(maid);
  },
  async update(actor: GateActor, id: string, { properties, ...profile }: UpdateMaid, guard: boolean) {
    const { societyId, userId } = actor;
    const filter = { societyId, _id: id, ...(guard ? guardMaidFilter : { helpType: 'MAID' }) };
    if (profile.photoFileId) await validateMaidPhoto(actor, profile.photoFileId);
    const set: Record<string, unknown> = {
      ...Object.fromEntries(Object.entries(profile).map(([key, value]) => [key, { $literal: key === 'photoFileId' ? oid(value as string) : value }])),
      updatedBy: oid(userId),
    };
    if (profile.status === 'VERIFIED') {
      set.verifiedBy = oid(userId);
      set.verifiedAt = new Date();
    }
    if (properties && (properties.addFlatIds.length || properties.removeFlatIds.length)) {
      const added = await assignments(societyId, properties.addFlatIds);
      const removed = properties.removeFlatIds.map(oid);
      // Apply only the requested changes to the current array. Existing
      // assignment dates and salary details survive edits from either app.
      set.flats = {
        $concatArrays: [
          { $filter: { input: { $ifNull: ['$flats', []] }, as: 'flat', cond: { $not: [{ $in: ['$$flat.flatId', removed] }] } } },
          { $filter: { input: { $literal: added }, as: 'flat', cond: { $not: [{ $in: ['$$flat.flatId', { $ifNull: ['$flats.flatId', []] }] }] } } },
        ],
      };
    }
    const maid = await DomesticHelp.findOneAndUpdate(filter, [{ $set: set }], { new: true, updatePipeline: true });
    if (!maid) throw ApiError.notFound('Maid not found or unavailable');
    maidRosterChanged(societyId);
    return maidView(maid);
  },
};
