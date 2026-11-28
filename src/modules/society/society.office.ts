import { Request, Response } from 'express';
import { z } from 'zod';
import { ProfileStatus, UserType } from '../../common/constants/enums';
import { ModuleRouter } from '../../common/openapi/router';
import { ok } from '../../common/responses/respond';
import { ApiError } from '../../common/utils/apiError';
import { objectId } from '../../common/validators/common';
import { AdminProfile } from '../admin/admin.model';
import { User } from '../auth/auth.model';
import { Guard } from '../guard/guard.model';
import { Gate, Society } from './society.model';

/**
 * Society office contacts for residents.
 *
 * Lets the resident app show "Call society admin" (and the guards on the gates) on the
 * Community tab without the resident ever typing or saving a number: the app reads the
 * active society's administrators from here and hands the number to the phone dialer.
 * Only staff numbers of the resident's own (active) society are returned.
 */
export const societyOfficeRouter = new ModuleRouter('/api/v1/user/society-office', {
  tag: 'Resident - Society office',
  tagDescription: 'Contact the society administration and gate security of my active society',
  roles: [UserType.RESIDENT],
  societyScoped: true,
});

const adminItem = z.object({
  userId: objectId,
  name: z.string(),
  designation: z.string(),
  phone: z.string().optional(),
  email: z.string().optional(),
  isPrimary: z.boolean(),
});
const guardItem = z.object({ userId: objectId, name: z.string(), gate: z.string().optional(), shift: z.string().optional(), phone: z.string().optional() });
const officeItem = z.object({
  societyId: objectId,
  societyName: z.string(),
  officePhone: z.string().optional(),
  emergencyPhone: z.string().optional(),
  email: z.string().optional(),
  admins: z.array(adminItem),
  guards: z.array(guardItem),
});

const PRIMARY = 'Primary Administrator';
const clean = (v?: string | null) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

societyOfficeRouter.add({
  method: 'get',
  path: '/',
  summary: 'Society admins and gate guards I can call',
  description:
    'Active administrators of my active society (primary administrator first) with their mobile numbers, the society office / emergency lines, and the active guards with their gate. The app dials these directly, so residents never need to save a number.',
  response: officeItem,
  errors: [404],
  handler: async (req: Request, res: Response) => {
    const societyId = req.auth.societyId!;
    const society: any = await Society.findOne({ _id: societyId }).select('name contact').lean();
    if (!society) throw ApiError.notFound('Society not found');

    const [profiles, guards]: [any[], any[]] = await Promise.all([
      AdminProfile.find({ societyId, status: ProfileStatus.ACTIVE }).select('userId designation createdAt').sort({ createdAt: 1 }).limit(50).lean(),
      Guard.find({ societyId, status: ProfileStatus.ACTIVE }).select('userId gateId shift').limit(50).lean(),
    ]);

    const userIds = [...profiles.map((p) => p.userId), ...guards.map((g) => g.userId)];
    const users: any[] = userIds.length ? await User.find({ _id: { $in: userIds }, isActive: true }).select('name mobile email').lean() : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const gateIds = guards.map((g) => g.gateId).filter(Boolean);
    const gates: any[] = gateIds.length ? await Gate.find({ societyId, _id: { $in: gateIds } }).select('name').lean() : [];
    const gateName = new Map(gates.map((g) => [String(g._id), g.name as string]));

    const admins = profiles
      .filter((p) => byId.has(String(p.userId)))
      .map((p) => {
        const u = byId.get(String(p.userId));
        return {
          userId: String(p.userId),
          name: u.name as string,
          designation: clean(p.designation) ?? 'Society admin',
          phone: clean(u.mobile),
          email: clean(u.email),
          isPrimary: p.designation === PRIMARY,
        };
      })
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

    const guardRows = guards
      .filter((g) => byId.has(String(g.userId)))
      .map((g) => {
        const u = byId.get(String(g.userId));
        return { userId: String(g.userId), name: u.name as string, gate: g.gateId ? gateName.get(String(g.gateId)) : undefined, shift: clean(g.shift), phone: clean(u.mobile) };
      })
      .sort((a, b) => (a.gate ?? '').localeCompare(b.gate ?? '') || a.name.localeCompare(b.name));

    ok(res, {
      societyId,
      societyName: society.name,
      officePhone: clean(society.contact?.phone),
      emergencyPhone: clean(society.contact?.emergencyPhone),
      email: clean(society.contact?.email),
      admins,
      guards: guardRows,
    });
  },
});
