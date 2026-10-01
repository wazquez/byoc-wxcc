// Teams inbound request verification: a JWT bearer token signed by Microsoft
// Entra ID, verified against the Bot Framework's published public keys — NOT an
// HMAC-over-raw-body scheme like Webex Messaging's X-Spark-Signature. See
// docs/teams-webhooks.md -> "Signature/authentication verification — JWT, not
// HMAC" for the full spec, sources, and worked JWT examples this implements.
//
// `ChannelAdapter.verifyInboundWebhook` is SYNCHRONOUS (core never awaits it),
// but fetching the Bot Framework's signing keys is inherently a network call.
// The split below is deliberate: `TeamsKeyStore.getKey()` is a synchronous read
// of an in-memory cache; keeping that cache warm (initial fetch + periodic
// refresh) is a SEPARATE, async concern (`BotFrameworkKeyStore.refresh()`) owned
// by the adapter module's composition code (see adapter.ts). A cache miss means
// "can't verify this request right now" — fail closed (reject) and kick off a
// background refresh for the NEXT request, rather than blocking the request or
// trusting an unverifiable token.

import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import type { RawInboundRequest } from '../../core/channel-adapter';

export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
const OPENID_METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
/** Microsoft's own guidance: refresh the key cache at least once every 24h. */
const KEY_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Standard clock-skew allowance for nbf/exp checks (docs/teams-webhooks.md). */
const CLOCK_SKEW_SECONDS = 5 * 60;

/** One Bot Framework signing key, as needed to verify a token + its channel endorsement. */
export interface TeamsSigningKey {
  publicKey: KeyObject;
  /** Channel IDs this key is endorsed for (e.g. "msteams"); empty/absent = unrestricted. */
  endorsements?: string[];
}

/** Synchronous read side of the signing-key cache — see module comment above. */
export interface TeamsKeyStore {
  getKey(kid: string): TeamsSigningKey | undefined;
}

/** The fields of an inbound Activity this module reads — see docs/teams-webhooks.md. */
interface TeamsActivityEnvelope {
  channelId?: string;
  serviceUrl?: string;
}

interface DecodedJwt {
  header: { alg?: string; kid?: string };
  // NOTE: "serviceurl" — all lowercase. Microsoft's own docs (and this
  // project's earlier docs/teams-webhooks.md capture) call it "serviceUrl",
  // but the live Connector-issued token carries it as "serviceurl". Confirmed
  // against a real token; treat the live claim name as authoritative, same
  // precedent as the WxCC API gaps table in CLAUDE.md.
  payload: { iss?: string; aud?: string; exp?: number; nbf?: number; serviceurl?: string };
  signingInput: string;
  signature: Buffer;
}

/**
 * True iff `raw` carries a JWT bearer token that is genuinely from the Bot
 * Framework Connector service, scoped to `expectedAudience` (this bot's own
 * Microsoft App ID), per every check in docs/teams-webhooks.md's verification
 * steps. Fails closed (false) on anything malformed, unverifiable, expired, or
 * out of policy — never throws.
 */
