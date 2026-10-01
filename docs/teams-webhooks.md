# Microsoft Teams — Bot Messaging & Webhooks

- **Sources:**
  - https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0
  - https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference?view=azure-bot-service-4.0
  - https://learn.microsoft.com/en-us/microsoftteams/platform/resources/bot-v3/bot-conversations/bots-conversations (archived, but still the clearest worked example of the inbound schema)
  - https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/rate-limit
  - https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/format-your-bot-messages
- **Captured:** October 2026

## This is not a simple HMAC webhook — read this first

Unlike Webex Messaging (`X-Spark-Signature`, HMAC-SHA1, a `secret` you choose at webhook
creation), Teams doesn't have a standalone "webhooks" product for bot messaging. A Teams
bot is registered as an **Azure Bot resource** (Bot Framework), and Teams delivers
messages to it exactly the way every other Bot Framework channel does: as POSTed
`Activity` JSON objects to your bot's single **messaging endpoint**, authenticated with
**OAuth 2.0 + JWT bearer tokens** issued by Microsoft Entra ID (Azure AD) — not a shared
HMAC secret.

Practical consequence for the adapter contract (`verifyInboundWebhook` /
`sendOutboundMessage` in `src/core/channel-adapter.ts`): "verification" for this channel
means validating a bearer JWT against Microsoft's public signing keys, and "sending a
reply" means calling the Bot Framework Connector REST API with the adapter's own
OAuth access token — there is no shared secret config value analogous to
`WEBEX_MESSAGING_WEBHOOK_SECRET`.

**Prerequisite (out-of-band, like WxCC subscription creation is for this project):** an
Azure Bot resource must already be registered with Teams added as a channel, yielding a
Microsoft App ID + App Password (or managed identity) and a configured messaging
endpoint (`https://<public-base-url>/webhooks/teams` in this project's shape). This repo
would not provision that registration, same spirit as "no Subscriptions API client" for
WxCC.

## Conversation shape used by this project

To mirror the Webex Messaging adapter's "one dedicated 1:1 space per customer" model:
Teams calls this a **`personal`** conversation (`conversation.conversationType ==
"personal"`) — a 1:1 chat between the bot and a single user. No @mention parsing is
needed in personal conversations (same as Webex Direct rooms); @mention stripping is
only required for `channel`/`groupChat` scopes, which this project doesn't use.

Mapping: one Teams `conversation.id` <-> one active WxCC task — same correlation
pattern as `roomId` for Webex Messaging.

## Inbound: the webhook envelope (Activity object)

A full example of an inbound `message` activity in a personal (1:1) chat:

```json
{
  "type": "message",
  "id": "1485983408511",
  "timestamp": "2017-02-01T21:10:07.437Z",
  "localTimestamp": "2017-02-01T14:10:07.437-07:00",
  "serviceUrl": "https://smba.trafficmanager.net/amer/",
  "channelId": "msteams",
  "from": {
    "id": "29:1XJKJMvc5GBtc2JwZq0oj8tHZmzrQgFmB39ATiQWA85gQtHieVkKilBZ9XHoq9j7Zaqt7CZ-NJWi7me2kHTL3Bw",
    "name": "Megan Bowen",
    "aadObjectId": "7faf8ab2-3d56-4244-b585-20c8a42ed2b8"
  },
  "conversation": {
    "conversationType": "personal",
    "id": "a:17I0kl9EkpE1O9PH5TWrzrLNwnWWcfrU7QZjKR0WSfOpzbfcAg2IaydGElSo10tVr4C7Fc6GtieTJX663WuJCc1uA83n4CSrHSgGBj5XNYLcVlJAs2ZX8DbYBPck201w-"
  },
  "recipient": {
    "id": "28:c9e8c047-2a74-40a2-b28a-b162d5f5327c",
    "name": "Teams TestBot"
  },
  "textFormat": "plain",
  "text": "Hello Teams TestBot",
  "entities": [
    {
      "locale": "en-US",
      "country": "US",
      "platform": "Windows",
      "timezone": "America/Los_Angeles",
      "type": "clientInfo"
    }
  ],
  "channelData": {
    "tenant": { "id": "72f988bf-86f1-41af-91ab-2d7cd011db47" }
  },
  "locale": "en-US"
}
```

**Envelope fields relevant to this project:**

| Field | Explanation |
| --- | --- |
| `type` | `"message"` for a user chat message. Other types (`conversationUpdate`, `invoke`, …) arrive on the same endpoint — `parseInboundEvent` must return `null` for anything that isn't a customer message, same as the Webex adapter does for non-`messages`/`created` events. |
| `id` | Activity ID. Needed if replying via the `replyToId`-style endpoint (`POST /v3/conversations/{conversationId}/activities/{activityId}`) rather than send-to-conversation. |
| `serviceUrl` | **The base URL to send replies to — not a fixed constant.** Varies by region/deployment and must be cached per conversation, not hardcoded. Also used as a claim the inbound JWT must match (see verification below). |
| `channelId` | Always the literal string `"msteams"` for this channel (a Bot Framework concept — confusingly, it does NOT mean a Teams channel). |
| `from.id` | Opaque, bot-scoped, encrypted user ID. Stable for this bot, **not** reusable outside it, not a directory identity. This is the correlation key analogous to Webex's `personId`. |
| `from.name` | **Display name is included directly on the inbound activity — no follow-up API call needed.** This is the first concrete difference from Webex Messaging (see "Fetching message text" below). |
| `conversation.id` | The 1:1 conversation identifier — this channel's `resolveExternalConversationId()` value, paired with `channelId` in the correlation store. |
| `conversation.conversationType` | `"personal"` for the 1:1 case this project uses; `"channel"` / `"groupChat"` otherwise (out of scope here). |
| `recipient` | The bot's own identity (id/name) as Teams sees it — mirror this into `from` when building a reply. |
| `text` | **Plaintext is included directly in the payload.** See below — no decrypt/fetch step required. |
| `textFormat` | `"plain"`, `"markdown"`, or `"xml"` — how `text` should be interpreted. |
| `channelData.tenant.id` | Microsoft Entra tenant ID. Not needed for the correlation key itself, but useful if ever scoping multi-tenant deployments. |
| `entities` | Client metadata (locale, platform, timezone) and, in channel/group scopes, `@mention` entities — not used in the 1:1 case. |

## Fetching message text — the inverse of the Webex quirk

Webex Messaging's webhook payload omits `text` (E2E encrypted) and requires a follow-up
`GET /v1/messages/{id}` call. **Teams is the opposite: the plaintext is already in the
webhook payload's `text` field.** There is no follow-up "get message" call for text —
`parseInboundEvent` is a single-payload parse for this channel, simpler than the Webex
adapter's two-call flow.

The one piece of inbound data Teams does *not* include inline is **file attachments**:
inbound file attachments arrive as `attachments[]` entries with a `contentUrl` that is
authenticated and requires the bot's own bearer token to fetch (same shape as WxCC's
outbound signed URLs) — this is exactly the kind of URL `FileRelay.fetch()` exists to
handle, per `docs/architecture-multi-channel.md` → "Attachments across channels."
(Attachment handling itself is out of scope for this capture — flagged here as a
follow-up to verify against the live API before building it, not settled.)

