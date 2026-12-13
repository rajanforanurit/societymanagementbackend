import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { ApiError } from '../../common/utils/apiError';
import { randomToken, sha256 } from '../../common/utils/crypto';
import { env } from '../../config/env';
import { AdminProfile } from '../admin/admin.model';
import { User } from '../auth/auth.model';
import { CommunityPost, Notice } from '../community/community.model';
import { DomesticHelp, guardMaidFilter } from '../domestic-help/domestic.model';
import { Delivery } from '../delivery/delivery.model';
import { Resident } from '../resident/resident.model';
import { Guard } from '../guard/guard.model';
import { Staff, Vendor } from '../staff/staff.model';
import { Flat } from '../society/society.model';
import { File } from './files.model';

const dir = path.resolve(env.UPLOAD_DIR);
fs.mkdirSync(dir, { recursive: true });

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLS = 'application/vnd.ms-excel';

/** Accepted MIME types and the extension they are stored with. */
export const ALLOWED: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  [XLS]: '.xls',
  [XLSX]: '.xlsx',
};

/** By extension, for clients that upload as application/octet-stream (common on Android). */
const BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  xls: XLS,
  xlsx: XLSX,
};

const ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-pdf': 'application/pdf',
  'application/excel': XLS,
  'application/x-excel': XLS,
  'application/x-msexcel': XLS,
};

/** The MIME type to store: the declared one when it is specific, otherwise from the extension. */
export function resolveMime(declared: string | undefined, originalName: string | undefined): string {
  const d = (declared ?? '').toLowerCase().split(';')[0].trim();
  const normalised = ALIASES[d] ?? d;
  if (ALLOWED[normalised]) return normalised;
  const ext = path.extname(originalName ?? '').replace('.', '').toLowerCase();
  return BY_EXTENSION[ext] ?? normalised;
}

const isZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isOle = (b: Buffer) => b.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1';
const isIsoBmff = (b: Buffer) => b.length > 12 && b.subarray(4, 8).toString() === 'ftyp';

const signatures: Record<string, (b: Buffer) => boolean> = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8,
  'image/png': (b) => b.subarray(0, 4).toString('hex') === '89504e47',
  'image/webp': (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP',
  'image/gif': (b) => b.subarray(0, 4).toString() === 'GIF8',
  'image/heic': isIsoBmff,
  'image/heif': isIsoBmff,
  'image/bmp': (b) => b.subarray(0, 2).toString() === 'BM',
  'application/pdf': (b) => b.subarray(0, 4).toString() === '%PDF',
  // .xls is an OLE compound file; .xlsx is a ZIP container (Office Open XML).
  [XLS]: isOle,
  [XLSX]: isZip,
};

export const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    file.mimetype = resolveMime(file.mimetype, file.originalname);
    return ALLOWED[file.mimetype]
      ? cb(null, true)
      : cb(ApiError.badRequest('Only images (JPG, PNG, WebP, GIF, HEIC), PDF and Excel (XLS, XLSX) files are allowed', 'UNSUPPORTED_FILE_TYPE') as any);
  },
}).single('file');

export async function saveFile(societyId: string, userId: string, file: Express.Multer.File | undefined, opts: { purpose: string; visibility: string }) {
  if (!file) throw ApiError.badRequest('A "file" field is required', 'FILE_REQUIRED');
  if (opts.purpose === 'DOMESTIC_HELP' && (opts.visibility !== 'PRIVATE' || !file.mimetype.startsWith('image/'))) {
    throw ApiError.badRequest('A Daily Help photo must be a private image', 'MAID_PHOTO_REQUIRED');
  }
  if (!signatures[file.mimetype]?.(file.buffer)) throw ApiError.badRequest('File content does not match its declared type', 'FILE_SIGNATURE_MISMATCH');
  const storageName = `${randomToken(16)}${ALLOWED[file.mimetype]}`;
  await fs.promises.writeFile(path.join(dir, storageName), file.buffer, { mode: 0o640 });
  const safeName = path.basename(file.originalname).replace(/[^\w.\- ]/g, '_').slice(0, 120);
  const [doc] = await File.create([{ societyId, uploadedBy: userId, createdBy: userId, originalName: safeName, mimeType: file.mimetype, size: file.size, storageName, checksum: sha256(file.buffer.toString('base64')), purpose: opts.purpose, visibility: opts.visibility }]);
  return doc;
}