export function verifyTeamsActivityToken(
  raw: RawInboundRequest,
  opts: { expectedAudience: string; keyStore: TeamsKeyStore; now?: () => number },
): boolean {
  // `reject` logs server-side ONLY (never sent in the HTTP response — the route
  // always answers a generic 401 regardless of which check failed) so a live
  // deployment can be debugged without weakening what an attacker could learn
  // from the response itself.
  const reject = (reason: string): false => {
    console.warn(`[teams] token rejected: ${reason}`);
    return false;
  };

  const token = bearerToken(raw.headers['authorization']);
  if (!token) return reject('missing/malformed Authorization: Bearer header');

  const jwt = decodeJwt(token);
  if (!jwt) return reject('token is not a parseable JWT');
  if (jwt.header.alg !== 'RS256') return reject(`unexpected alg "${jwt.header.alg}" (want RS256)`);
  if (!jwt.header.kid) return reject('token header has no kid');

  const key = opts.keyStore.getKey(jwt.header.kid);
  if (!key) return reject(`no cached signing key for kid "${jwt.header.kid}" (cache cold, or key rotated?)`);

  if (!verifySignature('RSA-SHA256', Buffer.from(jwt.signingInput), key.publicKey, jwt.signature)) {
    return reject('signature does not verify against the matched key');
  }

  if (jwt.payload.iss !== BOT_FRAMEWORK_ISSUER) {
    return reject(`iss "${jwt.payload.iss}" !== "${BOT_FRAMEWORK_ISSUER}"`);
  }
  if (jwt.payload.aud !== opts.expectedAudience) {
    return reject(`aud "${jwt.payload.aud}" !== configured TEAMS_APP_ID "${opts.expectedAudience}"`);
  }

  const now = (opts.now ?? Date.now)() / 1000;
  if (typeof jwt.payload.nbf === 'number' && now < jwt.payload.nbf - CLOCK_SKEW_SECONDS) {
    return reject(`token not yet valid (nbf=${jwt.payload.nbf}, now=${now})`);
  }
  if (typeof jwt.payload.exp === 'number' && now > jwt.payload.exp + CLOCK_SKEW_SECONDS) {
    return reject(`token expired (exp=${jwt.payload.exp}, now=${now})`);
  }

  // Binds this token to THIS request, not just "a valid token for this bot" —
  // skipping this check is the exact mistake Microsoft's own docs call out.
  const activity = (raw.body ?? {}) as TeamsActivityEnvelope;
  if (jwt.payload.serviceurl !== activity.serviceUrl) {
    return reject(`token serviceurl "${jwt.payload.serviceurl}" !== activity serviceUrl "${activity.serviceUrl}"`);
  }

  // Channel-ID endorsement: if this key is scoped to specific channels, the
  // activity's own channelId (always "msteams" for this project) must be one
  // of them.
  if (key.endorsements?.length && activity.channelId && !key.endorsements.includes(activity.channelId)) {
    return reject(`channelId "${activity.channelId}" not in key's endorsements [${key.endorsements.join(', ')}]`);
  }

  return true;
}

function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.match(/^Bearer\s+(.+)$/i)?.[1];
}

function decodeJwt(token: string): DecodedJwt | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [headerB64, payloadB64, signatureB64] = parts;
  try {
    return {
      header: JSON.parse(base64UrlDecode(headerB64).toString('utf8')),
      payload: JSON.parse(base64UrlDecode(payloadB64).toString('utf8')),
      signingInput: `${headerB64}.${payloadB64}`,
      signature: base64UrlDecode(signatureB64),
    };
  } catch {
    return undefined;
  }
}

function base64UrlDecode(segment: string): Buffer {
  return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

interface BotFrameworkJwk {
  kty: string;
  kid?: string;
  n?: string;
  e?: string;
  endorsements?: string[];
}

/**
 * Production `TeamsKeyStore`: fetches + caches the Bot Framework's OpenID
 * metadata and JWKS (docs/teams-webhooks.md's verification steps 2-3).
 * `refresh()` is the only async entry point — the adapter module awaits it once
 * at construction (best-effort; see adapter.ts) and `getKey()` re-triggers a
 * background refresh whenever the cache is older than 24h, so a key rotation
 * recovers on the next request rather than waiting for an external scheduler.
 */
export class BotFrameworkKeyStore implements TeamsKeyStore {
  private cache = new Map<string, TeamsSigningKey>();
  private lastRefreshedAt = 0;
  private refreshing?: Promise<void>;

  getKey(kid: string): TeamsSigningKey | undefined {
    if (Date.now() - this.lastRefreshedAt > KEY_CACHE_MAX_AGE_MS) {
      // Best-effort: don't block this (already-failing, since the cache is
      // stale) lookup on it. Errors are logged, not thrown — a transient fetch
      // failure shouldn't crash request handling.
      void this.refresh().catch((err) => console.error('[teams] key refresh failed:', err));
    }
    return this.cache.get(kid);
  }

  /** Fetch the OpenID metadata + JWKS and replace the cache. Safe to call concurrently. */
  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const metadata = await fetchJson<{ jwks_uri: string }>(OPENID_METADATA_URL);
    const jwks = await fetchJson<{ keys: BotFrameworkJwk[] }>(metadata.jwks_uri);

    const next = new Map<string, TeamsSigningKey>();
    for (const jwk of jwks.keys) {
      if (jwk.kty !== 'RSA' || !jwk.kid) continue;
      try {
        const publicKey = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
        next.set(jwk.kid, { publicKey, endorsements: jwk.endorsements });
      } catch (err) {
        console.error(`[teams] skipping unparseable signing key ${jwk.kid}:`, err);
      }
    }

    this.cache = next;
    this.lastRefreshedAt = Date.now();
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return (await res.json()) as T;
}
