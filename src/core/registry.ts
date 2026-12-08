// Channel registry: the one place in core that learns a channel exists.
//
// Adding a channel is meant to be a one-line change here (per the checklist in
// docs/architecture-multi-channel.md) and nothing else under src/core/. Core's
// orchestration looks channels up by `channelId` — which must match the "channel"
// name configured in WxCC Control Hub — so both the inbound route wiring and the
// outbound webhook dispatcher can find the right adapter.

import type { ChannelAdapter } from './channel-adapter';
// The single, intentional core -> channel reference (see registerAllChannels below).
import { webexMessagingAdapter } from '../channels/webex-messaging/adapter';
import { teamsAdapter } from '../channels/teams/adapter';
import { telegramAdapter } from '../channels/telegram/adapter';

const adapters = new Map<string, ChannelAdapter>();

/**
 * Register a channel adapter. Throws on duplicate `channelId` so a
 * copy-paste-and-forgot-to-rename mistake fails loudly at startup instead of
 * silently shadowing another channel.
 */
export function registerChannel(adapter: ChannelAdapter): void {
  if (adapters.has(adapter.channelId)) {
    throw new Error(`Duplicate channelId registered: "${adapter.channelId}"`);
  }
  adapters.set(adapter.channelId, adapter);
}

/** Look up the adapter that owns a given channelId, if any. */
export function getChannel(channelId: string): ChannelAdapter | undefined {
  return adapters.get(channelId);
}

/** All registered adapters (e.g. to mount each one's inbound webhook route). */
export function listChannels(): ChannelAdapter[] {
  return [...adapters.values()];
}

/**
 * Stable identifiers for the channels this codebase ships — what an operator types
 * in `ENABLED_CHANNELS`.
 *
 * Deliberately NOT the same thing as `adapter.channelId`: that value is read from
 * `*_CHANNEL_NAME` env vars and must match the channel name configured in Control Hub
 * (it can be `Webex-messaging`, `my-teams-bot`, ...), so it can't serve as a fixed
 * switch. A slug is fixed in code, lowercase, and never configurable.
 */
export const CHANNEL_SLUGS = {
  webexMessaging: 'webex-messaging',
  teams: 'teams',
  telegram: 'telegram',
} as const;

export type ChannelSlug = (typeof CHANNEL_SLUGS)[keyof typeof CHANNEL_SLUGS];

/** Every shipped channel, keyed by slug. Adding a channel = one import + one entry here. */
const KNOWN_CHANNELS: Record<ChannelSlug, ChannelAdapter> = {
  [CHANNEL_SLUGS.webexMessaging]: webexMessagingAdapter,
  [CHANNEL_SLUGS.teams]: teamsAdapter,
  [CHANNEL_SLUGS.telegram]: telegramAdapter,
};

export const KNOWN_CHANNEL_SLUGS = Object.keys(KNOWN_CHANNELS) as ChannelSlug[];

/**
 * Parse the `ENABLED_CHANNELS` env value (comma-separated slugs) into the list of
 * channels this process should run.
 *
 *   unset / empty / whitespace -> EVERY shipped channel. This is the non-breaking
 *       default: a deployment that predates the toggle behaves exactly as before.
 *   "teams" / "webex-messaging,teams" -> just those, deduplicated, order preserved.
 *       Case and surrounding spaces are ignored.
 *   unknown slug, or a list with no names ("," / " , ") -> THROWS at startup. A typo
 *       must not silently run the wrong set of channels (or none), so we fail fast
 *       with the list of valid slugs in the message.
 */
export function resolveEnabledChannels(raw: string | undefined): ChannelSlug[] {
  if (raw === undefined || raw.trim() === '') return [...KNOWN_CHANNEL_SLUGS];

  const requested = raw
    .split(',')
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean);
  if (requested.length === 0) {
    throw new Error(
      `ENABLED_CHANNELS="${raw}" contains no channel names. ` +
        `Use a comma-separated list of: ${KNOWN_CHANNEL_SLUGS.join(', ')} — or leave it unset to enable all.`,
    );
  }

  const unknown = requested.filter((slug) => !(KNOWN_CHANNEL_SLUGS as string[]).includes(slug));
  if (unknown.length > 0) {
    throw new Error(
      `ENABLED_CHANNELS has unknown channel(s): ${unknown.join(', ')}. ` +
        `Valid values: ${KNOWN_CHANNEL_SLUGS.join(', ')}.`,
    );
  }

  return [...new Set(requested)] as ChannelSlug[];
}

/**
 * Register the enabled channels' adapters. Called once at startup.
 *
 * `enabled` defaults to every shipped channel, so existing callers keep working.
 * Channels NOT in the list are never registered, which makes them invisible to
 * `getChannel()` — the orchestrator then can't resolve them for an outbound event.
 * (Mounting/not mounting their webhook routes is the composition root's job — see
 * server.ts — using the same `enabled` list.)
 *
 * This is the ONE place in core that references concrete channels — by design (see
 * the checklist in docs/architecture-multi-channel.md). Adding a future channel is one
 * import + one slug/`KNOWN_CHANNELS` entry above; nothing else under src/core/ changes.
 */
export function registerAllChannels(enabled: readonly ChannelSlug[] = KNOWN_CHANNEL_SLUGS): void {
  for (const slug of enabled) {
    const adapter = KNOWN_CHANNELS[slug];
    if (!adapter) {
      throw new Error(`Cannot register unknown channel "${slug}". Valid: ${KNOWN_CHANNEL_SLUGS.join(', ')}.`);
    }
    registerChannel(adapter);
  }
}
