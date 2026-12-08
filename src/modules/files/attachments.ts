import { ApiError } from '../../common/utils/apiError';
import { File } from './files.model';

/** What the apps need to draw an attachment chip and open the file (GET /api/v1/files/:id). */
export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** IMAGE | PDF | SPREADSHEET | FILE, so the apps can pick an icon without parsing MIME types. */
  kind: 'IMAGE' | 'PDF' | 'SPREADSHEET' | 'FILE';
}

export const attachmentKind = (mimeType: string): AttachmentMeta['kind'] => {
  if (mimeType.startsWith('image/')) return 'IMAGE';
  if (mimeType === 'application/pdf') return 'PDF';
  if (mimeType === 'application/vnd.ms-excel' || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'SPREADSHEET';
  return 'FILE';
};

const uniq = (ids: unknown[] | undefined) => [...new Set((ids ?? []).filter(Boolean).map(String))];

/** Metadata for the given file ids of one society, keyed by id. Unknown ids are skipped. */
export async function describeFiles(societyId: string, ids: unknown[]): Promise<Map<string, AttachmentMeta>> {
  const list = uniq(ids);
  if (!list.length) return new Map();
  const files: any[] = await File.find({ _id: { $in: list }, societyId }).select('originalName mimeType size').lean();
  return new Map(
    files.map((f) => [
      String(f._id),
      { id: String(f._id), name: String(f.originalName), mimeType: String(f.mimeType), size: Number(f.size ?? 0), kind: attachmentKind(String(f.mimeType)) },
    ]),
  );
}

/**
 * Adds `attachmentFiles` (metadata, in the stored order), `attachmentCount` and `hasAttachments`
 * to plain documents that hold file ids in [field]. `hasAttachments` drives the pin icon.
 */
export async function withAttachmentMeta<T extends Record<string, any>>(societyId: string, docs: T[], field = 'attachments') {
  const plain = docs.map((d: any) => (d?.toJSON ? d.toJSON() : { ...d }));
  const meta = await describeFiles(
    societyId,
    plain.flatMap((d) => d[field] ?? []),
  );
  return plain.map((d) => {
    const ids = uniq(d[field]);
    const files = ids.map((id) => meta.get(id)).filter((m): m is AttachmentMeta => Boolean(m));
    return { ...d, [field]: ids, attachmentFiles: files, attachmentCount: files.length, hasAttachments: files.length > 0 };
  });
}

/**
 * Checks that every id is a file of this society (and, with [uploadedBy], uploaded by that
 * user). Ids in [alreadyAttached] are accepted as they are, so an admin can edit a notice
 * another admin attached files to. Throws 400 FILE_NOT_FOUND otherwise.
 */
export async function claimAttachments(societyId: string, ids: unknown[] | undefined, opts: { uploadedBy?: string; alreadyAttached?: unknown[] } = {}) {
  const wanted = uniq(ids);
  if (!wanted.length) return wanted;
  const keep = new Set(uniq(opts.alreadyAttached));
  const fresh = wanted.filter((id) => !keep.has(id));
  if (fresh.length) {
    const found = await File.countDocuments({ _id: { $in: fresh }, societyId, ...(opts.uploadedBy ? { uploadedBy: opts.uploadedBy } : {}) });
    if (found !== fresh.length) throw ApiError.badRequest('One or more attachments could not be found. Please upload them again.', 'FILE_NOT_FOUND');
  }
  return wanted;
}
