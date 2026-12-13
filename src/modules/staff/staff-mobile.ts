import { ApiError } from '../../common/utils/apiError';
import { mobileMatch } from '../../common/utils/phone';
import { DomesticHelp } from '../domestic-help/domestic.model';
import { Staff } from './staff.model';

/**
 * One mobile number per person among a society's staff and Daily Help. Matches every
 * stored spelling of the number ("9876543210", "+919876543210", ...).
 */
export async function assertStaffMobileFree(societyId: string, mobile: string, exclude: { staffId?: string; helpId?: string } = {}) {
  const match = mobileMatch(mobile);
  const [staff, help] = await Promise.all([
    Staff.exists({ societyId, mobile: match, ...(exclude.staffId ? { _id: { $ne: exclude.staffId } } : {}) }),
    DomesticHelp.exists({ societyId, mobile: match, ...(exclude.helpId ? { _id: { $ne: exclude.helpId } } : {}) }),
  ]);
  if (staff) throw ApiError.conflict('This mobile number is already registered to a staff member', 'MOBILE_EXISTS');
  if (help) throw ApiError.conflict('This mobile number is already registered to a Daily Help', 'MOBILE_EXISTS');
}
