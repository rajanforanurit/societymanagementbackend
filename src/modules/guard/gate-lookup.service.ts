import { z } from 'zod';
import { mobile } from '../../common/validators/common';
import { mobileMatch, toIndianMobile } from '../../common/utils/phone';
import { ApiError } from '../../common/utils/apiError';
import { Delivery } from '../delivery/delivery.model';
import { File } from '../files/files.model';
import { Visitor } from '../visitors/visitor.model';

/**
 * Returning visitors and delivery people, found by phone number.
 *
 * The guard types the phone number first. When this society has seen the number
 * before, the form is filled from the most recent visit so the guard only checks
 * it, picks the property and sends it for approval. Nothing is sent or approved
 * here: these are read-only lookups.
 *
 * Visitor records follow the visitor retention policy (see visitorService.purgeExpired),
 * so a visitor last seen before that window is treated as new.
 */

export const gateLookupQuery = z.object({ mobile });

export const visitorLookupItem = z.object({
  found: z.boolean(),
  mobile: z.string(),
  name: z.string().optional(),
  visitorType: z.string().optional(),
  purpose: z.string().optional(),
  company: z.string().optional(),
  vehicleNumber: z.string().optional(),
  photoFileId: z.string().optional(),
  lastVisitAt: z.string().optional(),
  visits: z.number().int().optional(),
});

export const deliveryLookupItem = z.object({
  found: z.boolean(),
  mobile: z.string(),
  agentName: z.string().optional(),
  company: z.string().optional(),
  deliveryType: z.string().optional(),
  vehicleNumber: z.string().optional(),
  photoFileId: z.string().optional(),
  lastVisitAt: z.string().optional(),
  visits: z.number().int().optional(),
});

const tenDigits = (raw: string) => {
  const value = toIndianMobile(raw);
  if (!value) throw ApiError.badRequest('Enter a valid 10-digit mobile number', 'INVALID_MOBILE');
  return value;
};

/** The newest photo among the given records whose file still exists. */
async function livePhoto(societyId: string, records: { photoFileId?: unknown }[]) {
  for (const r of records) {
    if (r.photoFileId && (await File.exists({ _id: r.photoFileId, societyId }))) return String(r.photoFileId);
  }
  return undefined;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : undefined);

export async function lookupVisitor(societyId: string, raw: string) {
  const number = tenDigits(raw);
  const match = { societyId, mobile: mobileMatch(number) };
  const recent: any[] = await Visitor.find(match)
    .select('name visitorType purpose company vehicleNumber photoFileId isEmergencyEntry createdAt')
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();
  if (!recent.length) return { found: false, mobile: number };
  // An emergency entry (ambulance, police…) is not a useful template for a normal visit.
  const latest = recent.find((v) => !v.isEmergencyEntry) ?? recent[0];
  const latestWith = (field: string) => text(latest[field]) ?? text(recent.find((v) => text(v[field]))?.[field]);
  const visits = await Visitor.countDocuments(match);
  return {
    found: true,
    mobile: number,
    name: text(latest.name),
    visitorType: text(latest.visitorType),
    purpose: text(latest.purpose),
    company: text(latest.company),
    vehicleNumber: latestWith('vehicleNumber'),
    photoFileId: await livePhoto(societyId, recent),
    lastVisitAt: iso(recent[0].createdAt),
    visits,
  };
}

export async function lookupDelivery(societyId: string, raw: string) {
  const number = tenDigits(raw);
  const match = { societyId, agentMobile: mobileMatch(number) };
  const recent: any[] = await Delivery.find(match)
    .select('agentName company deliveryType vehicleNumber photoFileId createdAt')
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();
  if (!recent.length) return { found: false, mobile: number };
  const latest = recent[0];
  const visits = await Delivery.countDocuments(match);
  return {
    found: true,
    mobile: number,
    agentName: text(latest.agentName),
    company: text(latest.company),
    deliveryType: text(latest.deliveryType),
    vehicleNumber: text(latest.vehicleNumber) ?? text(recent.find((d) => text(d.vehicleNumber))?.vehicleNumber),
    photoFileId: await livePhoto(societyId, recent),
    lastVisitAt: iso(latest.createdAt),
    visits,
  };
}
