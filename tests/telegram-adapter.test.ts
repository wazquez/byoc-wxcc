import { describe, it, expect } from 'vitest';
import { createTelegramAdapter } from '../src/channels/telegram/adapter';
import type { RawInboundRequest } from '../src/core/channel-adapter';

const SECRET = 'test-secret';

function makeAdapter() {
  return createTelegramAdapter({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: {} as any,
    webhookSecret: SECRET,
    channelId: 'telegram',
  });
}

function req(body: unknown): RawInboundRequest {
  return { headers: {}, rawBody: Buffer.from(JSON.stringify(body)), body };
}

describe('telegram adapter resolveExternalConversationId', () => {
  it('returns message.chat.id as a string', () => {
    const update = { update_id: 1, message: { message_id: 5, chat: { id: 1111111, type: 'private' } } };
    expect(makeAdapter().resolveExternalConversationId(req(update))).toBe('1111111');
  });

  it('keeps negative ids (groups/supergroups) intact', () => {
    const update = { message: { chat: { id: -1001234567890, type: 'supergroup' } } };
    expect(makeAdapter().resolveExternalConversationId(req(update))).toBe('-1001234567890');
  });

  it('accepts chat id 0 rather than treating it as missing', () => {
    expect(makeAdapter().resolveExternalConversationId(req({ message: { chat: { id: 0 } } }))).toBe('0');
  });

  it('throws when the update has no message (e.g. edited_message)', () => {
    expect(() => makeAdapter().resolveExternalConversationId(req({ update_id: 2, edited_message: {} }))).toThrow(
      /message\.chat\.id/,
    );
  });

  it('throws on an empty body', () => {
    expect(() => makeAdapter().resolveExternalConversationId(req({}))).toThrow();
  });
});

describe('telegram adapter parseInboundEvent', () => {
  const privateText = (over: Record<string, unknown> = {}, from: Record<string, unknown> = {}) => ({
    update_id: 10000,
    message: {
      message_id: 1365,
      from: { id: 1111111, is_bot: false, first_name: 'Test', last_name: 'User', username: 'testuser', ...from },
      chat: { id: 1111111, type: 'private' },
      date: 1441645532,
      text: 'hello from telegram',
      ...over,
    },
  });
  const parse = (body: unknown) => makeAdapter().parseInboundEvent(req(body));

  it('normalizes a private-chat text message', async () => {
    expect(await parse(privateText())).toEqual({
      externalConversationId: '1111111',
      senderId: '1111111',
      senderName: 'Test User',
      text: 'hello from telegram',
      attachments: [],
      timestamp: 1441645532000, // seconds -> milliseconds
    });
  });

  it('falls back to username, then undefined, when there is no name', async () => {
    const noLast = await parse(privateText({}, { last_name: undefined }));
    expect(noLast?.senderName).toBe('Test');
    const onlyUsername = await parse(privateText({}, { first_name: undefined, last_name: undefined }));
    expect(onlyUsername?.senderName).toBe('testuser');
    const nothing = await parse(privateText({}, { first_name: undefined, last_name: undefined, username: undefined }));
    expect(nothing?.senderName).toBeUndefined();
  });

  it('uses the caption when a media message has no text, and drops the media', async () => {
    const msg = await parse(
      privateText({ text: undefined, caption: 'look at this', photo: [{ file_id: 'x', width: 1, height: 1 }] }),
    );
    expect(msg?.text).toBe('look at this');
    expect(msg?.attachments).toEqual([]);
  });

  it('ignores a media-only message with no text or caption', async () => {
    expect(await parse(privateText({ text: undefined, photo: [{ file_id: 'x' }] }))).toBeNull();
  });

  it('ignores whitespace-only text', async () => {
    expect(await parse(privateText({ text: '   ' }))).toBeNull();
  });

  it('swallows a bare /start (and /start@bot) but forwards a deep-link payload', async () => {
    expect(await parse(privateText({ text: '/start' }))).toBeNull();
    expect(await parse(privateText({ text: '/START@my_bot' }))).toBeNull();
    expect((await parse(privateText({ text: '/start promo42' })))?.text).toBe('/start promo42');
  });

  it('ignores group and supergroup messages', async () => {
    expect(await parse(privateText({ chat: { id: -100123, type: 'supergroup' } }))).toBeNull();
    expect(await parse(privateText({ chat: { id: -4567, type: 'group' } }))).toBeNull();
  });

  it('ignores messages from other bots', async () => {
    expect(await parse(privateText({}, { is_bot: true }))).toBeNull();
  });

  it.each([
    ['edited_message', { update_id: 3, edited_message: { text: 'edit' } }],
    ['my_chat_member', { update_id: 4, my_chat_member: { new_chat_member: { status: 'kicked' } } }],
    ['callback_query', { update_id: 5, callback_query: { id: 'x' } }],
    ['empty body', {}],
  ])('returns null for a non-message update (%s)', async (_label, body) => {
    expect(await parse(body)).toBeNull();
  });

  it('returns null if the sender or chat is missing', async () => {
    expect(await parse({ message: { chat: { id: 1, type: 'private' }, text: 'hi' } })).toBeNull();
    expect(await parse({ message: { from: { id: 1 }, text: 'hi' } })).toBeNull();
  });
});
