// Telegram channel manifest.
//
// Small, declarative description of this channel: its identity and capabilities.
// See src/channels/webex-messaging/manifest.ts for the pattern this follows.

import { config } from '../../config';

export const telegramManifest = {
  /**
   * MUST match the "channel" name configured on the Custom Messaging channel in
   * WxCC Control Hub. Sourced from env so the code and the Control Hub config
   * can't drift apart.
   */
  channelId: config.telegram.channelName,

  // Text only for the first slice (same staging as Teams). Flip to true only once
  // adapter.ts really handles files: inbound via getFile + FileRelay (Telegram's
  // download URL embeds the bot token, so it must be re-hosted), outbound via
  // multipart upload. Read "Attachments across channels" in
  // docs/architecture-multi-channel.md first; limits are in docs/telegram-webhooks.md.
  capabilities: { attachments: false },
} as const;
