import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/society_management?replicaSet=rs0'),
    ENABLE_TRANSACTIONS: bool.default(true),
    JWT_ACCESS_SECRET: z.string().min(16),
    JWT_REFRESH_SECRET: z.string().min(16),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(30),
    IMPERSONATION_MAX_MINUTES: z.coerce.number().int().default(60),
    OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(6),
    OTP_TTL_MINUTES: z.coerce.number().int().default(5),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().default(5),
    OTP_RESEND_SECONDS: z.coerce.number().int().default(30),
    EXPOSE_DEV_OTP: bool.default(false),
    BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
    CORS_ORIGINS: z.string().default('*'),
    UPLOAD_DIR: z.string().default('uploads'),
    MAX_UPLOAD_MB: z.coerce.number().default(10),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().default(900000),
    RATE_LIMIT_MAX: z.coerce.number().int().default(1000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().default(40),
    PAYMENT_GATEWAY: z.enum(['mock']).default('mock'),
    PAYMENT_WEBHOOK_SECRET: z.string().min(8).default('dev-payment-secret'),
    SCHEDULER_ENABLED: bool.default(true),
    SUPER_ADMIN_NAME: z.string().default('Platform Owner'),
    SUPER_ADMIN_EMAIL: z.string().default('superadmin@example.com'),
    SUPER_ADMIN_MOBILE: z.string().default('+919999999999'),
    SUPER_ADMIN_PASSWORD: z.string().default('ChangeMe@123'),
    ENFORCE_ADMIN_PASSWORD_CHANGE: bool.default(false),
    EMERGENCY_DEDUPE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
    CALL_RING_SECONDS: z.coerce.number().int().min(15).max(120).default(45),
    STUN_URLS: z.string().default('stun:stun.l.google.com:19302'),
    TURN_URLS: z.string().default(''),
    TURN_SECRET: z.string().default(''),
    // Static TURN credentials, for managed TURN providers (Metered, ExpressTURN, Twilio,
    // Cloudflare...) that hand out a fixed username / password instead of a shared secret.
    // Used only when TURN_SECRET is empty.
    TURN_USERNAME: z.string().default(''),
    TURN_PASSWORD: z.string().default(''),
    // Cloudflare Realtime TURN (dashboard: Realtime > TURN Server > Create TURN key).
    // When both are set they take priority over TURN_URLS / TURN_SECRET.
    CLOUDFLARE_TURN_KEY_ID: z.string().trim().default(''),
    CLOUDFLARE_TURN_API_TOKEN: z.string().trim().default(''),
    TURN_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
    FCM_PROJECT_ID: z.string().default(''),
    FCM_CLIENT_EMAIL: z.string().default(''),
    FCM_PRIVATE_KEY: z.string().default(''),
    FCM_SERVICE_ACCOUNT_JSON: z.string().default(''),
    APNS_TEAM_ID: z.string().default(''),
    APNS_KEY_ID: z.string().default(''),
    APNS_PRIVATE_KEY: z.string().default(''),
    APNS_BUNDLE_ID: z.string().default('com.habitoliving.habito'),
    // iOS bundle ids of the three apps, for VoIP (incoming call) pushes: the APNs topic is
    // "<bundle id>.voip" and must match the app the callee uses. Empty = APNS_BUNDLE_ID.
    APNS_BUNDLE_ID_RESIDENT: z.string().trim().default(''),
    APNS_BUNDLE_ID_GUARD: z.string().trim().default(''),
    APNS_BUNDLE_ID_ADMIN: z.string().trim().default(''),
    APNS_USE_SANDBOX: bool.default(true),
    PUSH_STRICT: bool.default(false),
    // Public origin of this API. The resident app's native Approve / Reject buttons
    // call `${PUBLIC_BASE_URL}/api/v1/gate-actions/...` straight from the lock screen.
    PUBLIC_BASE_URL: z
      .string()
      .url()
      .default('https://habitolivingbackend-ayetfeh5gth9aaap.centralindia-01.azurewebsites.net')
      .transform((v) => v.replace(/\/+$/, '')),
    // How long a signed Approve / Reject link inside an approval push stays valid.
    GATE_ACTION_TTL_MINUTES: z.coerce.number().int().min(2).max(240).default(30),
  })
  .superRefine((v, ctx) => {
    const addIssue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });

    if (v.NODE_ENV !== 'production') return;

    if (v.EXPOSE_DEV_OTP) {
      addIssue('EXPOSE_DEV_OTP', 'EXPOSE_DEV_OTP must be false in production');
    }
    if (v.PAYMENT_WEBHOOK_SECRET === 'dev-payment-secret') {
      addIssue('PAYMENT_WEBHOOK_SECRET', 'PAYMENT_WEBHOOK_SECRET must be set in production');
    }
    if (v.SUPER_ADMIN_PASSWORD === 'ChangeMe@123') {
      addIssue('SUPER_ADMIN_PASSWORD', 'SUPER_ADMIN_PASSWORD must be changed in production');
    }
    if (v.SUPER_ADMIN_EMAIL === 'superadmin@example.com') {
      addIssue('SUPER_ADMIN_EMAIL', 'SUPER_ADMIN_EMAIL must be set in production');
    }
    if (v.CORS_ORIGINS === '*') {
      addIssue('CORS_ORIGINS', 'CORS_ORIGINS must list allowed origins in production');
    }
    if (v.MONGODB_URI.includes('127.0.0.1') || v.MONGODB_URI.includes('localhost')) {
      addIssue('MONGODB_URI', 'MONGODB_URI must not point to localhost in production');
    }
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  process.stderr.write(`Invalid environment configuration:\n${JSON.stringify(parsed.error.issues, null, 2)}\n`);
  process.exit(1);
}

