import { createPrivateKey, createSign, createHash } from 'node:crypto';
import https from 'node:https';
import http2 from 'node:http2';

import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Message } from 'firebase-admin/messaging';

import { fcmConfigProblem, pushConfig } from '../../config/env';
import { logger } from '../../common/utils/logger';
import { PushToken } from './push-token.model';

export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channelId?: string;
  urgent?: boolean;
  dataOnly?: boolean;
  silent?: boolean;
  ttlSeconds?: number;
  /**
   * Resident approval request (visitor / delivery at the gate).
   *
   * Sent like the UPSC Cron app's working pushes: a real `notification` block,
   * so Android / iOS display it THEMSELVES on every phone, in every state
   * (another app open, background, killed, locked), without any app code
   * running. Tapping it opens the app's approval card.
   *
   * Android extras: loud "Gate approvals" channel and tag `gate-<id>`. When the
   * app's native code does run, it replaces this notification (same tag) with
   * one carrying Deny / Leave at gate / Approve buttons, or a floating card.
   * iOS: time-sensitive alert with a category whose Approve / Reject actions
   * are handled in AppDelegate without opening the app.
   */
  approval?: { category: string; threadId?: string; tag?: string };
}

export interface PushResult {
  attempted: number;
  delivered: number;
  failed: number;
  purged: number;
  skipped: boolean;
  /** Distinct provider errors (e.g. "FCM 404 UNREGISTERED"), for diagnostics. */
  errors?: string[];
}

const APNS_HOST_PROD = 'api.push.apple.com';
const APNS_HOST_SANDBOX = 'api.sandbox.push.apple.com';

/** Outcome of the most recent real send, for GET /health (no tokens, no user data). */
let lastSend: { at: string; attempted: number; delivered: number; failed: number; errors?: string[] } | null = null;

