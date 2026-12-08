// Telegram channel adapter.
//
// Built as a factory (createTelegramAdapter) so tests can inject a fake client, the
// same shape as the Webex reference implementation. The default `telegramAdapter`
// instance is wired to real config at the bottom.
//
// Platform facts this implements against: docs/telegram-webhooks.md. Short version:
// verification is a shared-secret header (no HMAC), text arrives inline in the
// webhook (no follow-up fetch, unlike Webex), and replies go out via `sendMessage`.
//
// Text only for now (capabilities.attachments = false): inbound media is ignored,
// outbound attachments are dropped with a warning rather than sent.

import type {
  ChannelAdapter,
  NormalizedInboundMessage,
  NormalizedOutboundMessage,
  RawInboundRequest,
} from '../../core/channel-adapter';
import { config } from '../../config';
import { TELEGRAM_SECRET_HEADER, verifyTelegramSecretToken } from './signature';
import { TelegramClient, splitTelegramText } from './client';
import { telegramManifest } from './manifest';

/**
 * The fields of a Telegram `Update` this adapter reads. See
 * docs/telegram-webhooks.md -> "Handling requests from Telegram". Everything is
 * optional because the body is only trusted for SHAPE after verification, and a
 * Telegram update carries exactly one of many optional payload fields.
 */
interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    date?: number;
    text?: string;
    caption?: string;
    from?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
    chat?: { id?: number; type?: string };
  };
}

export interface TelegramAdapterDeps {
  client: TelegramClient;
  /** The `secret_token` given to setWebhook. */
  webhookSecret: string;
  channelId: string;
}

export function createTelegramAdapter(deps: TelegramAdapterDeps): ChannelAdapter {
  const { client, webhookSecret, channelId } = deps;

  function update(raw: RawInboundRequest): TelegramUpdate {
    return (raw.body ?? {}) as TelegramUpdate;
  }

  return {
    channelId,
    capabilities: telegramManifest.capabilities,

    verifyInboundWebhook(raw: RawInboundRequest): boolean {
      // GENERIC (every adapter verifies); the SCHEME is Telegram-specific: a shared
      // secret echoed in a header, not an HMAC over the body (see signature.ts).
      const header = raw.headers[TELEGRAM_SECRET_HEADER];
      const value = Array.isArray(header) ? header[0] : header;
      return verifyTelegramSecretToken(value, webhookSecret);
    },

    resolveExternalConversationId(raw: RawInboundRequest): string {
      // TELEGRAM-SPECIFIC: the conversation id is message.chat.id (a number; stringified
      // because the correlation store keys on strings). In a private chat it equals
      // from.id, but chat.id is the value sendMessage needs as `chat_id`, so it's the
      // right key regardless. Throws (like the Webex adapter) on a payload with no
      // message — e.g. an edited_message or my_chat_member update.
      const chatId = update(raw).message?.chat?.id;
      if (chatId === undefined || chatId === null) throw new Error('Telegram update missing message.chat.id');
      return String(chatId);
    },

    async parseInboundEvent(raw: RawInboundRequest): Promise<NormalizedInboundMessage | null> {
      // Only `message` updates are customer input. edited_message, my_chat_member
      // (the "user blocked the bot" signal), callback_query, etc. return null.
      // GENERIC idea; the field names are Telegram-specific.
      const message = update(raw).message;
      if (!message) return null;

      const chatId = message.chat?.id;
      const sender = message.from;
      if (chatId === undefined || sender?.id === undefined) return null;

      // Private (1:1) chats only — the confirmed channel model, same as Webex's direct
      // space. In groups, privacy mode hides most messages and mention parsing is
      // deliberately out of scope, so a group message is not a conversation we own.
      if (message.chat?.type !== 'private') return null;

      // Never ingest another bot. (Telegram does not deliver the bot's own sends back
      // as updates, unlike Webex, so there is no echo-loop filter to write.)
      if (sender.is_bot) return null;

      // TELEGRAM-SPECIFIC: media messages carry `caption`, not `text`. With
      // attachments disabled we forward the caption as the message and drop the
      // media; a media-only message has nothing to relay, so it is ignored (warned,
      // not silent) rather than creating an empty WxCC task.
      const text = message.text ?? message.caption ?? '';
      if (text.trim() === '') {
        console.warn(
          `[${channelId}] ignoring update ${update(raw).update_id ?? '?'}: no text/caption (attachments not supported yet)`,
        );
        return null;
      }

      // TELEGRAM-SPECIFIC: every customer's first action is pressing "Start", which
      // arrives as the literal text "/start". Forwarding it would open every WxCC task
      // with "/start" in front of the agent. A bare /start (optionally "@botname", no
      // deep-link payload) is therefore swallowed; the customer's next message opens
      // the task. A "/start <payload>" deep link is forwarded as-is.
      if (/^\/start(@\w+)?$/i.test(text.trim())) return null;

      // No follow-up fetch and no People-API call: unlike Webex, the webhook carries
      // the text AND the sender's name inline. username is optional, hence the chain.
      const fullName = [sender.first_name, sender.last_name].filter(Boolean).join(' ');

      return {
        externalConversationId: String(chatId),
        // Telegram has no email; the numeric user id is the stable identity.
        senderId: String(sender.id),
        senderName: fullName || sender.username,
        text,
        attachments: [],
        // Telegram `date` is epoch SECONDS; WxCC's timestampEpoch is milliseconds.
        timestamp: (message.date ?? 0) * 1000,
      };
    },

    async sendOutboundMessage(
      externalConversationId: string,
      message: NormalizedOutboundMessage,
    ): Promise<void> {
      // Attachments are not implemented (capabilities.attachments = false). Warn
      // instead of dropping silently, as the Teams adapter does, so a demo
      // operator can tell why a file never arrived.
      if (message.attachments.length > 0) {
        console.warn(
          `[${channelId}] dropping ${message.attachments.length} outbound attachment(s): not supported yet`,
        );
      }

      // TELEGRAM-SPECIFIC: sendMessage accepts 1-4096 characters, so a long agent reply
      // becomes several sends. They go out sequentially (never in parallel) to keep
      // order and to stay under Telegram's ~1 message/second per-chat limit's retry
      // handling in the client. An attachments-only reply has no text and sends nothing.
      for (const chunk of splitTelegramText(message.text)) {
        await client.sendMessage(externalConversationId, chunk);
      }
    },
  };
}

/** Default instance wired to real config — this is what the registry registers. */
export const telegramAdapter = createTelegramAdapter({
  client: new TelegramClient(config.telegram.botToken),
  webhookSecret: config.telegram.webhookSecret,
  channelId: telegramManifest.channelId,
});
