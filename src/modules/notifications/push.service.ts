import { createPrivateKey, createSign, createHash } from 'node:crypto';
import https from 'node:https';
import http2 from 'node:http2';

import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Message } from 'firebase-admin/messaging';

import { fcmConfigProblem, fcmConfigWarning, pushAppForRole, pushConfig, type PushApp, PUSH_APPS } from '../../config/env';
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

const fcmAppInstances = new Map<string, App>();

/**
 * firebase-admin app for one Firebase project, initialised once from that project's service
 * account. The resident, guard and admin apps are three Firebase projects, and FCM only
 * accepts a token from the project that issued it ("SenderId mismatch" otherwise).
 */
function fcmApp(projectId: string): App {
  const cached = fcmAppInstances.get(projectId);
  if (cached) return cached;
  const project = pushConfig.fcmProjects.find((p) => p.projectId === projectId);
  if (!project) throw new Error(`No FCM service account for Firebase project "${projectId}"`);
  const name = `habito-push-${projectId}`;
  const app =
    getApps().find((a) => a.name === name) ??
    initializeApp(
      {
        credential: cert({ projectId: project.projectId, clientEmail: project.clientEmail, privateKey: project.privateKey }),
        projectId: project.projectId,
      },
      name,
    );
  fcmAppInstances.set(projectId, app);
  return app;
}

/** What the push senders need from a PushToken document. */
interface TokenDoc {
  token: string;
  platform: string;
  fcmProjectId?: string | null;
  app?: PushApp | null;
}

/**
 * Projects to try for a token, best guess first: the project the token is known to belong to,
 * then the project of the app it was registered from (or of the callee's role), then the rest.
 * Tokens registered by app builds older than this fix carry neither, so every project is tried
 * once and the one that accepts the token is remembered on it.
 */
function projectsFor(t: TokenDoc, hint?: PushApp): string[] {
  const order: (string | undefined)[] = [
    t.fcmProjectId ?? undefined,
    t.app ? pushConfig.fcmProjectIdFor(t.app) : undefined,
    hint ? pushConfig.fcmProjectIdFor(hint) : undefined,
    ...pushConfig.fcmProjects.map((p) => p.projectId),
  ];
  const known = new Set(pushConfig.fcmProjects.map((p) => p.projectId));
  return [...new Set(order.filter((id): id is string => !!id && known.has(id)))];
}

function isSenderMismatch(code: string, message: string): boolean {
  return (
    code === 'messaging/mismatched-credential' ||
    code === 'messaging/sender-id-mismatch' ||
    /SenderId mismatch|SENDER_ID_MISMATCH|mismatched-credential/i.test(message)
  );
}

/**
 * Sends to one FCM token, trying the token's Firebase project first and the other configured
 * projects when FCM answers "SenderId mismatch". The project that accepted the token is saved on
 * it, so the next push goes straight there. A token is only reported dead (and purged) when a
 * project that owns it says so, never because a wrong project rejected it.
 */
async function sendFcmToToken(t: TokenDoc, build: (token: string) => Message, hint?: PushApp): Promise<SendOutcome> {
  const projects = projectsFor(t, hint);
  if (!projects.length) return { ok: false, provider: 'fcm', error: 'FCM not configured' };
  let last: SendOutcome | null = null;
  let dead: SendOutcome | null = null;
  let mismatches = 0;
  for (const projectId of projects) {
    const outcome = await sendFcmMessage(build(t.token), projectId);
    if (outcome.ok) {
      if (t.fcmProjectId !== projectId) rememberProject(t.token, projectId);
      return outcome;
    }
    if (outcome.mismatch) {
      mismatches++;
      last = outcome;
      continue;
    }
    if (outcome.unregistered && t.fcmProjectId !== projectId) {
      // Not this token's known project: only trust "dead" once no other project takes it.
      dead = outcome;
      continue;
    }
    // Any other answer (dead token from its own project, quota, bad payload) is final:
    // trying other projects would only add "mismatch" noise.
    return outcome;
  }
  if (dead) return dead;
  return {
    ...(last ?? { ok: false, provider: 'fcm' }),
    ok: false,
    error:
      mismatches === projects.length
        ? `SenderId mismatch on every configured Firebase project (${projects.join(', ')}): set FCM_SERVICE_ACCOUNT_JSON_RESIDENT / _GUARD / _ADMIN to each app's own service account`
        : last?.error,
  };
}

function rememberProject(token: string, projectId: string) {
  PushToken.updateOne({ token }, { $set: { fcmProjectId: projectId } }).catch((err: unknown) =>
    logger.warn('push_token_project_save_failed', { error: (err as Error)?.message ?? String(err) }),
  );
}

interface SendOutcome {
  ok: boolean;
  unregistered?: boolean;
  /** FCM said the token belongs to a different Firebase project. */
  mismatch?: boolean;
  provider?: string;
  status?: number;
  error?: string;
}

const androidChannels: Record<string, string> = {
  VISITOR: 'habito_visitor',
  DELIVERY: 'habito_visitor',
  PAYMENT: 'habito_payments',
  CHAT: 'habito_chat',
  EMERGENCY: 'habito_emergency',
};