let warnedDisabled = false;
function warnOnce() {
  if (warnedDisabled) return;
  warnedDisabled = true;
  logger.warn('push_disabled', {
    detail:
      'Push credentials are not configured (FCM_* and/or APNS_*). ' +
      'Notifications will be written to the inbox only. See docs/PUSH_NOTIFICATIONS.md.',
  });
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** Android channel for approval requests; the resident app creates it at start-up. */
export const GATE_APPROVAL_CHANNEL = 'habito_gate_approval_v1';

let fcmAppInstance: App | null = null;

/** firebase-admin app for FCM, initialised once from the service-account env vars. */
function fcmApp(): App {
  if (fcmAppInstance) return fcmAppInstance;
  const existing = getApps().find((a) => a.name === 'habito-push');
  fcmAppInstance =
    existing ??
    initializeApp(
      {
        credential: cert({
          projectId: pushConfig.fcm.projectId,
          clientEmail: pushConfig.fcm.clientEmail,
          privateKey: pushConfig.fcm.privateKey,
        }),
        projectId: pushConfig.fcm.projectId,
      },
      'habito-push',
    );
  return fcmAppInstance;
}

interface SendOutcome {
  ok: boolean;
  unregistered?: boolean;
  provider?: string;
  status?: number;
  error?: string;
}

/** Builds the firebase-admin message (same shape the UPSC Cron backend sends, plus approval extras). */
function buildFcmMessage(token: string, msg: PushMessage, data: Record<string, string>): Message {
  const silent = !!msg.silent;
  const approval = silent ? undefined : msg.approval;
  const dataOnly = silent || (!!msg.dataOnly && !approval);
  const ttlSeconds = msg.ttlSeconds ?? (msg.urgent ? 60 : undefined);
  const channelId = approval ? GATE_APPROVAL_CHANNEL : msg.channelId ?? (msg.urgent ? 'habito_visitor' : 'habito_general');
  // Title / body are also in data so the app's native code can redraw the notification.
  const payloadData: Record<string, string> = dataOnly || approval ? { ...data, title: msg.title, body: msg.body } : data;

  const apnsHeaders: Record<string, string> = silent
    ? { 'apns-priority': '5', 'apns-push-type': 'background' }
    : { 'apns-priority': '10', 'apns-push-type': 'alert' };
  if (ttlSeconds) apnsHeaders['apns-expiration'] = String(Math.floor(Date.now() / 1000) + ttlSeconds);

  return {
    token,
    ...(dataOnly ? {} : { notification: { title: msg.title, body: msg.body } }),
    data: payloadData,
    android: {
      priority: 'high',
      ...(ttlSeconds ? { ttl: ttlSeconds * 1000 } : {}),
      ...(dataOnly
        ? {}
        : {
            notification: {
              channelId,
              sound: 'default',
              ...(approval?.tag ? { tag: approval.tag } : {}),
              ...(msg.urgent || approval
                ? { priority: 'max' as const, visibility: 'public' as const, defaultVibrateTimings: true, defaultSound: true }
                : {}),
            },
          }),
    },
    apns: {
      headers: apnsHeaders,
      payload: {
        aps: silent
          ? { contentAvailable: true }
          : {
              ...(approval
                ? { alert: { title: msg.title, body: msg.body }, category: approval.category, threadId: approval.threadId ?? 'gate-approval' }
                : {}),
              sound: 'default',
              contentAvailable: true,
              ...(msg.urgent || approval ? { 'interruption-level': 'time-sensitive' } : {}),
            },
      },
    },
  };
}

const FCM_DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

async function sendFcm(token: string, msg: PushMessage): Promise<SendOutcome> {
  const stringData = Object.fromEntries(
    Object.entries(msg.data ?? {}).map(([k, v]) => [k, String(v)]),
  );
  return sendFcmMessage(buildFcmMessage(token, msg, stringData));
}

/** Sends a ready firebase-admin message and maps FCM errors (dead token, wrong project...). */
async function sendFcmMessage(message: Message): Promise<SendOutcome> {
  try {
    await getMessaging(fcmApp()).send(message);
    return { ok: true, provider: 'fcm', status: 200 };
  } catch (err) {
    const e = err as { code?: string; errorInfo?: { code?: string }; message?: string };
    const code = e?.code ?? e?.errorInfo?.code ?? '';
    if (FCM_DEAD_TOKEN_CODES.has(code)) {
      return { ok: false, unregistered: true, provider: 'fcm', error: code };
    }
    const hint =
      code === 'messaging/mismatched-credential' || /SenderId mismatch/i.test(e?.message ?? '')
        ? ' (the service account is from a different Firebase project than the app\'s google-services.json)'
        : '';
    return { ok: false, provider: 'fcm', error: `${code || 'fcm-error'}: ${e?.message ?? String(err)}${hint}` };
  }
}

let apnsJwtCache: { jwt: string; iat: number } | null = null;
function apnsJwt(): string {
  const { teamId, keyId, privateKey } = pushConfig.apns;
  const now = Math.floor(Date.now() / 1000);
  if (apnsJwtCache && apnsJwtCache.iat > now - 3300) return apnsJwtCache.jwt;

  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const claim = { iss: teamId, iat: now };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claim))}`;
  const signer = createSign('SHA256');
  signer.update(unsigned);
  const signature = signer.sign({ key: createPrivateKey(privateKey), dsaEncoding: 'ieee-p1363' });
  apnsJwtCache = { jwt: `${unsigned}.${base64url(signature)}`, iat: now };
  return apnsJwtCache.jwt;
}

function sendApns(token: string, msg: PushMessage): Promise<SendOutcome> {
  const host = pushConfig.apns.useSandbox ? APNS_HOST_SANDBOX : APNS_HOST_PROD;
  const silent = !!msg.silent;
  const payload = JSON.stringify({
    aps: silent
      ? { 'content-available': 1 }
      : {
          alert: { title: msg.title, body: msg.body },
          sound: 'default',
          'content-available': 1,
          ...(msg.urgent ? { 'interruption-level': 'time-sensitive' } : {}),
          ...(msg.approval ? { category: msg.approval.category, 'thread-id': msg.approval.threadId ?? 'gate-approval' } : {}),
        },
    data: msg.data ?? {},
    // Flat copy of the data keys so AppDelegate reads them the same way for APNs and FCM.
    ...(msg.approval ? Object.fromEntries(Object.entries(msg.data ?? {}).map(([k, v]) => [k, String(v)])) : {}),
  });
  const apnsTtl = msg.ttlSeconds ?? (msg.urgent ? 60 : undefined);

  return new Promise<SendOutcome>((resolve) => {
    let client: http2.ClientHttp2Session | null = null;
    const timer = setTimeout(() => {
      client?.destroy();
      resolve({ ok: false, provider: 'apns', error: 'timeout' });
    }, 10_000);

    try {
      client = http2.connect(`https://${host}`);
      client.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, provider: 'apns', error: err.message });
      });
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        'apns-topic': pushConfig.apns.bundleId,
        'apns-push-type': silent ? 'background' : 'alert',
        'apns-priority': silent ? '5' : '10',
        ...(apnsTtl ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + apnsTtl) } : {}),
        authorization: `bearer ${apnsJwt()}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      let body = '';
      req.on('response', (headers) => {
        const status = Number(headers[':status'] ?? 0);
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          clearTimeout(timer);
          client?.close();
          if (status === 200) {
            resolve({ ok: true, provider: 'apns', status });
            return;
          }
          let reason: string | undefined;
          try {
            reason = (JSON.parse(body) as { reason?: string }).reason;
          } catch {
          }
          if (status === 410 || status === 400 || reason === 'Unregistered' || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic') {
            resolve({ ok: false, unregistered: true, provider: 'apns', status, error: reason });
            return;
          }
          resolve({ ok: false, provider: 'apns', status, error: reason ?? `APNs ${status}` });
        });
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        client?.close();
        resolve({ ok: false, provider: 'apns', error: err.message });
      });
      req.write(payload);
      req.end();
    } catch (err) {
      clearTimeout(timer);
      client?.close();
      resolve({ ok: false, provider: 'apns', error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export async function sendPushToUsers(
  userIds: string[],
  msg: PushMessage,
): Promise<PushResult> {
  const unique = [...new Set(userIds.map(String))];
  if (!unique.length) return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: true };

  const transport = pushConfig.fcmEnabled || pushConfig.apnsEnabled;
  if (!transport) {
    warnOnce();
    return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: true };
  }

  // VoIP tokens only take incoming-call pushes (sendIncomingCallPush).
  const tokens = (await PushToken.find({ userId: { $in: unique }, platform: { $ne: 'IOS_VOIP' } }).select('token platform')) as any[];
  if (!tokens.length) {
    lastSend = { at: new Date().toISOString(), attempted: 0, delivered: 0, failed: 0, errors: ['No registered device for the target user(s): the app never sent its push token after login.'] };
    return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: false };
  }

  const results = await Promise.allSettled(
    tokens.map(async (t: any) => {
      const platform = String(t.platform);
      if (platform === 'IOS') return sendIos(t.token, msg);
      if (pushConfig.fcmEnabled) return sendFcm(t.token, msg);
      return { ok: false as const, provider: 'none', error: 'FCM not configured' };
    }),
  );
  return settle(tokens, results);
}

/**
 * The apps register their FCM token for iOS (firebase_messaging), so iOS goes through FCM.
 * Only a raw APNs device token (64 hex characters) is sent to APNs directly: APNs rejects an
 * FCM token with BadDeviceToken, and the token would then be purged, so configuring APNs
 * (needed for VoIP call pushes) must not reroute FCM tokens.
 */
function sendIos(token: string, msg: PushMessage): Promise<SendOutcome> {
  if (pushConfig.apnsEnabled && looksLikeApnsDeviceToken(token)) return sendApns(token, msg);
  if (pushConfig.fcmEnabled) return sendFcm(token, msg);
  if (pushConfig.apnsEnabled) return sendApns(token, msg);
  return Promise.resolve({ ok: false, provider: 'none', error: 'iOS push not configured' });
}

export function looksLikeApnsDeviceToken(token: string): boolean {
  return /^[0-9a-f]{64}$/i.test(token);
}

/** Counts outcomes, purges dead tokens and records the send for GET /health. */
async function settle(tokens: any[], results: PromiseSettledResult<SendOutcome>[]): Promise<PushResult> {
  let delivered = 0;
  let failed = 0;
  const errors = new Set<string>();
  for (const r of results) {
    if (r.status !== 'fulfilled') {
      failed++;
      errors.add(String((r.reason as Error)?.message ?? r.reason).slice(0, 200));
      continue;
    }
    if (r.value.ok) delivered++;
    else {
      failed++;
      errors.add(`${r.value.provider ?? 'push'}${r.value.status ? ` ${r.value.status}` : ''}: ${r.value.error ?? 'failed'}`.slice(0, 200));
    }
  }

  const deadTokens: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value.unregistered) {
      deadTokens.push(tokens[i].token);
    }
  });
  if (deadTokens.length) {
    try {
      const res = await PushToken.deleteMany({ token: { $in: deadTokens } });
      logger.info('push_tokens_purged', { count: res.deletedCount });
    } catch (err) {
      logger.warn('push_purge_failed', { error: (err as Error).message });
    }
  }

  if (failed > 0) {
    logger.warn('push_partial_failure', { attempted: tokens.length, delivered, failed });
  }

  lastSend = {
    at: new Date().toISOString(),
    attempted: tokens.length,
    delivered,
    failed,
    ...(errors.size ? { errors: [...errors].slice(0, 3) } : {}),
  };

  return {
    attempted: tokens.length,
    delivered,
    failed,
    purged: deadTokens.length,
    skipped: false,
    ...(errors.size ? { errors: [...errors].slice(0, 5) } : {}),
  };
}

// ---------------------------------------------------------------- in-app calls

/** What the apps read from an incoming-call push (packages/shared/lib/services/calls). */
export interface IncomingCallPush {
  callId: string;
  callerId: string;
  callerRole: string;
  callerName: string;
  callerLabel?: string;
  /** Caller's profile photo; the callee's app loads it from GET /files/:id. */
  callerAvatarFileId?: string;
  societyId: string;
  ringSeconds: number;
  /** Lets the callee's phone check / decline the call via /call-actions without a session. */
  callToken?: string;
}

/** Pushes that stop a call ringing on the callee's other / closed phones. */
export type CallEndKind = 'call_cancelled' | 'call_missed' | 'call_answered' | 'call_rejected' | 'call_ended';

function incomingCallData(p: IncomingCallPush): Record<string, string> {
  const data: Record<string, string> = {
    kind: 'incoming_call',
    route: 'call',
    type: 'CALL',
    callId: p.callId,
    callerId: p.callerId,
    callerRole: p.callerRole,
    callerName: p.callerName,
    societyId: p.societyId,
    ringSeconds: String(p.ringSeconds),
  };
  if (p.callerLabel) data.callerLabel = p.callerLabel;
  if (p.callerAvatarFileId) data.callerAvatarFileId = p.callerAvatarFileId;
  if (p.callToken) data.callToken = p.callToken;
  return data;
}

/**
 * Rings the callee's phones, like a phone call:
 * - Android: data-only, high-priority FCM. The app shows the phone's own full-screen call
 *   screen (locked) or a heads-up call notification with Answer / Decline, and rings. A
 *   `notification` block must NOT be sent: Android would show a plain notification instead.
 * - iOS with a VoIP token (IOS_VOIP): a PushKit VoIP push to "<bundle id>.voip"; the app
 *   reports it to CallKit at once, so it rings even when the app is closed.
 * - iOS without a VoIP token (older app builds): the previous alert push, as a fallback.
 *   It is skipped when the user has a VoIP token, or CallKit and a banner would both show.
 */
export async function sendIncomingCallPush(
  calleeId: string,
  calleeRole: string,
  p: IncomingCallPush,
  fallback: { title: string; body: string; channelId: string },
): Promise<PushResult> {
  if (!pushConfig.fcmEnabled && !pushConfig.apnsEnabled) {
    warnOnce();
    return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: true };
  }
  const all = (await PushToken.find({ userId: calleeId }).select('token platform')) as any[];
  const hasVoip = pushConfig.apnsEnabled && all.some((t) => String(t.platform) === 'IOS_VOIP');
  const tokens = all.filter((t) => {
    const platform = String(t.platform);
    if (platform === 'IOS_VOIP') return pushConfig.apnsEnabled;
    if (platform === 'IOS') return !hasVoip;
    return true;
  });
  if (!tokens.length) {
    lastSend = { at: new Date().toISOString(), attempted: 0, delivered: 0, failed: 0, errors: ['Incoming call: the callee has no registered device.'] };
    return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: false };
  }

  const data = incomingCallData(p);
  const ttlMs = Math.max(5, p.ringSeconds) * 1000;
  const bundleId = pushConfig.apns.appBundleIds[calleeRole] || pushConfig.apns.bundleId;
  const results = await Promise.allSettled(
    tokens.map(async (t: any): Promise<SendOutcome> => {
      const platform = String(t.platform);
      if (platform === 'IOS_VOIP') return sendApnsVoip(t.token, `${bundleId}.voip`, { aps: {}, ...data }, p.ringSeconds);
      if (platform === 'IOS') {
        return sendIos(t.token, { title: fallback.title, body: fallback.body, data, channelId: fallback.channelId, urgent: true, ttlSeconds: p.ringSeconds });
      }
      if (!pushConfig.fcmEnabled) return { ok: false, provider: 'none', error: 'FCM not configured' };
      return sendFcmMessage({
        token: t.token,
        data,
        // The collapse key lets a later "call ended" push replace this one if the phone was
        // offline, so it never rings for a call that is already over.
        android: { priority: 'high', ttl: ttlMs, collapseKey: `call_${p.callId}` },
      });
    }),
  );
  return settle(tokens, results);
}

/**
 * Stops the ringing on the given users' Android phones whose app is closed (no socket
 * there). Data-only and high priority; iOS needs nothing (CallKit is ended by the app).
 */
export async function sendCallEndedPush(userIds: string[], callId: string, kind: CallEndKind): Promise<void> {
  if (!pushConfig.fcmEnabled) return;
  const unique = [...new Set(userIds.map(String))];
  if (!unique.length) return;
  const tokens = (await PushToken.find({ userId: { $in: unique }, platform: 'ANDROID' }).select('token platform')) as any[];
  if (!tokens.length) return;
  const results = await Promise.allSettled(
    tokens.map((t: any) =>
      sendFcmMessage({
        token: t.token,
        data: { kind, callId },
        android: { priority: 'high', ttl: 60_000, collapseKey: `call_${callId}` },
      }),
    ),
  );
  await settle(tokens, results);
}

/** One PushKit VoIP push (apns-push-type: voip, topic "<bundle id>.voip"). */
function sendApnsVoip(token: string, topic: string, payload: Record<string, unknown>, ttlSeconds: number): Promise<SendOutcome> {
  const host = pushConfig.apns.useSandbox ? APNS_HOST_SANDBOX : APNS_HOST_PROD;
  const body = JSON.stringify(payload);
  return new Promise<SendOutcome>((resolve) => {
    let client: http2.ClientHttp2Session | null = null;
    const timer = setTimeout(() => {
      client?.destroy();
      resolve({ ok: false, provider: 'apns-voip', error: 'timeout' });
    }, 10_000);
    try {
      client = http2.connect(`https://${host}`);
      client.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, provider: 'apns-voip', error: err.message });
      });
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        'apns-topic': topic,
        'apns-push-type': 'voip',
        'apns-priority': '10',
        // Never deliver a call after it stopped ringing.
        'apns-expiration': String(Math.floor(Date.now() / 1000) + Math.max(5, ttlSeconds)),
        authorization: `bearer ${apnsJwt()}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      let text = '';
      req.on('response', (headers) => {
        const status = Number(headers[':status'] ?? 0);
        req.on('data', (chunk) => (text += chunk));
        req.on('end', () => {
          clearTimeout(timer);
          client?.close();
          if (status === 200) {
            resolve({ ok: true, provider: 'apns-voip', status });
            return;
          }
          let reason: string | undefined;
          try {
            reason = (JSON.parse(text) as { reason?: string }).reason;
          } catch {
            reason = undefined;
          }
          // Only a dead token is purged here. "DeviceTokenNotForTopic" usually means a wrong
          // APNS_BUNDLE_ID_* or a sandbox / production mismatch, which is a config problem.
          const dead = status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken';
          resolve({ ok: false, unregistered: dead, provider: 'apns-voip', status, error: reason ?? `APNs ${status}` });
        });
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        client?.close();
        resolve({ ok: false, provider: 'apns-voip', error: err.message });
      });
      req.write(body);
      req.end();
    } catch (err) {
      clearTimeout(timer);
      client?.close();
      resolve({ ok: false, provider: 'apns-voip', error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Public, secret-free push status for GET /health. */
export function publicPushStatus() {
  return {
    fcmEnabled: pushConfig.fcmEnabled,
    apnsEnabled: pushConfig.apnsEnabled,
    // Not secret (it is inside every APK). Must equal "project_id" in the app's google-services.json.
    fcmProjectId: pushConfig.fcm.projectId || null,
    problem:
      fcmConfigProblem ||
      (!pushConfig.fcmEnabled
        ? 'FCM is not configured: set FCM_SERVICE_ACCOUNT_JSON in Azure App Service → Environment variables. Without it no phone receives alerts outside the app.'
        : null),
    lastSend,
  };
}

export function pushHealth() {
  return {
    fcmEnabled: pushConfig.fcmEnabled,
    apnsEnabled: pushConfig.apnsEnabled,
    iosVia: pushConfig.iosVia,
    strict: pushConfig.strict,
    fcmProjectId: pushConfig.fcm.projectId ? createHash('sha256').update(pushConfig.fcm.projectId).digest('hex').slice(0, 8) : null,
  };
}
