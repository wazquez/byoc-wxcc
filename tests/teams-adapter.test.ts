import { describe, it, expect, vi } from 'vitest';
import { createTeamsAdapter } from '../src/channels/teams/adapter';
import type { ChannelAdapter, RawInboundRequest } from '../src/core/channel-adapter';
import type { TeamsKeyStore } from '../src/channels/teams/signature';
import type { TeamsClient } from '../src/channels/teams/client';

const APP_ID = 'test-app-id';

// resolveExternalConversationId reads raw.body directly and never calls
// verifyInboundWebhook itself (core calls them separately) — an empty key
// store is fine for these tests since none of them touch JWT verification.
const noKeys: TeamsKeyStore = { getKey: () => undefined };

/** Minimal fake TeamsClient — no network. Records what sendMessage was called with. */
function fakeClient(): Pick<TeamsClient, 'sendMessage'> {
  return { sendMessage: vi.fn(async () => {}) };
}

function makeAdapter(client: Pick<TeamsClient, 'sendMessage'> = fakeClient()): ChannelAdapter {
  return createTeamsAdapter({
    appId: APP_ID,
    keyStore: noKeys,
    channelId: 'teams',
    client: client as TeamsClient,
  });
}

function rawFor(body: Record<string, unknown>): RawInboundRequest {
  return { headers: {}, rawBody: Buffer.from(JSON.stringify(body)), body };
}

/** Copies `obj` without `key` — avoids unused-destructured-variable lint noise. */
function without<T extends Record<string, unknown>>(obj: T, key: keyof T): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  delete copy[key as string];
  return copy;
}

const personalMessage = {
  type: 'message',
  id: 'activity-1',
  timestamp: '2026-07-13T10:00:00.000Z',
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  channelId: 'msteams',
  from: { id: 'user-29-id', name: 'Jane Customer' },
  conversation: { conversationType: 'personal', id: 'conv-1' },
  recipient: { id: 'bot-28-id', name: 'Teams TestBot' },
  textFormat: 'plain',
  text: 'Hello Teams TestBot',
};

describe('TeamsAdapter.resolveExternalConversationId', () => {
  it("resolves the Activity's conversation.id", () => {
    expect(makeAdapter().resolveExternalConversationId(rawFor(personalMessage))).toBe('conv-1');
  });

  it('throws when the activity has no conversation.id', () => {
    expect(() => makeAdapter().resolveExternalConversationId(rawFor(without(personalMessage, 'conversation')))).toThrow(
      /conversation\.id/,
    );
  });
});

describe('TeamsAdapter.parseInboundEvent', () => {
  it('normalizes a personal-chat message activity', async () => {
    const msg = await makeAdapter().parseInboundEvent(rawFor(personalMessage));
    expect(msg).toEqual({
      externalConversationId: 'conv-1',
      senderId: 'user-29-id',
      senderName: 'Jane Customer',
      text: 'Hello Teams TestBot',
      attachments: [],
      timestamp: Date.parse('2026-07-13T10:00:00.000Z'),
    });
  });

  it('leaves senderName undefined when the activity has no from.name', async () => {
    const msg = await makeAdapter().parseInboundEvent(
      rawFor({ ...personalMessage, from: { id: personalMessage.from.id } }),
    );
    expect(msg?.senderName).toBeUndefined();
  });

  it('ignores non-"message" activities (e.g. conversationUpdate)', async () => {
    const update = { ...personalMessage, type: 'conversationUpdate' };
    expect(await makeAdapter().parseInboundEvent(rawFor(update))).toBeNull();
  });

  it('returns null when the activity is missing conversation.id or from.id', async () => {
    expect(await makeAdapter().parseInboundEvent(rawFor(without(personalMessage, 'conversation')))).toBeNull();
  });

  it('defaults text to an empty string when absent (e.g. an attachments-only message)', async () => {
    const msg = await makeAdapter().parseInboundEvent(rawFor(without(personalMessage, 'text')));
    expect(msg?.text).toBe('');
  });
});

describe('TeamsAdapter.sendOutboundMessage', () => {
  it('sends via the cached serviceUrl + swapped from/recipient from a prior inbound activity', async () => {
    const client = fakeClient();
    const adapter = makeAdapter(client);
    // Matches the REAL webhook route's call order (verifyInboundWebhook then
    // parseInboundEvent — see webhook-route.ts), not resolveExternalConversationId,
    // which core never actually calls. An earlier version of this test called
    // resolveExternalConversationId here instead, which passed for the wrong
    // reason: the production cache-population bug this test exists to catch
    // was ALSO in the method this test was warming the cache with, so the test
    // never could have caught it.
    await adapter.parseInboundEvent(rawFor(personalMessage));

    await adapter.sendOutboundMessage('conv-1', { text: 'An agent will be right with you.', attachments: [], timestamp: 1 });

    expect(client.sendMessage).toHaveBeenCalledWith({
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversationId: 'conv-1',
      from: { id: 'bot-28-id', name: 'Teams TestBot' },
      recipient: { id: 'user-29-id', name: 'Jane Customer' },
      text: 'An agent will be right with you.',
    });
  });

  it('throws when no inbound activity has been seen for this conversation', async () => {
    const adapter = makeAdapter();
    await expect(
      adapter.sendOutboundMessage('never-seen-conv', { text: 'hi', attachments: [], timestamp: 1 }),
    ).rejects.toThrow(/no cached/i);
  });

  it('REGRESSION: calling resolveExternalConversationId alone does NOT populate the cache — core never calls it', async () => {
    // Guards against the bug where the serviceUrl/identity cache was populated
    // inside resolveExternalConversationId, a method neither webhook route in
    // this codebase actually invokes — confirmed against live traffic, where
    // every outbound reply failed despite a visibly successful inbound message.
    const adapter = makeAdapter();
    adapter.resolveExternalConversationId(rawFor(personalMessage));

    await expect(
      adapter.sendOutboundMessage('conv-1', { text: 'hi', attachments: [], timestamp: 1 }),
    ).rejects.toThrow(/no cached/i);
  });

  it('still sends the text (with a warning) when the message carries attachments', async () => {
    const client = fakeClient();
    const adapter = makeAdapter(client);
    await adapter.parseInboundEvent(rawFor(personalMessage));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await adapter.sendOutboundMessage('conv-1', {
      text: 'here is the doc',
      attachments: [{ fileName: 'a.pdf', mimeType: 'application/pdf', fileUrl: 'https://wxcc.example/signed/a' }],
      timestamp: 1,
    });

    expect(client.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'here is the doc' }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropping 1 attachment'));
    warn.mockRestore();
  });
});
