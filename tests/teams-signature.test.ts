import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import {
  BOT_FRAMEWORK_ISSUER,
  verifyTeamsActivityToken,
  type TeamsKeyStore,
  type TeamsSigningKey,
} from '../src/channels/teams/signature';
import type { RawInboundRequest } from '../src/core/channel-adapter';

const APP_ID = 'test-app-id';
const KID = 'test-key-1';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

function fakeKeyStore(key: TeamsSigningKey | undefined = { publicKey, endorsements: ['msteams'] }): TeamsKeyStore {
  return { getKey: (kid) => (kid === KID ? key : undefined) };
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signToken(
  payload: Record<string, unknown>,
  opts: { kid?: string; alg?: string; key?: KeyObject } = {},
): string {
  const header = { typ: 'JWT', alg: opts.alg ?? 'RS256', kid: opts.kid ?? KID };
  const headerB64 = base64Url(Buffer.from(JSON.stringify(header)));
  const payloadB64 = base64Url(Buffer.from(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput), opts.key ?? privateKey);
  return `${signingInput}.${base64Url(signature)}`;
}

function validPayload(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: APP_ID,
    iss: BOT_FRAMEWORK_ISSUER,
    nbf: now - 60,
    exp: now + 3600,
    // Lowercase, confirmed against a live token — NOT "serviceUrl" as
    // Microsoft's own docs claim. See the NOTE in signature.ts.
    serviceurl: SERVICE_URL,
    ...overrides,
  };
}

function rawWithToken(token: string | undefined, body: Record<string, unknown> = {}): RawInboundRequest {
  const fullBody = { serviceUrl: SERVICE_URL, channelId: 'msteams', ...body };
  const rawBody = Buffer.from(JSON.stringify(fullBody));
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    rawBody,
    body: fullBody,
  };
}

describe('verifyTeamsActivityToken', () => {
  it('accepts a correctly signed, in-policy token', () => {
    const token = signToken(validPayload());
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      true,
    );
  });

  it('rejects a missing Authorization header', () => {
    expect(
      verifyTeamsActivityToken(rawWithToken(undefined), { expectedAudience: APP_ID, keyStore: fakeKeyStore() }),
    ).toBe(false);
  });

  it('rejects a malformed bearer token (not 3 JWT segments)', () => {
    expect(
      verifyTeamsActivityToken(rawWithToken('not-a-jwt'), { expectedAudience: APP_ID, keyStore: fakeKeyStore() }),
    ).toBe(false);
  });

  it('rejects an unknown signing key id', () => {
    const token = signToken(validPayload(), { kid: 'some-other-kid' });
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it('rejects a token signed by a DIFFERENT private key (bad signature)', () => {
    const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const token = signToken(validPayload(), { key: attacker.privateKey });
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it('rejects a tampered payload (signature no longer matches)', () => {
    const token = signToken(validPayload());
    const [h, , s] = token.split('.');
    const tamperedPayload = base64Url(Buffer.from(JSON.stringify(validPayload({ aud: 'someone-else' }))));
    const tampered = `${h}.${tamperedPayload}.${s}`;
    expect(
      verifyTeamsActivityToken(rawWithToken(tampered), { expectedAudience: APP_ID, keyStore: fakeKeyStore() }),
    ).toBe(false);
  });

  it('rejects the wrong issuer', () => {
    const token = signToken(validPayload({ iss: 'https://evil.example' }));
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it('rejects the wrong audience', () => {
    const token = signToken(validPayload({ aud: 'some-other-app-id' }));
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it('rejects an expired token', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signToken(validPayload({ exp: now - 1000 }));
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it('rejects a not-yet-valid token (nbf in the future, beyond skew)', () => {
    const now = Math.floor(Date.now() / 1000);
    const token = signToken(validPayload({ nbf: now + 1000 }));
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });

  it("rejects when the token's serviceUrl claim doesn't match the request body's serviceUrl", () => {
    const token = signToken(validPayload());
    const raw = rawWithToken(token, { serviceUrl: 'https://different.example/' });
    expect(verifyTeamsActivityToken(raw, { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(false);
  });

  it("rejects when the key's endorsements don't cover this activity's channelId", () => {
    const token = signToken(validPayload());
    const key: TeamsSigningKey = { publicKey, endorsements: ['directline'] };
    expect(
      verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore(key) }),
    ).toBe(false);
  });

  it('accepts when the key has no endorsements restriction at all', () => {
    const token = signToken(validPayload());
    const key: TeamsSigningKey = { publicKey };
    expect(
      verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore(key) }),
    ).toBe(true);
  });

  it('rejects a non-RS256 alg header', () => {
    const token = signToken(validPayload(), { alg: 'none' });
    expect(verifyTeamsActivityToken(rawWithToken(token), { expectedAudience: APP_ID, keyStore: fakeKeyStore() })).toBe(
      false,
    );
  });
});
