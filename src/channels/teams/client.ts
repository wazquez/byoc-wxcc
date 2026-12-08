// Bot Framework Connector API client for Teams.
//
// Two responsibilities, both documented in docs/teams-webhooks.md:
//   1. Outbound OAuth — a client-credentials token this bot presents to the
//      Connector service. This is the OUTBOUND counterpart to signature.ts's
//      INBOUND JWT verification (that proves Teams is calling US; this is what
//      WE present calling Teams) — two separate tokens, two separate purposes.
//      Cached + refreshed proactively, mirroring the pattern in
//      src/core/wxcc/token-manager.ts for the (structurally similar) WxCC
//      Service App token.
//   2. Sending a reply: POST {serviceUrl}/v3/conversations/{conversationId}/activities
//      ("send to conversation" — see docs/teams-webhooks.md -> "Sending replies
//      back to the user"). Unlike Webex Messaging's client.ts, there's no
//      "fetch message text" call needed here — inbound text/sender name arrive
//      inline in the webhook payload (see adapter.ts's parseInboundEvent).

/**
 * "botframework.com" is a literal, fixed string here — NOT a placeholder for a
 * real tenant. It's the login URL for a MULTI-TENANT Azure Bot app
 * registration. A SINGLE-TENANT registration (Microsoft's current default for
 * new Azure Bot resources) instead needs its own real tenant ID in this
 * position: https://login.microsoftonline.com/{TENANT_ID}/oauth2/v2.0/token —
 * see the `tenantId` constructor param below. This only affects the OUTBOUND
 * direction (us getting a token to call Teams); inbound JWT verification in
 * signature.ts is unaffected — the Connector always signs with issuer
 * https://api.botframework.com regardless of the bot's own registration type.
 */
const MULTI_TENANT_LOGIN_HOST = 'botframework.com';
const TOKEN_SCOPE = 'https://api.botframework.com/.default';
/** Refresh well before actual expiry so calls never race the deadline. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

/** One side of a reply Activity's from/recipient pair — see sendMessage below. */
export interface TeamsParticipant {
  id: string;
  name?: string;
}

export interface TeamsClientOptions {
  /**
   * Required if (and only if) this bot's Azure app registration is
   * SINGLE-tenant — the real tenant ID to use in the OAuth login URL instead
   * of the "botframework.com" multi-tenant default. See the module comment on
   * MULTI_TENANT_LOGIN_HOST above. Leave unset for a multi-tenant registration.
   */
  tenantId?: string;
  /** Injectable for tests; defaults to Date.now. */
  now?: () => number;
}

export class TeamsClient {
  private readonly now: () => number;
  private readonly tokenEndpoint: string;
  private cached: CachedToken | null = null;
  // De-dupes concurrent refreshes, same reasoning as WxccTokenManager.
  private inFlight: Promise<CachedToken> | null = null;

  constructor(
    private readonly appId: string,
    private readonly appPassword: string,
    options: TeamsClientOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    const loginHost = options.tenantId || MULTI_TENANT_LOGIN_HOST;
    this.tokenEndpoint = `https://login.microsoftonline.com/${loginHost}/oauth2/v2.0/token`;
  }

  /** This bot's own bearer token for calling the Bot Framework Connector. */
  async getAccessToken(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt - REFRESH_SKEW_MS) {
      return this.cached.accessToken;
    }
    return (await this.refresh()).accessToken;
  }

  private refresh(): Promise<CachedToken> {
    this.inFlight ??= this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<CachedToken> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.appId,
      client_secret: this.appPassword,
      scope: TOKEN_SCOPE,
    });
    const res = await fetch(this.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Teams OAuth token request failed: ${res.status} ${detail}`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    const token: CachedToken = { accessToken: json.access_token, expiresAt: this.now() + json.expires_in * 1000 };
    this.cached = token;
    return token;
  }

  /**
   * Send a reply into an existing conversation.
   *
   * `serviceUrl`, `from` (the bot), and `recipient` (the user) can't be derived
   * from `conversationId` alone — they must come from a previously-seen inbound
   * Activity for this SAME conversation (see adapter.ts's per-conversation
   * context cache, populated in resolveExternalConversationId). This client has
   * no way to discover them on its own.
   */
  async sendMessage(params: {
    serviceUrl: string;
    conversationId: string;
    from: TeamsParticipant;
    recipient: TeamsParticipant;
    text: string;
  }): Promise<void> {
    const accessToken = await this.getAccessToken();
    const base = params.serviceUrl.replace(/\/+$/, '');
    const url = `${base}/v3/conversations/${encodeURIComponent(params.conversationId)}/activities`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'message',
        from: params.from,
        recipient: params.recipient,
        conversation: { id: params.conversationId },
        text: params.text,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Teams send-to-conversation failed: ${res.status} ${detail}`);
    }
  }
}
