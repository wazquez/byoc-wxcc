// Teams channel manifest.
//
// Small, declarative description of this channel: its identity and capabilities.
// See src/channels/webex-messaging/manifest.ts for the pattern this follows.

import { config } from '../../config';

export const teamsManifest = {
  /**
   * MUST match the "channel" name configured on the Custom Messaging channel in
   * WxCC Control Hub. Sourced from env so the code and the Control Hub config
   * can't drift apart.
   */
  channelId: config.teams.channelName,

  // TODO: set to true only once attachment handling is actually implemented in
  // adapter.ts (inbound re-hosting via FileRelay + outbound re-upload). See
  // "Attachments across channels" in docs/architecture-multi-channel.md before
  // building this — Teams' own attachment mechanics (contentUrl auth, size/type
  // limits) are noted in docs/teams-webhooks.md but not yet wired up here.
  capabilities: { attachments: false },
} as const;
