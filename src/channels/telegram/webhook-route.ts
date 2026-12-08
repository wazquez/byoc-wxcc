// Telegram inbound webhook route.
//
// Transport concerns only — same split as the Webex Messaging and Teams routes:
// capture the raw body, hand it to the adapter to verify + parse, keep all messaging
// logic out of here. This shape is generic (every channel's route looks like this);
// what's Telegram-specific lives INSIDE the adapter (TODO: compare the
// X-Telegram-Bot-Api-Secret-Token header to the configured secret — there is no
// body HMAC; see docs/telegram-webhooks.md).
//
// Acknowledge fast, process async: Telegram retries non-2xx responses, so we answer
// 200 with an empty body (NOT a JSON "method" reply — Telegram can't confirm those
// succeeded) and do the work after. Telegram only needs a 2xx, unlike Teams' 202.

import express, { type Router } from 'express';
import type { ChannelAdapter, RawInboundRequest } from '../../core/channel-adapter';
import type { InboundMessageHandler } from '../../core/orchestration';

export function telegramWebhookRoute(
  adapter: ChannelAdapter,
  onInboundMessage: InboundMessageHandler,
): Router {
  const router = express.Router();

  // express.raw gives us req.body as a Buffer — the untouched request bytes.
  router.post('/', express.raw({ type: () => true }), (req, res) => {
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    // Parse for the adapter's use, but only trust it after verification.
    let parsed: unknown;
    try {
      parsed = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
    } catch {
      parsed = {};
    }

    const raw: RawInboundRequest = { headers: req.headers, rawBody, body: parsed };

    // A failure means the secret header is missing/wrong — not from our setWebhook.
    if (!adapter.verifyInboundWebhook(raw)) {
      console.warn(`[inbound] ${adapter.channelId} verification FAILED — rejecting 401`);
      res.status(401).send('invalid secret token');
      return;
    }

    res.status(200).send();

    void (async () => {
      try {
        const message = await adapter.parseInboundEvent(raw);
        if (message) await onInboundMessage(adapter.channelId, message);
      } catch (err) {
        console.error(`[${adapter.channelId}] inbound processing failed:`, err);
      }
    })();
  });

  return router;
}
