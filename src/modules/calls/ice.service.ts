import { createHmac } from 'crypto';
import { logger } from '../../common/utils/logger';
import { env } from '../../config/env';

/**
 * STUN / TURN servers handed to the apps for WebRTC calls (GET /api/v1/calls/ice-servers).
 *
 * Providers, in order of preference:
 *  1. Cloudflare Realtime TURN: CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN.
 *     Short-lived credentials are generated per user through Cloudflare's API and cached.
 *  2. coturn with use-auth-secret: TURN_URLS + TURN_SECRET.
 *  3. Any TURN provider with fixed credentials: TURN_URLS + TURN_USERNAME + TURN_PASSWORD.
 * With none of them (or if Cloudflare cannot be reached) only STUN_URLS are returned:
 * calls still work on Wi-Fi and many networks, but often not across mobile-data CGNAT.
 */

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface IceConfig {
  iceServers: IceServer[];
  ringSeconds: number;
  expiresInSeconds: number;
  relayConfigured: boolean;
  provider: 'cloudflare' | 'coturn' | 'static' | 'stun-only';
}

const CLOUDFLARE_URL = 'https://rtc.live.cloudflare.com/v1/turn/keys';
/** Longest call is 2 hours (call.service MAX_CALL_MS); credentials must outlive it. */
const MIN_TTL_SECONDS = 3 * 3600;
/** Reuse a user's Cloudflare credentials while at least this much lifetime is left. */
const REUSE_MARGIN_SECONDS = 2.5 * 3600;
const CLOUDFLARE_TIMEOUT_MS = 5000;

const split = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
const hasRelay = (servers: IceServer[]) => servers.some((x) => x.urls.some((u) => /^turns?:/i.test(u)));

export const cloudflareConfigured = () => Boolean(env.CLOUDFLARE_TURN_KEY_ID && env.CLOUDFLARE_TURN_API_TOKEN);

/** Which relay is configured, without calling any external service (for GET /health). */
export function turnStatus() {
  if (cloudflareConfigured()) return { turnConfigured: true, provider: 'cloudflare' as const };
  const turn = split(env.TURN_URLS);
  if (turn.length && env.TURN_SECRET) return { turnConfigured: true, provider: 'coturn' as const };
  if (turn.length && env.TURN_USERNAME && env.TURN_PASSWORD) return { turnConfigured: true, provider: 'static' as const };
  return { turnConfigured: false, provider: 'stun-only' as const };
}

/** Servers from env (STUN plus coturn / static TURN). Also the fallback when Cloudflare fails. */
function fromEnv(userId: string): { servers: IceServer[]; provider: IceConfig['provider'] } {
  const servers: IceServer[] = [];
  const stun = split(env.STUN_URLS);
  if (stun.length) servers.push({ urls: stun });
  const turn = split(env.TURN_URLS);
  if (turn.length && env.TURN_SECRET) {
    // coturn "use-auth-secret" (TURN REST API): short-lived credentials per user.
    const username = `${Math.floor(Date.now() / 1000) + env.TURN_TTL_SECONDS}:${userId}`;
    servers.push({ urls: turn, username, credential: createHmac('sha1', env.TURN_SECRET).update(username).digest('base64') });
    return { servers, provider: 'coturn' };
  }
  if (turn.length && env.TURN_USERNAME && env.TURN_PASSWORD) {
    servers.push({ urls: turn, username: env.TURN_USERNAME, credential: env.TURN_PASSWORD });
    return { servers, provider: 'static' };
  }
  return { servers, provider: 'stun-only' };
}

/** Turns Cloudflare's response (`iceServers` as an array, or as one object on the older endpoint) into our shape. */
export function normaliseCloudflare(body: unknown): IceServer[] {
  const raw = (body as { iceServers?: unknown })?.iceServers;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: IceServer[] = [];
  for (const item of list) {
    const s = item as { urls?: unknown; username?: unknown; credential?: unknown };
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls])
      .filter((u): u is string => typeof u === 'string' && u.length > 0)
      // Port 53 is blocked by browsers and many networks; skip it as Cloudflare recommends.
      .filter((u) => !/:53(\?|$)/.test(u));
    if (!urls.length) continue;
    out.push({
      urls,
      ...(typeof s.username === 'string' ? { username: s.username } : {}),
      ...(typeof s.credential === 'string' ? { credential: s.credential } : {}),
    });
  }
  return out;
}

const cache = new Map<string, { servers: IceServer[]; expiresAt: number }>();
let lastCloudflareError: { at: string; error: string } | null = null;

async function fromCloudflare(userId: string): Promise<{ servers: IceServer[]; ttl: number }> {
  const ttl = Math.max(env.TURN_TTL_SECONDS, MIN_TTL_SECONDS);
  const now = Date.now();
  const hit = cache.get(userId);
  if (hit && hit.expiresAt - now > REUSE_MARGIN_SECONDS * 1000) {
    return { servers: hit.servers, ttl: Math.floor((hit.expiresAt - now) / 1000) };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUDFLARE_TIMEOUT_MS);
  try {
    const res = await fetch(`${CLOUDFLARE_URL}/${encodeURIComponent(env.CLOUDFLARE_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Cloudflare TURN ${res.status}: ${text.slice(0, 200)}`);
    const servers = normaliseCloudflare(JSON.parse(text));
    if (!hasRelay(servers)) throw new Error('Cloudflare TURN returned no TURN URLs');
    cache.set(userId, { servers, expiresAt: now + ttl * 1000 });
    if (cache.size > 5000) cache.delete(cache.keys().next().value as string);
    lastCloudflareError = null;
    return { servers, ttl };
  } finally {
    clearTimeout(timer);
  }
}

/** ICE servers for one user's call. Never throws: falls back to env servers. */
export async function iceServers(userId: string): Promise<IceConfig> {
  if (cloudflareConfigured()) {
    try {
      const { servers, ttl } = await fromCloudflare(userId);
      return { iceServers: servers, ringSeconds: env.CALL_RING_SECONDS, expiresInSeconds: ttl, relayConfigured: true, provider: 'cloudflare' };
    } catch (err) {
      const error = (err as Error)?.name === 'AbortError' ? 'Cloudflare TURN timed out' : String((err as Error)?.message ?? err);
      lastCloudflareError = { at: new Date().toISOString(), error };
      logger.error('cloudflare_turn_failed', { error });
    }
  }
  const { servers, provider } = fromEnv(userId);
  return { iceServers: servers, ringSeconds: env.CALL_RING_SECONDS, expiresInSeconds: env.TURN_TTL_SECONDS, relayConfigured: hasRelay(servers), provider };
}

/** For GET /health: configured provider and the last Cloudflare failure, if any. No secrets. */
export function publicTurnStatus() {
  return { ...turnStatus(), lastError: lastCloudflareError };
}
