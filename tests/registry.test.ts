import { describe, it, expect, vi, beforeEach } from 'vitest';

// The registry keeps its adapters in a module-level Map, so each test loads a FRESH
// copy of the module graph (vi.resetModules) — otherwise registrations from one test
// would leak into the next and trip the duplicate-channelId guard.
async function freshRegistry() {
  vi.resetModules();
  const registry = await import('../src/core/registry');
  const { webexMessagingAdapter } = await import('../src/channels/webex-messaging/adapter');
  const { teamsAdapter } = await import('../src/channels/teams/adapter');
  const { telegramAdapter } = await import('../src/channels/telegram/adapter');
  return { ...registry, webexMessagingAdapter, teamsAdapter, telegramAdapter };
}

beforeEach(() => vi.resetModules());

describe('resolveEnabledChannels (parses ENABLED_CHANNELS)', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('enables every shipped channel when the variable is %s (non-breaking default)', async (_label, raw) => {
    // An existing deployment that never sets ENABLED_CHANNELS must behave exactly as
    // before the toggle existed.
    const { resolveEnabledChannels, KNOWN_CHANNEL_SLUGS } = await freshRegistry();
    expect(resolveEnabledChannels(raw)).toEqual([...KNOWN_CHANNEL_SLUGS]);
    expect(KNOWN_CHANNEL_SLUGS).toEqual(['webex-messaging', 'teams', 'telegram']);
  });

  it('returns just the listed channels', async () => {
    const { resolveEnabledChannels } = await freshRegistry();
    expect(resolveEnabledChannels('teams')).toEqual(['teams']);
  });

  it('tolerates spaces, mixed case and duplicates, keeping the order given', async () => {
    const { resolveEnabledChannels } = await freshRegistry();
    expect(resolveEnabledChannels(' Teams , webex-messaging,TEAMS ')).toEqual(['teams', 'webex-messaging']);
  });

  it('fails fast on an unknown slug, naming it and listing the valid ones (typo protection)', async () => {
    const { resolveEnabledChannels } = await freshRegistry();
    expect(() => resolveEnabledChannels('teams,telegramm')).toThrow(/telegramm/);
    expect(() => resolveEnabledChannels('teams,telegramm')).toThrow(/webex-messaging.*teams|teams.*webex-messaging/);
  });

  it('fails fast when the list contains no channel names at all (e.g. ",")', async () => {
    // A set-but-useless value must not silently mean "nothing enabled" or "everything".
    const { resolveEnabledChannels } = await freshRegistry();
    expect(() => resolveEnabledChannels(' , ,')).toThrow(/no channel names/i);
  });
});

describe('registerAllChannels', () => {
  it('registers every shipped channel when called with no argument (back-compat)', async () => {
    const { registerAllChannels, listChannels, webexMessagingAdapter, teamsAdapter, telegramAdapter } =
      await freshRegistry();
    registerAllChannels();
    expect(listChannels().map((a) => a.channelId)).toEqual([
      webexMessagingAdapter.channelId,
      teamsAdapter.channelId,
      telegramAdapter.channelId,
    ]);
  });

  it('registers ONLY the enabled channels; the others are not resolvable', async () => {
    const { registerAllChannels, listChannels, getChannel, webexMessagingAdapter, teamsAdapter } = await freshRegistry();
    registerAllChannels(['teams']);

    expect(listChannels().map((a) => a.channelId)).toEqual([teamsAdapter.channelId]);
    expect(getChannel(teamsAdapter.channelId)).toBe(teamsAdapter);
    // A disabled channel must be invisible to the orchestrator's getAdapter lookup,
    // so an outbound event for it is dropped with a warning instead of delivered.
    expect(getChannel(webexMessagingAdapter.channelId)).toBeUndefined();
  });

  it('rejects an unknown slug even if the caller bypasses resolveEnabledChannels', async () => {
    const { registerAllChannels } = await freshRegistry();
    expect(() => registerAllChannels(['bogus' as never])).toThrow(/bogus/);
  });
});
