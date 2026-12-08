// The public webhook paths this service exposes — defined once so the route mounting
// (app.ts) and the startup log (server.ts) can never disagree about them.
//
// Each enabled channel owns one inbound path; WxCC's outbound/subscription webhook is
// shared by all channels. These are the URLs an operator registers in the external
// platforms (Webex webhook, Azure Bot messaging endpoint, Control Hub asset), so
// printing them at boot (see describeWebhooks) removes a copy-paste-the-wrong-URL
// failure mode when running several services from one image.

import type { ChannelSlug } from './core/registry'; // type-only: erased at build, no import cycle

/**
 * Inbound webhook path per channel. Typed as a Record over ChannelSlug on purpose: adding
 * a slug to the registry without adding its path here is a COMPILE error, not a channel
 * that quietly has no URL.
 */
export const CHANNEL_WEBHOOK_PATHS: Record<ChannelSlug, string> = {
  'webex-messaging': '/webhooks/webex-messaging',
  teams: '/webhooks/teams',
  telegram: '/webhooks/telegram',
};

/** WxCC -> middleware: asset-level outbound webhook AND Subscriptions API events. */
export const WXCC_WEBHOOK_PATH = '/webhooks/wxcc';

/**
 * Human-readable lines for the startup log: one per ENABLED channel plus the WxCC
 * webhook. Full URLs when `publicBaseUrl` (PUBLIC_BASE_URL) is set — copy-paste ready —
 * otherwise bare paths. A disabled channel is omitted (it has no live webhook).
 */
export function describeWebhooks(
  enabled: readonly ChannelSlug[],
  publicBaseUrl: string | undefined,
): string[] {
  const base = (publicBaseUrl ?? '').trim().replace(/\/+$/, '');
  const rows: [label: string, path: string][] = [
    ...enabled.map((slug): [string, string] => [slug, CHANNEL_WEBHOOK_PATHS[slug]]),
    ['wxcc (outbound)', WXCC_WEBHOOK_PATH],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, path]) => `${label.padEnd(width)}  POST ${base}${path}`);
}
