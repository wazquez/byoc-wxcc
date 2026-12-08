# Telegram Channel Implementation

> **Status: implemented, unit-tested, and confirmed live for text in both directions
> (Dec 2026).** A customer message reached an agent as a WxCC task and the agent's reply
> arrived in the Telegram chat. Everything below describes what the code does. Anything
> marked *unverified* comes from `docs/telegram-webhooks.md` (a spec capture, with
> constructed examples) and has not been exercised live: edits, groups, the blocked-bot
> `403`, `429` retry, replies over 4096 characters, and the `/start` swallow. Record any
> surprises here, the way `docs/teams-webhooks.md` records its live discrepancies.

## Overview

**Channel ID:** `telegram` (configured in Control Hub's Custom Messaging channel name;
sourced from `TELEGRAM_CHANNEL_NAME`, see `src/config.ts`). The `ENABLED_CHANNELS` slug is
also `telegram`, but the two are independent: the slug is fixed in code, the channel name
must match Control Hub.

**Implementation files:**
- `src/channels/telegram/adapter.ts` — implements the `ChannelAdapter` contract
- `src/channels/telegram/client.ts` — Bot API client (`sendMessage`, 429 retry) and the 4096-character text splitter
- `src/channels/telegram/signature.ts` — inbound secret-header verification
- `src/channels/telegram/webhook-route.ts` — Express route handler for inbound updates
- `src/channels/telegram/manifest.ts` — channel metadata (ID, capabilities)

**Declared capabilities:**
- Attachments: **false**. Inbound media is dropped (a caption is kept as the text) and
  outbound attachments are dropped with a console warning, not silently. See "Known
  limitations" and "Attachments across channels" in `docs/architecture-multi-channel.md`
  before building this: Telegram's download URLs embed the bot token, so inbound files
  would need `FileRelay` re-hosting.

## Inbound: Telegram to WxCC

### Webhook envelope

