/**
 * Indian mobile numbers.
 *
 * New numbers are stored as exactly 10 digits ("9876543210"). Older records may
 * still hold "+919876543210", "919876543210" or "09876543210", so every lookup
 * and duplicate check matches all of those spellings of the same number.
 */
export const INDIAN_MOBILE = /^[6-9]\d{9}$/;
export const INDIAN_MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number';

/** The 10-digit form of a number in any of the stored spellings, or null. */
export function toIndianMobile(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let digits = raw.replace(/[\s\-()]/g, '');
  if (digits.startsWith('+91')) digits = digits.slice(3);
  else if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return INDIAN_MOBILE.test(digits) ? digits : null;
}

/** Every stored spelling of the same number, for lookups and duplicate checks. */
export function mobileVariants(raw: string): string[] {
  const plain = raw.replace(/[\s-]/g, '');
  const mobile = toIndianMobile(raw);
  if (!mobile) return [plain];
  return Array.from(new Set([mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`, plain]));
}

/** Mongo condition that matches any stored spelling of the number. */
export const mobileMatch = (raw: string) => ({ $in: mobileVariants(raw) });
