// Telegram inbound webhook verification.
//
// TELEGRAM-SPECIFIC and unlike the other two surfaces in this project: there is NO
// body signature. When the webhook is registered (`setWebhook`) with a `secret_token`,
// Telegram echoes that exact string back in the `X-Telegram-Bot-Api-Secret-Token`
// header on every delivery. Verification is therefore a constant-time equality check
// of a shared secret, not an HMAC over the raw body (contrast
// src/channels/webex-messaging/signature.ts, HMAC-SHA1, and the WxCC verifier in
// src/core/webhooks/, HMAC-SHA256). See docs/telegram-webhooks.md.
//
// Consequence worth knowing: the body itself is not authenticated, so the secret is
// the only integrity check. Keep it out of logs and rotate it by calling setWebhook
// again with a new `secret_token`.

import { timingSafeEqual } from 'node:crypto';

/** HTTP header carrying the secret (Node lower-cases incoming header names). */
export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/**
 * True iff `headerValue` equals the configured `secret`.
 *
 * Fails closed when either side is empty: an unset TELEGRAM_WEBHOOK_SECRET must
 * reject everything rather than accept any request that also omits the header.
 */
export function verifyTelegramSecretToken(headerValue: string | undefined, secret: string): boolean {
  if (!headerValue || !secret) return false;

  const provided = Buffer.from(headerValue, 'utf8');
  const expected = Buffer.from(secret, 'utf8');
  // timingSafeEqual throws on a length mismatch; a length difference is already a
  // definitive non-match and leaks nothing about the secret's content.
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
