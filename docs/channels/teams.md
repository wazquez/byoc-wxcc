# Microsoft Teams Channel Implementation

## Overview

**Channel ID:** `teams` (configured in Control Hub's Custom Messaging channel name;
sourced from `TEAMS_CHANNEL_NAME`, see `src/config.ts`)

**Implementation files:**
- `src/channels/teams/adapter.ts` — implements the `ChannelAdapter` contract
- `src/channels/teams/client.ts` — Bot Framework Connector API client (outbound OAuth + send)
- `src/channels/teams/signature.ts` — inbound JWT bearer verification + signing-key cache
- `src/channels/teams/webhook-route.ts` — Express route handler for inbound messages
- `src/channels/teams/manifest.ts` — channel metadata (ID, capabilities)

**Declared capabilities:**
- Attachments: **false**. Inbound attachments are not yet re-hosted via `FileRelay`
  and outbound attachments are dropped (with a console warning, not silently) rather
  than sent. See "Known limitations" below and "Attachments across channels" in
  `docs/architecture-multi-channel.md` before building this — the Webex adapter's
  specific choices (stage everything, one file per outbound message, multipart
  upload) are policy decisions for that platform, not something to copy verbatim.

## Inbound: Teams to WxCC

### Webhook envelope

Every Bot Framework `Activity` — not just customer messages — lands as a POST to this
channel's single messaging endpoint (`/webhooks/teams`, see `app.ts`). See
[`../teams-webhooks.md`](../teams-webhooks.md) for the full captured payload JSON,
source, and capture date.

### Signature verification (NOT the Webex scheme — read this if you're used to HMAC)

**No shared secret, no HMAC.** Unlike Webex Messaging's `X-Spark-Signature` HMAC-SHA1,
Teams delivers a JWT bearer token in the standard `Authorization: Bearer <token>`
header, signed by Microsoft Entra ID. `src/channels/teams/signature.ts` implements
every check from `docs/teams-webhooks.md`'s verification steps, using Node's built-in
`crypto` module only — no JWT library dependency was added:

1. Extract and split the bearer token into its three JWT segments; reject anything
   malformed (not exactly 3 base64url segments, unparseable JSON, non-`RS256` `alg`).