Every delivery is a Telegram [`Update`](https://core.telegram.org/bots/api#update): an
`update_id` plus exactly one payload field (`message`, `edited_message`, `my_chat_member`,
...). There is no wrapper envelope like Webex's `resource`/`event`/`data`. Full captured
payload JSON, source and capture date: [`../telegram-webhooks.md`](../telegram-webhooks.md).

### Signature verification (NOT HMAC)

**No body signature exists.** When the webhook is registered with `setWebhook`'s
`secret_token`, Telegram echoes that string in the `X-Telegram-Bot-Api-Secret-Token` header
on every delivery. `verifyInboundWebhook` compares the header to `TELEGRAM_WEBHOOK_SECRET`
with `crypto.timingSafeEqual` (`signature.ts`).

- Fails closed: an empty configured secret rejects everything, including header-less requests.
- A mismatch returns `401` from the route before any parsing.
- Because the body is not authenticated, the secret is the only integrity check. Keep it
  out of logs; rotate by calling `setWebhook` again with a new `secret_token` and updating
  the env var.
- The three verification surfaces in this project are independent: Webex Messaging
  (HMAC-SHA1, `X-Spark-Signature`), WxCC (HMAC-SHA256, `X-WebexCC-Signature`), Telegram
  (shared-secret header). Do not share code between them.

### Parsing the inbound message

`parseInboundEvent` is a single step: **text and the sender's name arrive inline**, so
there is no follow-up fetch (Webex needs `GET /v1/messages/{id}`) and no People-API call.

It returns `null` (the route then does nothing) for:
- any update without a `message` (`edited_message`, `my_chat_member`, `callback_query`, ...);
- any chat whose `type` is not `private` (groups, supergroups, channels);
- a sender with `is_bot: true`;
- a message with no `text` and no `caption` (a photo with no caption, a sticker, ...),
  logged as a warning so a missing message is explainable;
- a bare `/start` (optionally `/start@botname`); see below.

Otherwise it produces:

| `NormalizedInboundMessage` | Source |
| --- | --- |
| `externalConversationId` | `String(message.chat.id)` |
| `senderId` | `String(message.from.id)` (Telegram has no email) |
| `senderName` | `first_name` + `last_name`, falling back to `username`, else `undefined` (core then falls back to `senderId`) |
| `text` | `message.text`, else `message.caption` |
| `attachments` | always `[]` for now |
| `timestamp` | `message.date * 1000` (Telegram gives epoch **seconds**, WxCC wants **milliseconds**) |

### The `/start` decision

Every Telegram user's first action is pressing "Start", which arrives as the literal text
`/start`. Forwarding it would open every WxCC task with "/start" in front of the agent.
A bare `/start` is therefore swallowed and the customer's next message opens the task.
A deep link such as `/start promo42` is forwarded unchanged. The trade-off: the customer
gets no greeting. If you want one, send it from the adapter at that point, or from the
WxCC flow once the task exists.

### Conversation mapping

**One private (1:1) chat per customer**, the same model as Webex's direct space: every
message is visible to the bot with no mention parsing. `chat.id` is the stable
conversation ID and maps to one WxCC task. The bot never receives its own messages as
updates, so there is no echo-loop filter (Webex needs one).

No per-conversation cache is needed: `chat_id` is all `sendMessage` requires. (Contrast
Teams, which must remember a per-conversation `serviceUrl`.)

## Outbound: WxCC to Telegram

When an agent replies, the middleware receives an OUTBOUND `task-message:appended` event
on `/webhooks/wxcc`; core finds the owning channel and calls
`sendOutboundMessage(chatId, message)`.

**Implementation:** `src/channels/telegram/client.ts` -> `POST https://api.telegram.org/bot<TOKEN>/sendMessage`

- **Body:** `{ chat_id, text, link_preview_options: { is_disabled: true } }`. No
  `parse_mode`: agent text is arbitrary, and one unescaped character under MarkdownV2 or
  HTML fails the whole send with a 400. Link previews are off so a pasted URL doesn't
  expand into a card.
- **Length:** Telegram accepts 1 to 4096 characters per message. Longer replies are split
  by `splitTelegramText` at a paragraph, then line, then space boundary (only if that is
  in the back half of the window; otherwise a hard split), never inside a surrogate pair.
  Chunks are sent sequentially, in order.
- **Rate limiting:** about one message per second per chat. A `429` is retried up to twice,
  waiting `parameters.retry_after` seconds, capped at 30 s. *Unverified:* the exact
  `retry_after` wording came from a summary of Telegram's docs.
- **Failures:** any other non-2xx throws `TelegramApiError` (status plus Telegram's
  `description`). The token is never included in an error message, since it is part of
  the URL.
- **Blocked bot:** a `403` (the customer blocked the bot) is not retried; core logs it
  and the WxCC task stays open. Whether to end the task is an open design decision.
- **Attachments:** dropped with a warning; the text still goes out. An attachments-only
  reply sends nothing.

## Configuration

| Env var | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather (part of every API URL, so never log URLs) |
| `TELEGRAM_WEBHOOK_SECRET` | `secret_token` given to `setWebhook`; 1 to 256 chars of `A-Za-z0-9_-` |
| `TELEGRAM_CHANNEL_NAME` | Control Hub Custom Messaging channel name (default `telegram`) |
| `TELEGRAM_BUSINESS_ADDRESS` | This channel's own asset business address (Create Task `destination.address`) |

Enable with `ENABLED_CHANNELS` (slug `telegram`; unset = all channels). Inbound path:
`POST /webhooks/telegram`. A disabled channel's route is not mounted (404) and its env
vars are not read.

**Registering the webhook** is a manual, out-of-band step (this service has no Telegram
client for it). The command, with the `getWebhookInfo` check, is in `.env.example`.
Constraints: HTTPS only, ports 443/80/88/8443, IPv4 only, no redirects; `getUpdates`
stops working while a webhook is set. Use `allowed_updates=["message"]` so other update
types never arrive.

**Cloud Run:** `.env` is not deployed. Set the four variables on the service separately.

**Control Hub:** a Custom Messaging channel, asset, entry point and flow for Telegram must
exist, and `TELEGRAM_BUSINESS_ADDRESS` must be that asset's address, or Create Task fails
with `CHANNEL_ASSET_UNDEFINED`. Never reuse another channel's value.

## Known limitations

- **Text only.** No inbound media and no outbound attachments. Planned approach when
  added: inbound via `getFile` then `FileRelay.stage` (Telegram's download URL contains the
  bot token, so WxCC can't fetch it directly; 20 MB download cap); outbound via multipart
  upload (10 MB photos, 50 MB other files).
- **Private chats only.** Group messages are ignored; groups would need mention and
  privacy-mode handling.
- **No greeting on `/start`**, by design (see above).
- **Edits are ignored.** An edited message is not re-sent to WxCC.
- **Blocked-bot handling** is log-only; the WxCC task is not ended.
- **No retry/idempotency on inbound.** Telegram retries a non-2xx delivery, and the route
  answers `200` before processing, so a failure after the ack is not redelivered. A
  duplicate delivery (after a timeout) would be forwarded twice; `update_id` is available
  for dedupe if that shows up in practice.
- **Partly live-verified.** The text round trip works against real Telegram (the secret
  header and the inbound payload shape were accepted as documented). Error bodies, the
  `429` shape and the blocked-bot `403` text still come from the spec capture. Open spec
  questions are listed in `../telegram-webhooks.md` under "Not confirmed".

## See also

- [`../telegram-webhooks.md`](../telegram-webhooks.md) — captured Bot API spec, constructed JSON examples, unconfirmed items
- [`../architecture-multi-channel.md`](../architecture-multi-channel.md) — adapter contract and checklist
- [`webex-messaging.md`](webex-messaging.md), [`teams.md`](teams.md) — the other implemented channels