## Signature/authentication verification — JWT, not HMAC

This is the biggest structural difference from the Webex Messaging adapter and the
single most important thing to get right in `verifyInboundWebhook`.

**Scheme:** every request Teams (via the Bot Framework Connector service) sends to the
bot's messaging endpoint carries a bearer JWT in the standard `Authorization` header:

```
Authorization: Bearer eyJhbGciOiJSUzI1NiIsI...
```

There is **no configurable secret** like Webex's webhook `secret` or WxCC's
`WXCC_ASSET_WEBHOOK_SECRET` — verification is entirely against Microsoft's published
public keys, scoped to this bot's own Microsoft App ID.

**Verification steps (all required — partial verification is explicitly called out by
Microsoft as exploitable):**

1. Extract the JWT from the `Authorization: Bearer <token>` header.
2. Fetch the OpenID metadata document (cache this — see below):
   `GET https://login.botframework.com/v1/.well-known/openidconfiguration`
   — its `jwks_uri` field points to the actual signing-key document.
3. Fetch the signing keys:
   `GET https://login.botframework.com/v1/.well-known/keys`
   (JWKS format, each key additionally carrying an `endorsements` array used for the
   channel-ID check in step 4g). **Refresh this cache at least once every 24 hours** —
   Microsoft rotates/adds keys over time; a long-lived cache will eventually reject
   valid tokens.
