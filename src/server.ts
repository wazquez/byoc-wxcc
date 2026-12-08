// Process entrypoint AND composition root: build the dependency graph, wire the
// routes, and start listening. This is the one place allowed to know about both
// core and channels — it's the wiring layer, not core itself.
//
// Binds 0.0.0.0 on $PORT (Cloud Run's contract). Keep the app assembly in app.ts so
// it stays testable without a live socket.

import { createApp } from './app';
import { config } from './config';
import {
  CHANNEL_SLUGS,
  getChannel,
  registerAllChannels,
  resolveEnabledChannels,
  type ChannelSlug,
} from './core/registry';
import { InMemoryCorrelationStore } from './core/state/in-memory-store';
import { InMemoryTokenStore, WxccTokenManager } from './core/wxcc/token-manager';
import { WxccTasksClient } from './core/wxcc/tasks-client';
import { Orchestrator } from './core/orchestration/orchestrator';
import { wxccWebhookRoute } from './core/webhooks/route';
import { filesRoute } from './core/files';
import { describeWebhooks } from './webhook-paths';
import { webexMessagingAdapter, webexMessagingFileRelay } from './channels/webex-messaging/adapter';
import { webexMessagingWebhookRoute } from './channels/webex-messaging/webhook-route';
import { teamsAdapter } from './channels/teams/adapter';
import { teamsWebhookRoute } from './channels/teams/webhook-route';
import { telegramAdapter } from './channels/telegram/adapter';
import { telegramWebhookRoute } from './channels/telegram/webhook-route';

function buildOrchestrator(enabled: readonly ChannelSlug[]): Orchestrator {
  // State + auth: in-memory for the first slice, both behind swappable interfaces.
  const store = new InMemoryCorrelationStore();
  const tokenStore = new InMemoryTokenStore({
    accessToken: config.wxcc.accessToken,
    refreshToken: config.wxcc.refreshToken,
    expiresAt: 0, // unknown at boot — trust the bootstrap token until a 401 forces refresh
  });
  const tokens = new WxccTokenManager({
    clientId: config.wxcc.clientId,
    clientSecret: config.wxcc.clientSecret,
    store: tokenStore,
  });
  const tasksClient = new WxccTasksClient(config.wxcc.apiBaseUrl, tokens);

  // Per-channel business address (Create Task destination.address) — each channel
  // resolves to its own Custom Messaging asset, so this can't be a single value
  // (see the doc comment on OrchestratorDeps.getBusinessAddress). Adding a
  // channel means adding one entry here, the same one-line shape as
  // registerChannel() in registry.ts.
  //
  // Only ENABLED channels get an entry: a disabled channel's env vars (which may be
  // unset on this deployment) are never read, and an event for it fails the lookup
  // below loudly instead of using a stale/empty address.
  const businessAddressByChannel: Record<string, string> = {
    ...(enabled.includes(CHANNEL_SLUGS.webexMessaging)
      ? { [config.webexMessaging.channelName]: config.webexMessaging.businessAddress }
      : {}),
    ...(enabled.includes(CHANNEL_SLUGS.teams)
      ? { [config.teams.channelName]: config.teams.businessAddress }
      : {}),
    ...(enabled.includes(CHANNEL_SLUGS.telegram)
      ? { [config.telegram.channelName]: config.telegram.businessAddress }
      : {}),
  };

  return new Orchestrator({
    store,
    tasksClient,
    getAdapter: getChannel,
    getBusinessAddress: (channelId) => {
      const address = businessAddressByChannel[channelId];
      if (!address) throw new Error(`No configured business address for channel "${channelId}"`);
      return address;
    },
  });
}

function main(): void {
  // Which channels this process runs (ENABLED_CHANNELS; unset = all). Throws on a
  // typo, so a misconfigured deploy fails at startup rather than half-working.
  const enabled = resolveEnabledChannels(config.enabledChannels);
  const isEnabled = (slug: ChannelSlug): boolean => enabled.includes(slug);
  console.log(`[boot] channels enabled: ${enabled.join(', ')}`);
  // The exact URLs to register in each platform (full URLs when PUBLIC_BASE_URL is set).
  for (const line of describeWebhooks(enabled, config.publicBaseUrl)) console.log(`[boot]   ${line}`);

  registerAllChannels(enabled);
  const orchestrator = buildOrchestrator(enabled);

  const app = createApp({
    // A disabled channel's router is simply not passed, so its webhook URL 404s —
    // nothing can reach an adapter that was never registered.
    webexInbound: isEnabled(CHANNEL_SLUGS.webexMessaging)
      ? webexMessagingWebhookRoute(webexMessagingAdapter, orchestrator.handleInboundMessage)
      : undefined,
    teamsInbound: isEnabled(CHANNEL_SLUGS.teams)
      ? teamsWebhookRoute(teamsAdapter, orchestrator.handleInboundMessage)
      : undefined,
    telegramInbound: isEnabled(CHANNEL_SLUGS.telegram)
      ? telegramWebhookRoute(telegramAdapter, orchestrator.handleInboundMessage)
      : undefined,
    wxccOutbound: wxccWebhookRoute({
      secret: config.wxcc.assetWebhookSecret,
      onOutboundEvent: orchestrator.handleOutboundEvent,
    }),
    // Serves attachment bytes the Webex adapter staged via FileRelay (see
    // src/core/files/relay.ts). The relay instance is OWNED by the adapter module
    // (webexMessagingFileRelay), not built here — it must be the exact instance
    // adapter.ts calls stage() on, or a staged URL would 404. With a single
    // channel, mounting one relay at /files is unambiguous; a second channel with
    // its own relay would need its own path prefix (e.g. /files/teams) rather than
    // sharing this mount. Only mounted when Webex is enabled: no other channel uses it.
    files: isEnabled(CHANNEL_SLUGS.webexMessaging) ? filesRoute(webexMessagingFileRelay) : undefined,
  });

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`wxcc-byoc-middleware listening on :${config.port} (Node ${process.version})`);
  });
}

main();
