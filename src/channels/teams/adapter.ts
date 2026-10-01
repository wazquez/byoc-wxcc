// Teams channel adapter.
//
// Built as a factory (createTeamsAdapter) so tests can inject a fake key store,
// the same shape as the Webex reference implementation
// (createWebexMessagingAdapter) — the default `teamsAdapter` instance is wired
// to real config at the bottom.
//
// See docs/teams-webhooks.md for the captured spec this adapter implements
// against: JWT bearer verification (not HMAC — no shared secret), inbound
// `Activity` payload shape (text/sender name are already inline, no follow-up
// fetch needed, unlike Webex Messaging), and the Bot Framework Connector REST
// API for sending replies (separate OAuth client-credentials flow, POST to the
// conversation's own `serviceUrl`).

import type {
  ChannelAdapter,
  NormalizedInboundMessage,
  NormalizedOutboundMessage,
  RawInboundRequest,
} from '../../core/channel-adapter';
import { config } from '../../config';
import { BotFrameworkKeyStore, verifyTeamsActivityToken, type TeamsKeyStore } from './signature';
import { TeamsClient, type TeamsParticipant } from './client';
import { teamsManifest } from './manifest';

/**
 * The fields of an inbound Bot Framework `Activity` this adapter reads. See
 * docs/teams-webhooks.md -> "Inbound: the webhook envelope" for the full
 * captured payload shape and source.
 */
interface TeamsActivity {
  type?: string;
  id?: string;
  timestamp?: string;
  serviceUrl?: string;
  channelId?: string;
  from?: { id?: string; name?: string };
  conversation?: { id?: string; conversationType?: string };
  recipient?: { id?: string; name?: string };
  text?: string;
}

function activityFrom(raw: RawInboundRequest): TeamsActivity {
  return (raw.body ?? {}) as TeamsActivity;
}

export interface TeamsAdapterDeps {
  /** This bot's own Microsoft App ID — the JWT audience every inbound token must carry. */
  appId: string;
  keyStore: TeamsKeyStore;
  channelId: string;
  client: TeamsClient;
}

/**
 * Everything `sendOutboundMessage` needs that ISN'T derivable from
 * `externalConversationId` alone: the serviceUrl to call, and the from/recipient
 * identity pair a reply Activity must carry (see client.ts's `sendMessage`).
 */
interface TeamsConversationContext {
  serviceUrl: string;
  /** The bot's own identity, as Teams sees it in THIS conversation. */
  bot: TeamsParticipant;
  /** The customer's identity, as Teams sees it in THIS conversation. */
  user: TeamsParticipant;
}

