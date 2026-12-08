# Telegram Bot API — Webhooks

- **Source:** https://core.telegram.org/bots/api (Update, Message, setWebhook, sendMessage, getFile),
  https://core.telegram.org/bots/webhooks, https://core.telegram.org/bots/faq,
  https://core.telegram.org/bots/api-changelog
- **Captured:** 2026-12-08, against **Bot API 10.5** (released 2026-11-22; the pages carry no "last updated" line, so the changelog is the freshness marker)
- **Capture caveats:** the JSON examples below are *constructed from the documented schema*, not copied from live traffic. Items the capture could not confirm are collected under "Not confirmed — re-fetch before relying on it". Treat those as open, not settled.

Telegram's webhook model is much simpler than Webex's or Teams': one bot token, one `setWebhook` call, and each update is a plain JSON POST. There is **no HMAC body signature**. Authenticity rests on a shared secret header (plus, optionally, a secret URL path).

## Relevant resource for this project: `message` updates in a private chat

A customer talks to the bot in a **private (1:1) chat**. That mirrors the Webex design (one dedicated 1:1 space per customer, no mention parsing): in a private chat the bot sees every message, and `chat.id` is the conversation ID. In groups, bots with privacy mode on only see commands, replies to the bot, and a few other cases — avoid groups for this build.

Mapping for the correlation store: one Telegram `chat.id` <-> one active WxCC task.

## Registering the webhook

`POST https://api.telegram.org/bot<TOKEN>/setWebhook` (JSON or form body):

```json
{
  "url": "https://example.com/webhooks/telegram",
  "secret_token": "a-random-string_of-A-Za-z0-9_-chars",
  "allowed_updates": ["message"],
  "max_connections": 10,
  "drop_pending_updates": true
}
```

| Parameter | Explanation |
| --- | --- |
| `url` | HTTPS URL for updates. Empty string removes the webhook. |
| `certificate` | Public-key certificate (multipart `InputFile`, PEM) — only for self-signed setups. Not needed behind Cloud Run. |
| `ip_address` | Fixed IP to use instead of DNS resolution. Optional. |
| `max_connections` | 1–100, default 40. Concurrent delivery connections. |
| `allowed_updates` | Update types to receive. Empty list = all except `chat_member`, `message_reaction`, `message_reaction_count`. If omitted, the **previous setting is kept**. Does not affect updates already queued. |
| `drop_pending_updates` | Discard the backlog. Useful when re-pointing a dev webhook. |
| `secret_token` | 1–256 chars, only `A-Z a-z 0-9 _ -`. Echoed back in a request header (below). **Use this.** |

Other facts:

- **Ports:** 443, 80, 88, 8443 only. **HTTPS required** (TLS 1.2+). Cloud Run on 443 is fine.
- **IPv4 only** — Telegram does not deliver webhooks over IPv6.
- **Redirects are not supported** — the URL must answer directly.
- Telegram's source ranges are `149.154.160.0/20` and `91.108.4.0/22`; the docs warn these can change, so do not rely on IP allow-listing as the only check.
- **Webhook and `getUpdates` are mutually exclusive.** While a webhook is set, `getUpdates` fails. Call `deleteWebhook` to go back to polling.
- Registration is a one-time, out-of-band call, like the Webex webhook and the WxCC subscriptions. `getWebhookInfo` shows state: `url`, `has_custom_certificate`, `pending_update_count`, `ip_address`, `last_error_date`, `last_error_message`, `last_synchronization_error_date`, `max_connections`, `allowed_updates`. Check `last_error_message` first when nothing arrives.

## Handling requests from Telegram (payload shape)