/** Builds the platform payload without contacting the messaging service. */
export function buildFcmMessage(token: string, msg: PushMessage, data: Record<string, string>): Message {
  const silent = !!msg.silent;
  const approval = silent ? undefined : msg.approval;
  const dataOnly = silent || (!!msg.dataOnly && !approval);
  const ttlSeconds = msg.ttlSeconds ?? (msg.urgent ? 60 : undefined);
  const topic = (data.type || data.kind || '').toUpperCase();
  const channelId = approval
    ? GATE_APPROVAL_CHANNEL
    : msg.channelId ?? androidChannels[topic] ?? (msg.urgent ? 'habito_visitor' : 'habito_general');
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
              color: channelId === 'habito_emergency' ? '#B42318' : '#00695C',
              visibility: 'private' as const,
              sound: 'default',
              ...(approval?.tag ? { tag: approval.tag } : {}),
              ...(msg.urgent || approval
                ? { priority: 'max' as const, defaultVibrateTimings: true, defaultSound: true }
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

async function sendFcm(t: TokenDoc, msg: PushMessage, hint?: PushApp): Promise<SendOutcome> {
  const stringData = Object.fromEntries(
    Object.entries(msg.data ?? {}).map(([k, v]) => [k, String(v)]),
  );
  return sendFcmToToken(t, (token) => buildFcmMessage(token, msg, stringData), hint);
}

/** Sends a ready firebase-admin message through one project and maps FCM errors (dead token, wrong project...). */
async function sendFcmMessage(message: Message, projectId: string): Promise<SendOutcome> {
  try {
    await getMessaging(fcmApp(projectId)).send(message);
    return { ok: true, provider: 'fcm', status: 200 };
  } catch (err) {
    const e = err as { code?: string; errorInfo?: { code?: string }; message?: string };
    const code = e?.code ?? e?.errorInfo?.code ?? '';
    const message_ = e?.message ?? String(err);
    if (isSenderMismatch(code, message_)) {
      return { ok: false, mismatch: true, provider: 'fcm', error: `${code || 'fcm-error'} (${projectId}): ${message_}` };
    }
    if (FCM_DEAD_TOKEN_CODES.has(code)) {
      return { ok: false, unregistered: true, provider: 'fcm', error: code };
    }
    return { ok: false, provider: 'fcm', error: `${code || 'fcm-error'} (${projectId}): ${message_}` };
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
  const tokens = (await PushToken.find({ userId: { $in: unique }, platform: { $ne: 'IOS_VOIP' } }).select('token platform fcmProjectId app')) as any[];
  if (!tokens.length) {
    lastSend = { at: new Date().toISOString(), attempted: 0, delivered: 0, failed: 0, errors: ['No registered device for the target user(s): the app never sent its push token after login.'] };
    return { attempted: 0, delivered: 0, failed: 0, purged: 0, skipped: false };
  }

  const results = await Promise.allSettled(
    tokens.map(async (t: any) => {
      const platform = String(t.platform);
      if (platform === 'IOS') return sendIos(t, msg);
      if (pushConfig.fcmEnabled) return sendFcm(t, msg);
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
function sendIos(t: TokenDoc, msg: PushMessage, hint?: PushApp): Promise<SendOutcome> {
  const token = t.token;
  if (pushConfig.apnsEnabled && looksLikeApnsDeviceToken(token)) return sendApns(token, msg);
  if (pushConfig.fcmEnabled) return sendFcm(t, msg, hint);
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
  const all = (await PushToken.find({ userId: calleeId }).select('token platform fcmProjectId app')) as any[];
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
  const hint = pushAppForRole(calleeRole);
  const results = await Promise.allSettled(
    tokens.map(async (t: any): Promise<SendOutcome> => {
      const platform = String(t.platform);
      if (platform === 'IOS_VOIP') return sendApnsVoip(t.token, `${bundleId}.voip`, { aps: {}, ...data }, p.ringSeconds);
      if (platform === 'IOS') {
        return sendIos(t, { title: fallback.title, body: fallback.body, data, channelId: fallback.channelId, urgent: true, ttlSeconds: p.ringSeconds }, hint);
      }
      if (!pushConfig.fcmEnabled) return { ok: false, provider: 'none', error: 'FCM not configured' };
      return sendFcmToToken(
        t,
        (token) => ({
          token,
          // sentAt lets the phone tell a delayed push from a live call without trusting its own clock.
          data: { ...data, sentAt: String(Date.now()) },
          // Data-only + high priority: wakes the app's FCM receiver even when the app is closed and
          // the phone is dozing. The collapse key lets a later "call ended" push replace this one
          // if the phone was offline, so it never rings for a call that is already over.
          android: { priority: 'high', ttl: ttlMs, collapseKey: `call_${p.callId}` },
        }),
        hint,
      );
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
  const tokens = (await PushToken.find({ userId: { $in: unique }, platform: 'ANDROID' }).select('token platform fcmProjectId app')) as any[];
  if (!tokens.length) return;
  const results = await Promise.allSettled(
    tokens.map((t: any) =>
      sendFcmToToken(t, (token) => ({
        token,
        data: { kind, callId },
        android: { priority: 'high', ttl: 60_000, collapseKey: `call_${callId}` },
      })),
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
    // One entry per Firebase project the backend can send through, and the apps it serves.
    fcmProjects: pushConfig.fcmProjects.map((p) => ({ projectId: p.projectId, apps: p.apps })),
    // Apps whose own Firebase project has no service account here (their phones ring only while the app is open).
    appsWithoutFcmKey: PUSH_APPS.filter((a) => !pushConfig.fcmProjects.some((p) => p.apps.includes(a))),
    warning: fcmConfigWarning || null,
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
