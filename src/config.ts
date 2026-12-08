// Centralized configuration / env loading.
//
// One place that reads process.env so nothing else in the codebase touches env
// vars directly. Values map 1:1 to the names documented in .env.example.
//
// Deliberately lenient at boot: the credentials aren't validated here so the
// service (and its /healthz probe) can start in a bare environment during this
// scaffolding phase. Modules that actually need a given secret should assert its
// presence at point of use. Tighten this into fail-fast validation once the real
// integration code lands.

import 'dotenv/config';

function env(name: string, fallback = ''): string {
  return process.env[name] ?? fallback;
}

export const config = {
  /** HTTP port. Cloud Run injects PORT; 8080 is the local/default fallback. */
  port: Number(env('PORT', '8080')),

  /**
   * This process's own public HTTPS URL (no trailing slash) — the Cloudflare
   * Tunnel host in local dev, the Cloud Run URL in production. Needed only by
   * LocalFileRelay to build URLs under /files/:id that WxCC/the channel platform
   * can retrieve; unused otherwise. Must match whatever you actually registered
   * as the webhook URLs (see CLAUDE.md webhook verification section) — attachment
   * URLs live on the same host.
   */
  publicBaseUrl: env('PUBLIC_BASE_URL'),

  /**
   * Comma-separated channel slugs to run, e.g. `webex-messaging,teams`. Raw string on
   * purpose: parsing + validation (and the list of valid slugs) live in
   * core/registry.ts `resolveEnabledChannels`, next to the adapters they name. Unset =
   * every shipped channel (non-breaking default). Lets ONE image run as a Webex-only,
   * Teams-only, or multi-channel deployment without branches.
   */
  enabledChannels: env('ENABLED_CHANNELS'),

  /** WxCC Service App OAuth credentials + org. */
  wxcc: {
    clientId: env('WXCC_SERVICE_APP_CLIENT_ID'),
    clientSecret: env('WXCC_SERVICE_APP_CLIENT_SECRET'),
    accessToken: env('WXCC_SERVICE_APP_ACCESS_TOKEN'),
    refreshToken: env('WXCC_SERVICE_APP_REFRESH_TOKEN'),
    orgId: env('WXCC_ORG_ID'),
    /** Secret on the Custom Messaging asset, for verifying WxCC outbound webhooks. */
    assetWebhookSecret: env('WXCC_ASSET_WEBHOOK_SECRET'),
    /**
     * WxCC Tasks API base URL — region-specific (data-center dependent):
     * https://api.wxcc-{dc}.cisco.com where dc ∈ us1|eu1|eu2|ca1|jp1|sg1|anz1.
     * Must match the org's data center; there is no universal default.
     */
    apiBaseUrl: env('WXCC_API_BASE_URL', 'https://api.wxcc-us1.cisco.com'),
  },

  /** Webex Messaging (reference channel) config. */
  webexMessaging: {
    botToken: env('WEBEX_BOT_TOKEN'),
    webhookSecret: env('WEBEX_MESSAGING_WEBHOOK_SECRET'),
    /** Must match the Custom Messaging channel name in Control Hub. */
    channelName: env('WEBEX_MESSAGING_CHANNEL_NAME', 'webex-messaging'),
    /**
     * Business address configured on THIS channel's own Custom Messaging asset
     * (Create Task destination.address). Lives per-channel, not under `wxcc` above,
     * because destination.address resolves to exactly one asset -> one entry point ->
     * one flow (docs/wxcc-byoc-custom-messaging.md) — a second channel with its
     * own routing needs its own asset, hence its own business address. See
     * Orchestrator's `getBusinessAddress` lookup in orchestrator.ts.
     */
    businessAddress: env('WEBEX_MESSAGING_BUSINESS_ADDRESS'),
  },

  /**
   * Microsoft Teams (Bot Framework) channel config.
   *
   * No `webhookSecret` field here, unlike Webex Messaging — Teams doesn't use a
   * shared-secret HMAC scheme. Inbound requests carry a JWT signed by Microsoft
   * Entra ID; the bot verifies it against Microsoft's public keys with this
   * `appId` as the expected audience. See docs/teams-webhooks.md.
   */
  teams: {
    /** Azure Bot / Teams app registration ID + password (Bot Framework OAuth). */
    appId: env('TEAMS_APP_ID'),
    appPassword: env('TEAMS_APP_PASSWORD'),
    /**
     * Only needed if the Azure Bot app registration is SINGLE-tenant (the
     * current Azure default for new registrations) — the OAuth login URL
     * then needs this real tenant ID instead of the fixed "botframework.com"
     * multi-tenant placeholder. Leave unset for a multi-tenant registration.
     * See src/channels/teams/client.ts and docs/teams-webhooks.md.
     */
    tenantId: env('TEAMS_TENANT_ID'),
    /** Must match the Custom Messaging channel name in Control Hub. */
    channelName: env('TEAMS_CHANNEL_NAME', 'teams'),
    /**
     * Business address configured on THIS channel's own Custom Messaging asset —
     * NOT shareable with another channel's value. See
     * docs/architecture-multi-channel.md -> "Per-channel WxCC config: business
     * address isn't shared either" for why (destination.address resolves to exactly
     * one asset -> one entry point -> one flow).
     */
    businessAddress: env('TEAMS_BUSINESS_ADDRESS'),
  },

  /**
   * Telegram (Bot API) channel config.
   *
   * Auth is a bot token (from @BotFather) in the API URL path; inbound requests are
   * authenticated by a shared secret header, NOT an HMAC — see docs/telegram-webhooks.md.
   */
  telegram: {
    /** Bot token from @BotFather. Appears in API URLs — never log those. */
    botToken: env('TELEGRAM_BOT_TOKEN'),
    /**
     * The `secret_token` passed to setWebhook (1-256 chars, A-Za-z0-9_-). Telegram
     * echoes it in the X-Telegram-Bot-Api-Secret-Token header on every delivery.
     */
    webhookSecret: env('TELEGRAM_WEBHOOK_SECRET'),
    /** Must match the Custom Messaging channel name in Control Hub. */
    channelName: env('TELEGRAM_CHANNEL_NAME', 'telegram'),
    /**
     * Business address configured on THIS channel's own Custom Messaging asset —
     * NOT shareable with another channel's value. See
     * docs/architecture-multi-channel.md -> "Per-channel WxCC config: business
     * address isn't shared either" for why (destination.address resolves to exactly
     * one asset -> one entry point -> one flow).
     */
    businessAddress: env('TELEGRAM_BUSINESS_ADDRESS'),
  },
} as const;

export type Config = typeof config;