Every delivery is an HTTP POST with a JSON body that is an [`Update`](https://core.telegram.org/bots/api#update): `update_id` plus **exactly one** optional payload field (`message`, `edited_message`, `callback_query`, `my_chat_member`, ...). There is no wrapper envelope like Webex's `resource`/`event`/`data`.

### Text message in a private chat

```json
{
  "update_id": 10000,
  "message": {
    "message_id": 1365,
    "from": {
      "id": 1111111,
      "is_bot": false,
      "first_name": "Test",
      "last_name": "User",
      "username": "testuser",
      "language_code": "en"
    },
    "chat": {
      "id": 1111111,
      "type": "private",
      "first_name": "Test",
      "last_name": "User",
      "username": "testuser"
    },
    "date": 1441645532,
    "text": "/start",
    "entities": [{ "type": "bot_command", "offset": 0, "length": 6 }]
  }
}
```

### Photo message (constructed; IDs are placeholders)

```json
{
  "update_id": 10001,
  "message": {
    "message_id": 1366,
    "from": { "id": 1111111, "is_bot": false, "first_name": "Test", "username": "testuser" },
    "chat": { "id": 1111111, "type": "private", "first_name": "Test", "username": "testuser" },
    "date": 1441645600,
    "photo": [
      { "file_id": "<id-small>", "file_unique_id": "<uid-small>", "width": 90, "height": 51, "file_size": 1500 },
      { "file_id": "<id-large>", "file_unique_id": "<uid-large>", "width": 1280, "height": 720, "file_size": 180000 }
    ],
    "caption": "look at this"
  }
}
```

**Update fields that matter here:**

| Field | Explanation |
| --- | --- |
| `update_id` | Monotonic-ish sequence number. Use it to **dedupe retries** and restore order. If no updates occur for a week or more, the next id is chosen randomly rather than sequentially — do not assume `+1`. |
| `message` | A new message. The only update type we need (`allowed_updates: ["message"]`). |
| `edited_message` | An edit of an earlier message. Ignore for now (or filter it out via `allowed_updates`). |
| `my_chat_member` | In private chats, fires **only when the user blocks or unblocks the bot**. The documented block signal. |

**`message` fields:**

| Field | Type | Explanation |
| --- | --- | --- |
| `message_id` | Integer | Unique **within the chat**, not globally. Dedupe on `(chat.id, message_id)`, or `update_id`. |
| `date` | Integer | Unix time in **seconds**. WxCC's `timestampEpoch` wants **milliseconds** — multiply by 1000. |
| `from` | User | Sender. `id`, `is_bot`, `first_name`, optional `last_name`, `username`, `language_code`. |
| `chat` | Chat | `id` (Integer), `type` (`private`/`group`/`supergroup`/`channel`), optional `first_name`, `last_name`, `username`, `title`. In a private chat `chat.id` equals `from.id`. |
| `text` | String, optional | UTF-8 plaintext. **Present directly in the webhook.** |
| `entities` | Array, optional | Formatting/commands over `text`. `offset`/`length` are in **UTF-16 code units**, not characters or bytes. |
| `caption` / `caption_entities` | optional | Text that accompanies media. Media messages have `caption`, not `text`. |
| `photo` | Array of PhotoSize | Same photo in several sizes. **Ordering is not documented** — pick by comparing `width`×`height`. |
| `document`, `voice`, `audio`, `video`, `animation`, `video_note`, `sticker` | objects, optional | Each carries `file_id`, `file_unique_id`, usually `file_size`; documents and others add `file_name`, `mime_type`. |
| `reply_to_message` | Message, optional | Present when the user replies to a message. It does not nest further. |
| `edit_date` | Integer, optional | Only on edited messages. |

Customer display name: unlike Webex, **no extra People-API call is needed.** Build `senderName` from `from.first_name` + `from.last_name`; fall back to `username`, then `from.id`. Note `username` is optional and often absent.

## Message text fetch API

**Not needed.** Unlike Webex Messaging (which omits text because of E2E encryption and requires `GET /v1/messages/{id}`), the Telegram webhook carries `text`/`caption` and `entities` inline. The inbound flow is **one hop**: webhook -> normalize -> WxCC Create Task / Append.

Only **media** needs a follow-up call: the update gives a `file_id`, and the bytes require `getFile`.

### Getting file bytes

1. `POST https://api.telegram.org/bot<TOKEN>/getFile` with `{"file_id": "..."}` -> returns a `File` with `file_id`, `file_unique_id`, optional `file_size`, optional `file_path`.
2. Download from `https://api.telegram.org/file/bot<TOKEN>/<file_path>`.

- **The download URL contains the bot token**, so it must never be handed to WxCC or logged. WxCC needs a public, no-auth HTTPS URL, so re-host through `FileRelay` (core) exactly as the Webex adapter does.
- The link is valid for **at least 1 hour**; call `getFile` again once it expires.
- **20 MB download cap** on the hosted Bot API server.
- `getFile` may not preserve the original filename and MIME type. Take them from the `Message` object (`document.file_name`, `document.mime_type`).

## Authenticating requests (secret-token verification)

> **This is not an HMAC scheme.** Telegram does not sign the body. Do not write HMAC-SHA1/SHA256 verification for this adapter; it would never match.

- When calling `setWebhook`, supply `secret_token`.
- Every delivery then carries the header **`X-Telegram-Bot-Api-Secret-Token`** whose value is that exact secret.
- Verify: read the header, compare it to the configured secret with a **constant-time comparison** (`crypto.timingSafeEqual`, after checking lengths match), and reject with `401` on a missing or mismatched value. Do this **before** parsing the JSON.
- Because there is no body signature, the secret is the only integrity check: a leaked secret allows forged updates, and the body itself cannot be authenticated. Keep it in `.env` (e.g. `TELEGRAM_WEBHOOK_SECRET`) and never commit it. Rotating = call `setWebhook` again with a new `secret_token` and update the env var.
- Telegram's FAQ also recommends a **secret path** in the URL (e.g. `/webhooks/telegram/<random>`) as an extra layer. Optional; the header check is the required one.
- Body parsing: the existing `express.raw(...)` route pattern still works; the raw body just is not needed for hashing here, only for `JSON.parse` after the header passes.

## Sending replies back to users

`POST https://api.telegram.org/bot<TOKEN>/sendMessage`, JSON body:

```json
{
  "chat_id": 1111111,
  "text": "Hello from the contact center agent.",
  "reply_parameters": { "message_id": 1365 }
}
```

| Parameter | Explanation |
| --- | --- |
| `chat_id` | Integer or String. Use the stored `chat.id`. |
| `text` | **Required.** 1–4096 characters *after entities parsing*. |
| `parse_mode` | `MarkdownV2` or `HTML`. **Omit it** to send agent text as literal plaintext (recommended — see quirks). |
| `entities` | Alternative to `parse_mode`: explicit formatting entities. |
| `link_preview_options` | `is_disabled`, `url`, `prefer_small_media`, `prefer_large_media`, `show_above_text`. Set `{"is_disabled": true}` to stop URL previews. |
| `reply_parameters` | `message_id` (required unless ephemeral), optional `chat_id`, `allow_sending_without_reply`, `quote`. Not needed for a relay; omit. |
| `disable_notification`, `protect_content` | Optional flags. |

Success response: `{"ok": true, "result": { ...Message... }}`.

**Auth is the token in the URL path**, not a header — `https://api.telegram.org/bot<TOKEN>/METHOD`. Anything that logs outbound URLs will log the token; scrub it.

### Sending files (for a later attachments pass)

`sendPhoto`, `sendDocument` (and `sendVoice`, `sendVideo`, ...) take `chat_id`, the file (`photo`/`document`), and an optional `caption` (0–1024 chars after entities parsing). Three ways to supply the file: an existing `file_id` (no limits), an HTTP URL Telegram fetches, or **multipart upload**.

| Method | Limit |
| --- | --- |
| Multipart upload, photos | 10 MB |
| Multipart upload, other files | 50 MB |
| By URL, photos | 5 MB |
| By URL, other files | 20 MB |
| `sendDocument` by URL | Only `.PDF` and `.ZIP` work |
| `sendVoice` | `audio/ogg`, at most 1 MB |

The `sendPhoto`/`sendDocument` parameter tables were captured in summary form (see "Not confirmed"). `capabilities.attachments` can ship as `false` first, as the Teams adapter did.

## Quirks and gotchas

- **Rate limits** (FAQ): about **1 message per second per chat**; short bursts are tolerated and then 429s follow. **20 messages/minute** in a group. About **30 messages/second** across all chats on a free-tier broadcast. A one-to-one agent chat will not hit these, but a flow that sends several messages back-to-back might.
- **429 handling:** error bodies may include `parameters.retry_after` (seconds). Honor it before retrying. (Paraphrased from a model summary, not verbatim — verify.)
- **Error shape:** `{"ok": false, "error_code": <int>, "description": "...", "parameters": {...}}`. HTTP status mirrors `error_code`. Telegram says the exact contents of `error_code` and `description` may change, so match on code classes and not on description text. `parameters.migrate_to_chat_id` appears when a group is upgraded to a supergroup.
- **Bot blocked by the user:** expect a `403` from send methods and a `my_chat_member` update. The exact description string was **not confirmed**. On either signal, treat the chat as unreachable: log it, and do not retry. (Consider ending the WxCC task — a design decision, not yet made.)
- **Text limits:** 4096 chars per message. A longer agent reply must be **split** by the adapter (core does not do this). Split on paragraph/word boundaries, and count in the same unit Telegram counts (after entities parsing; stay conservative with UTF-16 length).
- **Offsets are UTF-16:** `entities[].offset/length` are UTF-16 code units. JavaScript string indexes are also UTF-16, so slicing works directly; byte or code-point math will drift on emoji.
- **Formatting and escaping:** with `MarkdownV2`, these characters must be backslash-escaped outside entities: `_ * [ ] ( ) ~ ` > # + - = | { } . !` and `\`. With `HTML`, `<`, `>`, `&` must become `&lt; &gt; &amp;`. A single unescaped character makes the **whole send fail with a 400**. Agent text is arbitrary, so **send without `parse_mode`** unless there is a reason to format. Legacy `Markdown` mode exists but is discouraged.
- **Retries and idempotency:** a non-2xx response makes Telegram retry later; the attempt count and timing are not documented. Return `200` quickly and **dedupe on `update_id`**, as the same update may arrive again after a timeout. Pending updates are kept at most **24 hours**.
- **Ordering:** no ordering guarantee is documented. `update_id` can restore sequence, but note the random-restart rule above. With `max_connections` > 1, updates for one chat may be processed concurrently; set it low (e.g. 1–10) if strict per-chat ordering matters in the demo.
- **Slash commands:** the first thing a user does is send `/start`. It arrives as an ordinary text message with a `bot_command` entity. Decide whether the adapter swallows it (and replies with a greeting) or forwards it as the first customer message; otherwise every new customer's task opens with the text "/start". Commands can also arrive as `/cmd@botname`.
- **Webhook response body:** Telegram allows replying to a webhook POST with a JSON body naming a `method`, which performs a call in the response. Do not use it: Telegram cannot confirm it succeeded. Always acknowledge with an empty `200`.
- **Private chat only:** the adapter should ignore updates where `chat.type !== "private"`. In groups, privacy mode hides most messages anyway, and mention parsing is deliberately out of scope.
- **Bots can't initiate:** a bot cannot message a user who has never started it. That fits the BYOC flow (the customer always speaks first).
- **`getMe`** (verify the token at boot) returns the bot's `id` and `username`; useful for a startup log line next to the webhook URL log.

## Mapping to the `ChannelAdapter` contract

For whoever implements `src/channels/telegram/`:

| Contract concern | Telegram answer |
| --- | --- |
| Verify inbound | Constant-time compare of `X-Telegram-Bot-Api-Secret-Token` to `TELEGRAM_WEBHOOK_SECRET`. No HMAC. |
| Parse inbound | `update.message` only; skip anything else with a `200`. `text` or `caption` straight from the body. |
| External conversation ID | `String(message.chat.id)` |
| Sender ID / name | `String(from.id)`; name from `first_name` + `last_name`, else `username` |
| Message ID (dedupe) | `update_id`, or `(chat.id, message_id)` |
| Timestamp | `message.date * 1000` |
| Send reply | `sendMessage`, no `parse_mode`, split at 4096, previews off |
| Attachments | Start with `false`. Later: `getFile` -> re-host through `FileRelay`; outbound by multipart upload |
| Per-conversation cache | None needed: `chat_id` is the only thing required to reply. (See the Teams doc's serviceUrl bug writeup before adding any cache.) |

## Not confirmed — re-fetch before relying on it

1. **Webhook retry policy** (count, backoff) and any required response body for a normal acknowledgement.
2. **Any body signature.** Not documented in any page read; "not documented" is not the same as "confirmed absent".
3. **`sendPhoto` / `sendDocument` parameter tables** — captured from a summary, not verbatim.
4. **Verbatim `ResponseParameters`** (`retry_after`, `migrate_to_chat_id`) wording.
5. **Bot-blocked `403` description string** and other error description strings.
6. **`/start` deep-link payload** format and length (`t.me/<bot>?start=<param>`).
7. **`Sticker` object table** (not reached).
8. **Paid-broadcast thresholds:** the FAQ says 100,000 Stars and 100,000 monthly active users; the API page says 10,000 Stars. Irrelevant for this project, but the two pages disagree.
9. **Update ordering guarantees** — none documented.

## Related links referenced by this page (not yet captured)

- [Bot API reference](https://core.telegram.org/bots/api)
- [Webhooks guide](https://core.telegram.org/bots/webhooks)
- [Bots FAQ (limits)](https://core.telegram.org/bots/faq)
- [Bot API changelog](https://core.telegram.org/bots/api-changelog)
- [Creating a bot with @BotFather](https://core.telegram.org/bots/features#botfather)
