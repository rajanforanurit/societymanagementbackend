import { hmac, safeEqual } from '../../common/utils/crypto';
import { env } from '../../config/env';

/**
 * Call-scoped token, sent to the callee's phones inside the incoming-call push (`callToken`).
 *
 * The phone sends it back as the `X-Call-Token` header to /api/v1/call-actions/:id, so a call
 * can be checked or declined from the lock screen while the app is closed, even after the
 * app's 15-minute access token has expired. It only works for that one call and that callee,
 * and only until the longest a call can last.
 */
const LIFETIME_MS = () => env.CALL_RING_SECONDS * 1000 + 2 * 3600 * 1000 + 5 * 60 * 1000;

const sign = (callId: string, calleeId: string, exp: number) => hmac(`call-action|${callId}|${calleeId}|${exp}`);

export function signCallToken(callId: string, calleeId: string): string {
  const exp = Date.now() + LIFETIME_MS();
  return `${exp}.${sign(callId, calleeId, exp)}`;
}

export function verifyCallToken(token: string | undefined, callId: string, calleeId: string): boolean {
  if (!token) return false;
  const [expRaw, sig] = token.split('.');
  const exp = Number(expRaw);
  if (!sig || !Number.isSafeInteger(exp) || Date.now() > exp) return false;
  return safeEqual(sig, sign(callId, calleeId, exp));
}
