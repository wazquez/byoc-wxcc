// Teams inbound webhook (Bot Framework messaging endpoint) route.
//
// The route itself handles only transport concerns — same split as the Webex
// Messaging route (src/channels/webex-messaging/webhook-route.ts): capture the
// raw body, hand it to the adapter to verify + parse, keep all messaging logic
// out of here. This shape is generic (every channel's route looks like this);
// what's genuinely Teams-specific is INSIDE the adapter (TODO: JWT verification
// against Microsoft's public keys, not an HMAC secret — see
// docs/teams-webhooks.md and the TODOs in adapter.ts / signature.ts).
//
// Acknowledge fast, process async: Bot Framework retries on non-2xx, and the
// adapter's parse step may still be a TODO stub (throws) until implemented —
// either way we don't want to block the response on it.

import express, { type Router } from 'express';
import type { ChannelAdapter, RawInboundRequest } from '../../core/channel-adapter';
import type { InboundMessageHandler } from '../../core/orchestration';

export function teamsWebhookRoute(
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

    // Verify (TODO in adapter.ts: JWT bearer validation). A failure means it isn't
    // genuinely from the Bot Framework/Teams (or app ID is misconfigured) — reject.
    if (!adapter.verifyInboundWebhook(raw)) {
      console.warn(`[inbound] ${adapter.channelId} verification FAILED — rejecting 401`);
      res.status(401).send('invalid token');
      return;
    }

    // Acknowledge immediately, then process out of band.
    res.status(202).send();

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