async function isSocietyMember(societyId: string, userId: unknown) {
  if (await Resident.exists({ societyId, userId, status: 'APPROVED' })) return true;
  return Boolean(await AdminProfile.exists({ societyId, userId, status: 'ACTIVE' }));
}

async function findAvatarElsewhere(societyId: string, id: string) {
  const file: any = await File.findOne({ _id: id, purpose: 'PROFILE' }).select('+storageName').setOptions({ skipTenantCheck: true });
  if (!file) return null;
  if (!(await User.exists({ _id: file.uploadedBy, avatarFileId: file._id }))) return null;
  return (await isSocietyMember(societyId, file.uploadedBy)) ? file : null;
}

async function canSeePrivate(societyId: string, userId: string, file: any, isAdmin: boolean, residentFlatIds: string[], guardMaidAccess: boolean, guardDeliveryAccess: boolean, guardStaffAccess: boolean) {
  if (isAdmin || String(file.uploadedBy) === userId) return true;
  if (file.purpose === 'PROFILE') return true;
  if (file.purpose === 'DOMESTIC_HELP') {
    if (guardMaidAccess) return Boolean(await DomesticHelp.exists({ societyId, photoFileId: file._id, ...guardMaidFilter }));
    if (!residentFlatIds.length) return false;
    return Boolean(await DomesticHelp.exists({ societyId, helpType: 'MAID', photoFileId: file._id, 'flats.flatId': { $in: residentFlatIds } }));
  }
  // Guards see the optional photos of staff, vendors and other guards in their call directory.
  if (file.purpose === 'STAFF' && guardStaffAccess) {
    const photoOf = { societyId, photoFileId: file._id };
    const [staff, vendor, guard] = await Promise.all([Staff.exists(photoOf), Vendor.exists(photoOf), Guard.exists(photoOf)]);
    return Boolean(staff || vendor || guard);
  }
  if (file.purpose === 'VISITOR' && (guardDeliveryAccess || residentFlatIds.length)) {
    return Boolean(await Delivery.exists({
      societyId,
      photoFileId: file._id,
      ...(guardDeliveryAccess ? {} : { flatId: { $in: residentFlatIds } }),
    }));
  }
  if (await CommunityPost.exists({ societyId, $or: [{ images: file._id }, { attachments: file._id }], status: { $in: ['APPROVED', 'PUBLISHED'] } })) return true;
  return noticeAttachmentVisible(societyId, file._id, residentFlatIds);
}

/**
 * A file attached to a PUBLISHED notice is visible to the members that notice targets:
 * everyone for a society-wide notice, otherwise residents of the targeted flats / towers.
 */
async function noticeAttachmentVisible(societyId: string, fileId: unknown, residentFlatIds: string[]) {
  const notices: any[] = await Notice.find({ societyId, attachments: fileId, status: 'PUBLISHED' }).select('audience').limit(20).lean();
  if (!notices.length) return false;
  if (notices.some((n) => n.audience?.all !== false)) return true;
  if (!residentFlatIds.length) return false;
  const mine = new Set(residentFlatIds.map(String));
  if (notices.some((n) => (n.audience?.flatIds ?? []).some((f: unknown) => mine.has(String(f))))) return true;
  const flats: any[] = await Flat.find({ societyId, _id: { $in: residentFlatIds } }).select('towerId').lean();
  const towers = new Set(flats.map((f) => String(f.towerId)).filter((t) => t !== 'undefined'));
  return notices.some((n) => (n.audience?.towerIds ?? []).some((t: unknown) => towers.has(String(t))));
}

export async function resolveFile(societyId: string, userId: string, id: string, isAdmin: boolean, residentFlatIds: string[] = [], guardMaidAccess = false, guardDeliveryAccess = false, guardStaffAccess = false) {
  const file: any = (await File.findOne({ _id: id, societyId }).select('+storageName')) ?? (await findAvatarElsewhere(societyId, id));
  if (!file) throw ApiError.notFound('File not found');
  if (file.visibility === 'PRIVATE' && !(await canSeePrivate(societyId, userId, file, isAdmin, residentFlatIds, guardMaidAccess, guardDeliveryAccess, guardStaffAccess))) throw ApiError.forbidden('You cannot access this file', 'FILE_FORBIDDEN');
  return { file, fullPath: path.join(dir, file.storageName) };
}

export async function purgeFile(id: string) {
  const file: any = await File.findOne({ _id: id }).select('+storageName');
  if (!file) return;
  await fs.promises.rm(path.join(dir, file.storageName), { force: true });
  await file.deleteOne();
}