export function createTeamsAdapter(deps: TeamsAdapterDeps): ChannelAdapter {
  const { appId, keyStore, channelId, client } = deps;

  // Per-adapter-instance cache of conversation.id -> everything needed to reply
  // to it. GENERIC need (sendOutboundMessage below only receives
  // externalConversationId, not the full inbound request); none of this is
  // part of the correlation key core itself stores, it's purely this adapter's
  // own bookkeeping, needed because (unlike Webex Messaging, where a roomId is
  // enough to call POST /v1/messages) Teams' Connector API needs serviceUrl + a
  // from/recipient identity pair that only ever appear on an INBOUND activity,
  // never derivable from a conversation id on its own.
  //
  // CAUTION if refactoring: this is populated from `parseInboundEvent`, NOT
  // `resolveExternalConversationId`, even though the latter reads the exact
  // same fields and looks like the more natural home for this. Checked against
  // both webhook routes in this codebase (teams/ and webex-messaging/):
  // `resolveExternalConversationId` is never actually called by either one —
  // only `verifyInboundWebhook` then `parseInboundEvent` run. The ChannelAdapter
  // interface's doc comment describes a three-step call order that the real
  // wiring doesn't follow. Populating this cache in resolveExternalConversationId
  // (an earlier version of this file did exactly that) means it silently never
  // populates, and every outbound reply fails with "no cached context" even
  // though the inbound message visibly succeeded — confirmed against live
  // traffic, not just a theoretical bug.
  const conversationContext = new Map<string, TeamsConversationContext>();

  /**
   * Opportunistically caches serviceUrl + bot/user identity for `activity`'s
   * conversation, if it carries all three fields — called from
   * `parseInboundEvent` for every verified activity, even ones that return
   * `null` below, so a membership-change event (say) still keeps this fresh.
   * See docs/teams-webhooks.md: "serviceUrl ... is stable but can change".
   */
  function cacheConversationContext(activity: TeamsActivity): void {
    const conversationId = activity.conversation?.id;
    if (!conversationId || !activity.serviceUrl || !activity.from?.id || !activity.recipient?.id) return;

    conversationContext.set(conversationId, {
      serviceUrl: activity.serviceUrl,
      // recipient on an INBOUND activity is the bot; from is the customer —
      // swapped relative to an OUTBOUND reply (see client.ts's sendMessage).
      bot: { id: activity.recipient.id, name: activity.recipient.name },
      user: { id: activity.from.id, name: activity.from.name },
    });
  }

  return {
    channelId,
    capabilities: teamsManifest.capabilities,

    verifyInboundWebhook(raw: RawInboundRequest): boolean {
      return verifyTeamsActivityToken(raw, { expectedAudience: appId, keyStore });
    },

    resolveExternalConversationId(raw: RawInboundRequest): string {
      // TEAMS-SPECIFIC: the conversation id is `conversation.id` on the Activity
      // — the equivalent of Webex's roomId. GENERIC idea underneath (every
      // adapter has some notion of "this platform's own conversation id").
      // Pure read — see the CAUTION above for why the context cache is NOT
      // populated here despite this method having every field needed to do so.
      const conversationId = activityFrom(raw).conversation?.id;
      if (!conversationId) throw new Error('Teams activity missing conversation.id');
      return conversationId;
    },

    async parseInboundEvent(raw: RawInboundRequest): Promise<NormalizedInboundMessage | null> {
      const activity = activityFrom(raw);
      cacheConversationContext(activity);

      // Only "message" activities are customer input — conversationUpdate
      // (member added/removed), typing, invoke, etc. all land on the same
      // messaging endpoint. GENERIC idea (every adapter filters to the events it
      // cares about); the type name is Bot-Framework-specific.
      if (activity.type !== 'message') return null;

      const conversationId = activity.conversation?.id;
      const senderId = activity.from?.id;
      if (!conversationId || !senderId) return null;

      // TEAMS-SPECIFIC quirk (the INVERSE of Webex Messaging's): plaintext and
      // the sender's display name are both already inline on the payload — no
      // follow-up API call needed for either, unlike Webex's mandatory
      // GET /v1/messages/{id} (see docs/teams-webhooks.md -> "Fetching message
      // text — the inverse of the Webex quirk"). This method stays async only
      // to satisfy the ChannelAdapter contract (Webex's version needs it; this
      // one doesn't do any awaiting yet, pending attachment support).
      return {
        externalConversationId: conversationId,
        senderId,
        senderName: activity.from?.name,
        text: activity.text ?? '',
        // TODO(attachments): inbound Teams attachments carry an authenticated
        // `contentUrl` (needs this bot's own bearer token to fetch) — download
        // each one here and call fileRelay.stage(...) the same way the Webex
        // adapter re-hosts its files[] URLs. Left empty since
        // capabilities.attachments is false for now.
        attachments: [],
        timestamp: Date.parse(activity.timestamp ?? '') || 0,
      };
    },

    async sendOutboundMessage(
      externalConversationId: string,
      message: NormalizedOutboundMessage,
    ): Promise<void> {
      // GENERIC intent (deliver the reply); TEAMS-SPECIFIC mechanics (Bot
      // Framework Connector "send to conversation", via client.ts).
      const context = conversationContext.get(externalConversationId);
      if (!context) {
        // Shouldn't happen in practice — every WxCC task this channel owns
        // started from an inbound message, which is what populates this cache
        // (see resolveExternalConversationId above) — but fail loudly rather
        // than silently dropping a reply if it ever does (e.g. process restart
        // with in-memory state lost mid-conversation).
        throw new Error(
          `Teams: no cached serviceUrl/identity context for conversation "${externalConversationId}" — ` +
            'no inbound message seen from it (by this process) yet?',
        );
      }

      // TODO(attachments): capabilities.attachments is false — not yet wired to
      // FileRelay.fetch() + a Teams upload mechanism (see "Attachments across
      // channels" in docs/architecture-multi-channel.md before building this).
      // Warn rather than silently dropping, so a demo doesn't quietly lose an
      // agent-sent file without any trace.
      if (message.attachments.length > 0) {
        console.warn(
          `[teams] dropping ${message.attachments.length} attachment(s) on conv=${externalConversationId} — not yet implemented`,
        );
      }

      await client.sendMessage({
        serviceUrl: context.serviceUrl,
        conversationId: externalConversationId,
        from: context.bot,
        recipient: context.user,
        text: message.text,
      });
    },
  };
}

/**
 * The signing-key cache this adapter verifies inbound JWTs against (see
 * signature.ts's module comment for why this is synchronous-read / async-warm).
 * Kicking off `refresh()` here (not awaited — module load can't block on
 * network) means the very first requests after a cold start may fail closed
 * until the first fetch completes; acceptable for a demo-scale deployment, and
 * `getKey()` keeps retrying on every subsequent cache-age check regardless.
 */
const botFrameworkKeyStore = new BotFrameworkKeyStore();
void botFrameworkKeyStore
  .refresh()
  .catch((err) => console.error('[teams] initial signing-key fetch failed:', err));

/** Default instance wired to real config — this is what the registry registers. */
export const teamsAdapter = createTeamsAdapter({
  appId: config.teams.appId,
  keyStore: botFrameworkKeyStore,
  channelId: teamsManifest.channelId,
  client: new TeamsClient(config.teams.appId, config.teams.appPassword, {
    tenantId: config.teams.tenantId || undefined,
  }),
});