2. Look up the signing key by the token's `kid` in a `TeamsKeyStore`.
3. Verify the RS256 signature over `header.payload` against that key.
4. Check `iss === "https://api.botframework.com"` and `aud === ` this bot's own
   `TEAMS_APP_ID` (the deployment's App ID, not a literal constant).
5. Check `exp`/`nbf` with a 5-minute clock-skew allowance.
6. Check the token's serviceUrl claim matches the request body's own `serviceUrl` —
   this binds the token to *this specific* request, not just "a valid token for this
   bot." **Confirmed via live testing: the claim is named `serviceurl` on the real
   token (all lowercase), not `serviceUrl`** — see `docs/teams-webhooks.md`'s
   "Quirks and gotchas" for how this was found (it fails closed/silently if you
   copy the camelCase name Microsoft's docs use).
7. If the matched key carries `endorsements`, require the activity's `channelId`
   (always `"msteams"` for this project) to be among them.

Any failure returns `false` — the webhook route (`webhook-route.ts`) then rejects with
`401`, same posture as the WxCC webhook route's "no mismatched/missing secret" rule.

**The sync/async split.** `ChannelAdapter.verifyInboundWebhook` is synchronous (core
never awaits it), but fetching the Bot Framework's JWKS is inherently a network call.
`signature.ts` resolves this by splitting the concern in two:
- `TeamsKeyStore.getKey(kid)` — a **synchronous** read of an in-memory cache.
- `BotFrameworkKeyStore.refresh()` — the **async** fetch (OpenID metadata ->
  `jwks_uri` -> JWKS) that keeps that cache warm. `adapter.ts` kicks this off
  (fire-and-forget) at module load and `getKey()` re-triggers it in the background
  whenever the cache is older than 24h (Microsoft's own refresh guidance).

A cache miss (key not yet fetched, or a `kid` the cache doesn't recognize) means "can't
verify this request right now" — it fails closed (rejects), not open. The practical
consequence: the very first request(s) right after a cold start can 401 until the
initial key fetch completes. Acceptable for this demo-scale deployment; a
production-grade version might block startup on the first `refresh()` instead of
firing-and-forgetting it.

**Implementation:** `src/channels/teams/signature.ts`

### Parsing the inbound message

1. **Filter to `type === "message"`** — `conversationUpdate` (member added/removed),
   `typing`, `invoke`, etc. all arrive on the same endpoint and are ignored (return
   `null`), same idea as the Webex adapter filtering to `messages`/`created`.
2. **No follow-up API call for text or sender name** — this is the Teams-specific
   quirk, and it runs the *opposite* direction from Webex Messaging's: Teams'
   `Activity.text` and `Activity.from.name` are both already inline on the webhook
   payload. `parseInboundEvent` stays `async` only to satisfy the `ChannelAdapter`
   contract's signature, not because it awaits anything (yet — attachment support
   will change that).
3. **Normalize to `NormalizedInboundMessage`** — `externalConversationId` from
   `conversation.id`, `senderId`/`senderName` from `from.id`/`from.name`, `text`
   (defaulting to `''` for an attachments-only message, once attachments exist),
   `attachments: []` (always, for now), `timestamp` from `Date.parse(activity.timestamp)`.

### Conversation mapping

**One Teams `personal` (1:1) conversation per customer**, same model as Webex
Messaging's one-roomId-per-customer. `conversation.id` is the stable external
conversation identifier passed to core; no @mention parsing is needed (that's only a
concern for `channel`/`groupChat` scopes, out of scope here).

### The serviceUrl / identity cache — why this adapter needs one Webex's doesn't

Teams' Bot Framework Connector API needs more than a conversation ID to send a reply:
it needs the conversation's `serviceUrl` (varies by region/deployment — **not** a fixed
API base) and a `from`/`recipient` identity pair. None of that is derivable from
`externalConversationId` alone, and `sendOutboundMessage`'s signature (per the
`ChannelAdapter` contract) only ever receives that ID plus the message — not the
original inbound request.

`adapter.ts` solves this with a per-adapter-instance `Map<conversationId,
{serviceUrl, bot, user}>`, populated inside `parseInboundEvent` — for EVERY verified
activity, even ones that go on to return `null` (e.g. a `conversationUpdate`), via a
small `cacheConversationContext` helper called before the `type === "message"` filter.
This cache is **not** part of the correlation key core itself stores (`channelId` +
`externalConversationId`); it's purely this adapter's own bookkeeping, and it only
exists in process memory — see "Known limitations" below for what that implies.

**Confirmed via live testing, worth calling out explicitly:** this cache was
*originally* populated inside `resolveExternalConversationId` instead, on the
(reasonable-looking but wrong) assumption that core's call order is
`verifyInboundWebhook` -> `resolveExternalConversationId` -> `parseInboundEvent`, as the
`ChannelAdapter` interface's own doc comment describes. In this codebase's actual
wiring, **neither** webhook route (`teams/webhook-route.ts` or the Webex reference it
was modeled on) ever calls `resolveExternalConversationId` — only `verifyInboundWebhook`
then `parseInboundEvent` run. The result: the cache silently never populated, and every
outbound reply failed with "no cached serviceUrl/identity context," even though the
matching inbound message had visibly succeeded moments earlier. If you're implementing
a similar per-conversation cache for a future channel, populate it from
`parseInboundEvent`, not `resolveExternalConversationId`, unless you've separately
confirmed your webhook route actually calls the latter.

## Outbound: WxCC to Teams

When an agent sends a reply through the WxCC flow, the middleware receives an
**OUTBOUND** `task-message:appended` webhook event on `/webhooks/wxcc` (same
asset-level webhook mechanism as Webex Messaging — see
[`webex-messaging.md`](webex-messaging.md#outbound-wxcc-to-webex-messaging) for the
full event-routing description, which applies identically here). The orchestrator
looks up the task's owning channel (`teams`) and calls
`sendOutboundMessage(conversationId, message)`.

**Implementation:** `src/channels/teams/client.ts` → `TeamsClient.sendMessage`

**Steps:**
1. Look up the cached `{serviceUrl, bot, user}` context for this `conversationId`
   (see "The serviceUrl / identity cache" above). If nothing is cached — meaning this
   process has never seen an inbound message for this conversation — throw rather
   than silently drop the reply.
2. Obtain this bot's own OAuth bearer token via a **client-credentials** grant
   (`POST https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token`,
   `scope=https://api.botframework.com/.default`), cached and refreshed proactively —
   mirrors `WxccTokenManager`'s pattern for the WxCC Service App token, just a
   different grant type and endpoint. This is a **separate** token from the inbound
   JWT verified in `signature.ts`: that one proves Teams is calling *us*; this one is
   what *we* present calling Teams.
3. `POST {serviceUrl}/v3/conversations/{conversationId}/activities` ("send to
   conversation" — simpler than reply-threading via `.../activities/{activityId}`,
   and sufficient for this project's needs), with `from`/`recipient` swapped relative
   to the cached inbound values (the bot becomes `from`, the customer becomes
   `recipient`).

**Attachments:** not implemented. If `message.attachments` is non-empty,
`sendOutboundMessage` logs a console warning (`[teams] dropping N attachment(s)...`)
and still sends the text — a deliberate choice over either silently dropping with no
trace, or throwing and losing the text too.

## Configuration

**Environment variables** (set in `.env`, referenced in `config.ts` and passed to the adapter):

| Variable | Purpose | Where it comes from |
|----------|---------|---------------------|
| `TEAMS_APP_ID` | Azure Bot / Teams app registration ID — the JWT audience this bot checks inbound tokens against (`signature.ts`), and the client ID used in the outbound client-credentials grant (`client.ts`) | Azure Bot resource registration |
| `TEAMS_APP_PASSWORD` | App registration's client secret — used in the outbound OAuth client-credentials flow | Azure Bot resource registration |
| `TEAMS_TENANT_ID` | **Only required for a SINGLE-tenant app registration** (Azure's current default) — the real Entra tenant ID, used to build the OAuth login URL instead of the fixed multi-tenant `botframework.com` placeholder. Leave unset for a multi-tenant registration. Check which type you registered before assuming — guessing wrong fails every outbound send at the OAuth step. See `client.ts` and `docs/teams-webhooks.md` -> "Sending replies back to the user". | Azure Bot resource registration |
| `TEAMS_CHANNEL_NAME` | Name of this channel as registered in the adapter (must match Control Hub's Custom Messaging channel name for correlation) | Control Hub: Custom Messaging channel config |
| `TEAMS_BUSINESS_ADDRESS` | WxCC side: the business address configured on THIS channel's own Custom Messaging asset — sent as `destination.address` in Create Task calls. Per-channel (not shareable with `WEBEX_MESSAGING_BUSINESS_ADDRESS`) — see `Orchestrator.getBusinessAddress` in `orchestrator.ts` | Control Hub: Custom Messaging asset config |

Note there is no `TEAMS_WEBHOOK_SECRET`-style variable — Teams has no shared-secret
scheme to configure; verification is entirely against Microsoft's public keys, scoped
by `TEAMS_APP_ID`.

**Control Hub setup** (human one-time config, not in code) — same five steps as the
Webex Messaging channel (see
[`webex-messaging.md`](webex-messaging.md#configuration) for the full walkthrough),
pointed at this channel's own Custom Messaging channel/asset/entry point/flow instead
of reusing Webex's. The webhook URL for this channel's inbound side is
`<public-base-url>/webhooks/teams`.

**Azure/Teams-side setup** (human one-time config, not in code):
1. Register an **Azure Bot resource** (or App Registration in Microsoft Entra ID),
   yielding the `TEAMS_APP_ID` / `TEAMS_APP_PASSWORD` pair above.
2. Add **Microsoft Teams** as a channel on that Azure Bot resource.
3. Set the bot's **messaging endpoint** to `<public-base-url>/webhooks/teams` — the
   same public base URL used for `PUBLIC_BASE_URL` elsewhere in this project.
4. Install/sideload the resulting Teams app for the "customer" test account so it has
   a 1:1 chat with the bot (the Teams equivalent of starting a Webex Direct space).

## Known limitations

- **Attachments:** not implemented (`capabilities.attachments: false`). Inbound
  attachments' authenticated `contentUrl` would need the same `FileRelay.stage()`
  re-hosting the Webex adapter does for its `files[]` URLs; outbound attachments are
  currently dropped (with a warning) rather than sent. See "Attachments across
  channels" in `docs/architecture-multi-channel.md` before building this.
- **In-memory conversation context, single instance.** The `serviceUrl`/identity
  cache described above lives only in this process's memory, with no persistence —
  same caveat as `InMemoryCorrelationStore` and `LocalFileRelay` elsewhere in this
  project. A process restart loses it; `sendOutboundMessage` then throws for any
  conversation it hasn't seen an inbound message for since the restart (rather than
  silently sending to a wrong/stale endpoint). Multiple Cloud Run instances would also
  need this cache moved to shared storage, same as the correlation store.
- **Cold-start verification gap.** `verifyInboundWebhook` fails closed (401) for any
  request arriving before the first signing-key fetch completes after a cold start —
  see "The sync/async split" above.
- **Message size / rate limits:** per `docs/teams-webhooks.md`, Teams enforces a
  ~100 KB per-activity size limit (recommended to stay under 80 KB) and both a global
  50 req/sec and a per-conversation thread rate limit, both returning `HTTP 429`. Not
  modeled in this implementation — see "Known limitations" in the Webex doc for the
  equivalent (also unmodeled) caveat there.
- **Inbound JWT verification confirmed against a live Azure Bot resource / Teams
  tenant** (this is how the `serviceurl` claim-casing gap in `docs/teams-webhooks.md`
  was actually found — not from docs alone). **The full round trip is also confirmed**
  (Dec 2026, against the GA BYOC contract, in a new Teams tenant): a customer message
  becomes a WxCC Create Task / Task Message, and an agent reply comes back out via
  `sendOutboundMessage` into Teams — text only, attachments are not implemented.
  Every method is also unit-tested
  (`tests/teams-signature.test.ts`, `tests/teams-adapter.test.ts`,
  `tests/teams-client.test.ts`) against fakes/mocks.

## See also

- [`docs/teams-webhooks.md`](../teams-webhooks.md) — the raw captured Teams/Bot Framework webhook spec (source, capture date, full payload JSON, JWT verification steps, quirks).
- [`docs/architecture-multi-channel.md`](../architecture-multi-channel.md) — the `ChannelAdapter` interface contract and the core/adapter boundary design.
- [`docs/channels/webex-messaging.md`](webex-messaging.md) — the reference channel doc this file's structure follows.
- `tests/teams-signature.test.ts`, `tests/teams-adapter.test.ts`, `tests/teams-client.test.ts` — unit test coverage for everything described above.