4. Validate the JWT:
   - a. Signed with `RS256`, using a key found in the JWKS document from step 3.
   - b. `iss` (issuer) claim == `https://api.botframework.com`.
   - c. `aud` (audience) claim == this bot's own Microsoft App ID.
   - d. Token not expired, not used before its `nbf`; allow ~5 minutes clock skew.
   - e. The token's own serviceUrl claim == the `serviceUrl` field on the root of
     the `Activity` object in the request body. (This binds the token to *this
     specific* request, not just "a valid token" — skipping it is a known
     attack vector per Microsoft's own docs.) **CONFIRMED VIA LIVE TESTING: the
     claim name on the actual token is `serviceurl`, all lowercase** — Microsoft's
     own docs (and an earlier pass of this file) call it `serviceUrl`, matching
     the Activity body's own camelCase field, but the real Entra-issued JWT does
     not use that casing. Verifying `token.serviceUrl` (camelCase) against a real
     token silently reads `undefined` and always rejects. Use `serviceurl`
     (lowercase) when reading the JWT payload specifically; the Activity body's
     own `serviceUrl` field is unaffected and stays camelCase as documented.
   - f. If the key's `endorsements` require it for `channelId: "msteams"`, the token
     must carry that endorsement; reject with `403` if absent.
5. Reject (http `401`/`403`) on any failure — **never** expose a bypass/disable flag for
   this check, mirroring the WxCC webhook route's own "no mismatched/missing secret"
   posture.

**Bot Framework Emulator caveat (local dev only):** the Emulator signs its own tokens
using this bot's Entra ID app credentials against a *different* OpenID document
(`https://login.microsoftonline.com/botframework.com/v2.0/.well-known/openid-configuration`).
If local testing via the Emulator is wanted, that's a second, optional verification path
— not needed for the production Teams channel itself, so it's not implemented here
pending need.

## Sending replies back to the user

**Outbound auth is a separate OAuth client-credentials flow** — the bot authenticates to
Microsoft, not the other way around. **The login URL depends on how the Azure Bot app
registration was created — this was under-captured in an earlier pass of this doc, and
matters in practice:**

| Registration type | OAuth login URL |
| --- | --- |
| **Multi-tenant** | `https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token` — `botframework.com` here is a literal fixed string, not a placeholder for a real tenant. |
| **Single-tenant** (Azure's current default for new registrations) | `https://login.microsoftonline.com/{MICROSOFT_TENANT_ID}/oauth2/v2.0/token` — the real Entra tenant ID that owns the registration. |
| User-assigned managed identity | Different mechanism entirely (local MSI token endpoint) — not used by this project. |

Using the wrong one of the first two for a given registration fails the token request
outright. Check which type was chosen in the Azure portal before assuming multi-tenant.
This split **only affects outbound** (this bot calling Teams) — inbound JWT verification
is unaffected either way, since the Connector always signs with issuer
`https://api.botframework.com` regardless of this bot's own registration type (see
"Signature/authentication verification" above).

```http
POST https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token    (multi-tenant)
POST https://login.microsoftonline.com/{MICROSOFT_TENANT_ID}/oauth2/v2.0/token (single-tenant)
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&client_id=<MICROSOFT_APP_ID>&client_secret=<MICROSOFT_APP_PASSWORD>&scope=https%3A%2F%2Fapi.botframework.com%2F.default
```

Response is a standard OAuth bearer token (`expires_in` ~3600s) — cache and refresh
proactively, same pattern as `src/core/wxcc/token-manager.ts` already does for the WxCC
Service App token, just a different token endpoint/scope.

**Sending the actual reply:** `POST` to the conversation's `serviceUrl` (**not** a fixed
Teams API base — always use the value captured from the inbound activity, and
re-verify/update it on each new inbound message since Microsoft documents it as "stable
but can change"):

```http
POST {serviceUrl}/v3/conversations/{conversationId}/activities/{activityId}
Authorization: Bearer <bot's own OAuth access token>
Content-Type: application/json

{
  "type": "message",
  "from": { "id": "<recipient from the inbound activity>" },
  "recipient": { "id": "<from from the inbound activity>" },
  "conversation": { "id": "<conversation.id from the inbound activity>" },
  "replyToId": "<id of the inbound activity>",
  "text": "Thanks for reaching out — an agent will be right with you."
}
```

Field-swap rule when building the reply: `conversation` copied as-is; `from` <->
`recipient` swapped relative to the inbound activity (the bot becomes `from`, the user
becomes `recipient`); `replyToId` set to the inbound activity's `id`. (`POST
.../activities` without the trailing `/{activityId}` — "send to conversation" — works
too and is simpler if a genuine reply-threading UX isn't needed; both are supported by
all channels per Microsoft's docs.)

**Proactive messaging (bot-initiated, no prior inbound message):** not expected to be
needed for this project's flow (every WxCC-originated reply is in response to a customer
message that already created the 1:1 conversation), but documented for completeness
since it's the mechanism that would create the personal conversation in the first place
if ever needed outside a live inbound event:

```http
POST {serviceUrl}/v3/conversations
Authorization: Bearer <bot's own OAuth access token>
Content-Type: application/json

{
  "bot": { "id": "<bot's Microsoft App ID>", "name": "<bot name>" },
  "members": [ { "id": "<user's 29:... Teams ID>" } ],
  "channelData": { "tenant": { "id": "<tenant id>" } },
  "isGroup": false
}
```

Returns a `conversation.id` to store and reuse — this is how `resolveExternalConversationId`
would come into existence for a user the bot is messaging for the first time
unprompted.

## Quirks and gotchas

- **The inbound JWT's serviceUrl claim is lowercase (`serviceurl`), not camelCase** —
  confirmed against a live token during implementation. Microsoft's own authentication
  docs write it as `serviceUrl`, matching the Activity body's own field name, which
  makes it easy to copy that casing straight into the JWT-payload check and have it
  silently fail closed (reads `undefined`, never matches, always rejects — with no
  indication of why unless you log the actual claim names). See
  "Signature/authentication verification" above.
- **The outbound OAuth login URL is NOT one fixed constant** — it depends on whether the
  Azure Bot app registration is multi-tenant or single-tenant (Azure's current default
  for new registrations). See "Sending replies back to the user" above. Easy to miss
  since the Bot Framework's own REST docs lead with the multi-tenant example and bury
  the single-tenant variant in a tab a few lines down.
- **Message size limit: ~100 KB** per activity (text + mentions + reactions, UTF-16
  encoded, **excluding** base64-embedded images), with Microsoft's own guidance to stay
  under **80 KB** to "guarantee delivery." Exceeding it returns HTTP `413
  RequestEntityTooLarge` with error code `MessageSizeTooBig`. Multiple independent
  Microsoft Q&A threads report an older/stricter effective limit around 40 KB in
  practice for some payload shapes (notably Adaptive Cards) — **flagged as unresolved,
  not settled** per this file's own capture-date convention; worth a live test with
  representative payload sizes before relying on the 100 KB figure for attachment-heavy
  messages.
- **Rate limits — two independent layers, both return `HTTP 429`:**
  - *Global, per app per tenant:* 50 requests/second.
  - *Per-bot-per-conversation thread limit* (only kicks in if **multiple** messages are
    sent to the *same* user/conversation in a short window — a single reply per inbound
    customer message, this project's actual pattern, won't hit it): 7 ops/sec, 60 per 30s,
    1800 per hour, for both "send to conversation" and "create conversation."
  - Retry guidance: exponential backoff with random jitter; also retry on `412`, `502`,
    `504` in addition to `429` (undocumented elsewhere as retryable, but stated
    explicitly on the Teams rate-limiting page).
- **Picture/attachment limits (inbound and outbound):** max 1024×1024, 1 MB, PNG/JPEG/GIF
  only; animated GIF not supported. (Noted here for awareness; full attachment-handling
  design deferred — see "Fetching message text" above.)
- **Text formatting:** set via `textFormat` (`"plain"` / `"markdown"` / `"xml"`) on both
  inbound and outbound activities — unlike Webex Messaging, which has no equivalent
  per-message format flag.
- **`channelId: "msteams"` is a Bot Framework concept, not a Teams channel** — don't
  confuse it with an actual Teams channel/team. It's effectively the constant that
  identifies "this message came via the Teams surface of the Bot Framework," always the
  same literal string regardless of which Teams conversation is involved.
- **No disable/re-enable lifecycle like Webex webhooks.** There's no equivalent of "100
  failed deliveries in 5 minutes disables the webhook" — the messaging endpoint is a
  fixed, always-on target per the Azure Bot resource's own config; connectivity issues
  just mean missed messages, not a deactivation to detect and recover from.
- **Markdown image sizing caveat:** if an outbound message includes an image via
  Markdown syntax, Teams renders it at a default 256×256 regardless of actual
  dimensions; explicit `<img height=... width=...>` HTML is recommended instead when
  size matters.

## Related links referenced by this capture (not yet independently verified)

- [Bot Framework Connector REST API reference](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference?view=azure-bot-service-4.0)
- [Create an Azure Bot resource](https://learn.microsoft.com/en-us/azure/bot-service/bot-service-quickstart-registration)
- [Format your bot messages (Teams)](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/format-your-bot-messages)
- [Proactive messaging for bots (Teams)](https://learn.microsoft.com/en-us/microsoftteams/platform/resources/bot-v3/bot-conversations/bots-conv-proactive)
- [Rate limiting for agents (Teams)](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/rate-limit)
