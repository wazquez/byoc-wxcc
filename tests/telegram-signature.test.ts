import { describe, it, expect } from 'vitest';
import { verifyTelegramSecretToken } from '../src/channels/telegram/signature';
import { createTelegramAdapter } from '../src/channels/telegram/adapter';
import type { RawInboundRequest } from '../src/core/channel-adapter';

const SECRET = 'telegram_secret-Token_123';

describe('verifyTelegramSecretToken (shared-secret header, no HMAC)', () => {
  it('accepts the exact secret', () => {
    expect(verifyTelegramSecretToken(SECRET, SECRET)).toBe(true);
  });

  it('rejects a wrong secret of the same length', () => {
    expect(verifyTelegramSecretToken('telegram_secret-Token_124', SECRET)).toBe(false);
  });

  it('rejects a wrong-length value without throwing', () => {
    // timingSafeEqual would throw on a length mismatch; the guard must catch it.
    expect(verifyTelegramSecretToken('short', SECRET)).toBe(false);
  });

  it('rejects a missing header', () => {
    expect(verifyTelegramSecretToken(undefined, SECRET)).toBe(false);
  });

  it('fails closed when the configured secret is empty', () => {
    // An unset TELEGRAM_WEBHOOK_SECRET must not let header-less requests through.
    expect(verifyTelegramSecretToken(undefined, '')).toBe(false);
    expect(verifyTelegramSecretToken('', '')).toBe(false);
    expect(verifyTelegramSecretToken('anything', '')).toBe(false);
  });
});

describe('telegram adapter verifyInboundWebhook', () => {
  const adapter = createTelegramAdapter({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: {} as any,
    webhookSecret: SECRET,
    channelId: 'telegram',
  });
  const req = (headers: RawInboundRequest['headers']): RawInboundRequest => ({
    headers,
    rawBody: Buffer.from('{}'),
    body: {},
  });

  it('reads the X-Telegram-Bot-Api-Secret-Token header (Node lower-cases it)', () => {
    expect(adapter.verifyInboundWebhook(req({ 'x-telegram-bot-api-secret-token': SECRET }))).toBe(true);
  });

  it('rejects a missing or wrong header', () => {
    expect(adapter.verifyInboundWebhook(req({}))).toBe(false);
    expect(adapter.verifyInboundWebhook(req({ 'x-telegram-bot-api-secret-token': 'nope' }))).toBe(false);
  });

  it('uses the first value if the header arrives as an array', () => {
    expect(adapter.verifyInboundWebhook(req({ 'x-telegram-bot-api-secret-token': [SECRET] }))).toBe(true);
  });

  it('does NOT accept a Webex-style X-Spark-Signature (different scheme)', () => {
    expect(adapter.verifyInboundWebhook(req({ 'x-spark-signature': SECRET }))).toBe(false);
  });
});
