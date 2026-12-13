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
    /** Online checkout for residents. Off: no paid features are offered, so the pay endpoints refuse. */
    ONLINE_PAYMENTS_ENABLED: bool.default(false),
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
    // The three apps live in three different Firebase projects (habitolivingai,
    // habitolivinggaurd, habitolivingadmin). An FCM token can only be sent to with a
    // service account of the project that issued it, so each app needs its own key.
    // Paste each project's downloaded service-account JSON (or base64 of it).
    FCM_SERVICE_ACCOUNT_JSON_RESIDENT: z.string().default(''),
    FCM_SERVICE_ACCOUNT_JSON_GUARD: z.string().default(''),
    FCM_SERVICE_ACCOUNT_JSON_ADMIN: z.string().default(''),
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

/** Which of the three apps a Firebase project / push token belongs to. */
export type PushApp = 'RESIDENT' | 'GUARD' | 'ADMIN';
export const PUSH_APPS: readonly PushApp[] = ['RESIDENT', 'GUARD', 'ADMIN'];

/** The app each user role signs in to. */
export const pushAppForRole = (role: string | undefined | null): PushApp | undefined =>
  role === 'RESIDENT' ? 'RESIDENT' : role === 'GUARD' ? 'GUARD' : role === 'SOCIETY_ADMIN' ? 'ADMIN' : undefined;

export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

const fcmProblems: string[] = [];

/** Reads one service-account variable: the downloaded JSON as-is, or base64 of it. */
function parseServiceAccount(varName: string, rawValue: string): FcmCredentials | null {
  const raw = rawValue.trim();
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
          privateKey: String(json.private_key).replace(/\\n/g, '\n'),
        };
      }
      fcmProblems.push(`${varName} is JSON but lacks project_id / client_email / private_key (use Firebase → Project settings → Service accounts → Generate new private key).`);
      return null;
    } catch {
      /* try next */
    }
  }
  fcmProblems.push(`${varName} is set but is not valid JSON (or base64 of JSON). Re-paste the whole downloaded file content.`);
  return null;
}

const fcmDefaultFromJson = parseServiceAccount('FCM_SERVICE_ACCOUNT_JSON', parsed.data.FCM_SERVICE_ACCOUNT_JSON);
const fcmDefault: FcmCredentials | null =
  fcmDefaultFromJson ??
  (parsed.data.FCM_PROJECT_ID && parsed.data.FCM_CLIENT_EMAIL && parsed.data.FCM_PRIVATE_KEY
    ? {
        projectId: parsed.data.FCM_PROJECT_ID,
        clientEmail: parsed.data.FCM_CLIENT_EMAIL,
        privateKey: parsed.data.FCM_PRIVATE_KEY.replace(/\\n/g, '\n'),
      }
    : null);

/** Service account per app (an app without its own falls back to the default one). */
const fcmPerApp: Record<PushApp, FcmCredentials | null> = {
  RESIDENT: parseServiceAccount('FCM_SERVICE_ACCOUNT_JSON_RESIDENT', parsed.data.FCM_SERVICE_ACCOUNT_JSON_RESIDENT),
  GUARD: parseServiceAccount('FCM_SERVICE_ACCOUNT_JSON_GUARD', parsed.data.FCM_SERVICE_ACCOUNT_JSON_GUARD),
  ADMIN: parseServiceAccount('FCM_SERVICE_ACCOUNT_JSON_ADMIN', parsed.data.FCM_SERVICE_ACCOUNT_JSON_ADMIN),
};

/** Every distinct Firebase project the backend can send through, with the apps it serves. */
const fcmProjects: (FcmCredentials & { apps: PushApp[] })[] = [];
for (const app of PUSH_APPS) {
  const creds = fcmPerApp[app];
  if (!creds) continue;
  const existing = fcmProjects.find((p) => p.projectId === creds.projectId);
  if (existing) existing.apps.push(app);
  else fcmProjects.push({ ...creds, apps: [app] });
}
if (fcmDefault && !fcmProjects.some((p) => p.projectId === fcmDefault.projectId)) {
  fcmProjects.push({ ...fcmDefault, apps: [] });
}
fcmConfigProblem = fcmProblems.join(' ');

/**
 * Not an error (all three apps may have been moved into one Firebase project), but the usual
 * reason calls only ring while the app is open: shown on GET /health.
 */
const appsWithoutOwnKey = PUSH_APPS.filter((a) => !fcmPerApp[a]);
export const fcmConfigWarning =
  fcmProjects.length && appsWithoutOwnKey.length
    ? `No FCM_SERVICE_ACCOUNT_JSON_${appsWithoutOwnKey.join(' / FCM_SERVICE_ACCOUNT_JSON_')}. Each app has its own Firebase project; without that project's service account its phones only ring while the app is open (FCM answers "SenderId mismatch").`
    : '';

/** First configured project; kept for older callers that expect a single project. */
const fcm: FcmCredentials = fcmDefault ?? fcmProjects[0] ?? { projectId: '', clientEmail: '', privateKey: '' };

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
  /** All Firebase projects with credentials (one per app, deduplicated). */
  fcmProjects,
  /** Project id that serves [app], if configured (falls back to the default project). */
  fcmProjectIdFor: (app: PushApp | undefined | null): string | undefined =>
    (app ? fcmPerApp[app]?.projectId : undefined) ?? fcmDefault?.projectId,
  fcmEnabled: fcmProjects.length > 0,
  apnsEnabled: Boolean(apns.teamId && apns.keyId && apns.privateKey),
  iosVia: (apns.teamId && apns.keyId && apns.privateKey ? 'apns' : 'fcm') as 'apns' | 'fcm',
  strict: parsed.data.PUSH_STRICT,
};

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === 'production',
  corsOrigins: parsed.data.CORS_ORIGINS === '*' ? '*' : parsed.data.CORS_ORIGINS.split(',').map((s) => s.trim()),
};
