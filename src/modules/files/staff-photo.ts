import { ApiError } from '../../common/utils/apiError';
import { File } from './files.model';

/**
 * Staff, guard, vendor and Daily Help photos are optional. When one is sent it must be an
 * image uploaded to the same society.
 */
export async function assertStaffPhoto(societyId: string, photoFileId: string) {
  const photo = await File.exists({ _id: photoFileId, societyId, mimeType: { $regex: /^image\// } });
  if (!photo) throw ApiError.badRequest('Upload a valid photo', 'STAFF_PHOTO_INVALID');
}