/** Why FCM is not usable (shown on GET /health and logged at start-up). Empty when fine. */
export let fcmConfigProblem = '';

const fcmFromServiceAccount = (() => {
  const raw = parsed.data.FCM_SERVICE_ACCOUNT_JSON.trim();
  if (!raw) return null;
  // Accept the downloaded JSON as-is, or base64 of it (safer to paste into Azure).
  const candidates = [raw];
  if (!raw.startsWith('{')) {
    try {
      candidates.push(Buffer.from(raw, 'base64').toString('utf8').trim());
    } catch {
      /* not base64 */
    }
  }
  for (const text of candidates) {
    try {
      const json = JSON.parse(text);
      if (json.project_id && json.client_email && json.private_key) {
        return {
          projectId: String(json.project_id),
          clientEmail: String(json.client_email),
          privateKey: String(json.private_key),
        };
      }
      fcmConfigProblem = 'FCM_SERVICE_ACCOUNT_JSON is JSON but lacks project_id / client_email / private_key (use Firebase → Project settings → Service accounts → Generate new private key).';
      return null;
    } catch {
      /* try next */
    }
  }
  fcmConfigProblem = 'FCM_SERVICE_ACCOUNT_JSON is set but is not valid JSON (or base64 of JSON). Re-paste the whole downloaded file content.';
  return null;
})();

const fcm = {
  projectId: fcmFromServiceAccount?.projectId ?? parsed.data.FCM_PROJECT_ID,
  clientEmail: fcmFromServiceAccount?.clientEmail ?? parsed.data.FCM_CLIENT_EMAIL,
  privateKey: (fcmFromServiceAccount?.privateKey ?? parsed.data.FCM_PRIVATE_KEY).replace(/\\n/g, '\n'),
};

const apns = {
  teamId: parsed.data.APNS_TEAM_ID,
  keyId: parsed.data.APNS_KEY_ID,
  privateKey: parsed.data.APNS_PRIVATE_KEY.replace(/\\n/g, '\n'),
  bundleId: parsed.data.APNS_BUNDLE_ID,
  useSandbox: parsed.data.APNS_USE_SANDBOX,
  /** Bundle id of the app each role uses (VoIP topics). */
  appBundleIds: {
    RESIDENT: parsed.data.APNS_BUNDLE_ID_RESIDENT || parsed.data.APNS_BUNDLE_ID,
    GUARD: parsed.data.APNS_BUNDLE_ID_GUARD || parsed.data.APNS_BUNDLE_ID,
    SOCIETY_ADMIN: parsed.data.APNS_BUNDLE_ID_ADMIN || parsed.data.APNS_BUNDLE_ID,
  } as Record<string, string>,
};

export const pushConfig = {
  fcm,
  apns,
  fcmEnabled: Boolean(fcm.projectId && fcm.clientEmail && fcm.privateKey),
  apnsEnabled: Boolean(apns.teamId && apns.keyId && apns.privateKey),
  iosVia: (apns.teamId && apns.keyId && apns.privateKey ? 'apns' : 'fcm') as 'apns' | 'fcm',
  strict: parsed.data.PUSH_STRICT,
};

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  corsOrigins: parsed.data.CORS_ORIGINS === '*' ? '*' : parsed.data.CORS_ORIGINS.split(',').map((s) => s.trim()),
};
