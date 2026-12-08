import { describe, it, expect, vi, afterEach } from 'vitest';
import { TelegramApiError, TelegramClient, splitTelegramText } from '../src/channels/telegram/client';
import { createTelegramAdapter } from '../src/channels/telegram/adapter';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('TelegramClient.sendMessage', () => {
  it('POSTs chat_id + text to the token-in-path URL with no parse_mode and previews off', async () => {
    const fetchMock = vi.fn(async () => json(200, { ok: true, result: {} }));
    vi.stubGlobal('fetch', fetchMock);

    await new TelegramClient('123:ABC').sendMessage('1111111', 'hello');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({ chat_id: '1111111', text: 'hello', link_preview_options: { is_disabled: true } });
    expect(body).not.toHaveProperty('parse_mode');
  });

  it('retries a 429 after retry_after seconds, then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } }))
      .mockResolvedValueOnce(json(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const sleep = vi.fn(async () => {});

    await new TelegramClient('t', { sleep }).sendMessage('1', 'hi');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(3000);
  });

  it('caps an enormous retry_after and gives up after the retry budget', async () => {
    const fetchMock = vi.fn(async () =>
      json(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 9999 } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const sleep = vi.fn(async () => {});

    await expect(new TelegramClient('t', { sleep }).sendMessage('1', 'hi')).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 try + 2 retries
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(30_000);
  });

  it('throws TelegramApiError with the description on a 403 (user blocked the bot), no retry', async () => {
    const fetchMock = vi.fn(async () =>
      json(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const err = await new TelegramClient('t').sendMessage('1', 'hi').catch((e) => e);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect(err.status).toBe(403);
    expect(err.message).toContain('blocked by the user');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never puts the bot token in an error message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { ok: false, description: 'Bad Request: chat not found' })));
    const err = await new TelegramClient('SECRET-TOKEN-123').sendMessage('1', 'hi').catch((e) => e);
    expect(err.message).not.toContain('SECRET-TOKEN-123');
  });

  it('survives a non-JSON error body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' })));
    await expect(new TelegramClient('t').sendMessage('1', 'hi')).rejects.toMatchObject({ status: 502 });
  });
});

describe('splitTelegramText', () => {
  it('returns short text untouched', () => {
    expect(splitTelegramText('hello')).toEqual(['hello']);
  });

  it('drops empty/whitespace-only text', () => {
    expect(splitTelegramText('')).toEqual([]);
    expect(splitTelegramText('   \n ')).toEqual([]);
  });

  it('keeps exactly-4096-character text in one piece', () => {
    expect(splitTelegramText('a'.repeat(4096))).toHaveLength(1);
  });

  it('splits over-long text at a word boundary, every chunk within the limit, nothing lost', () => {
    const text = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' ');
    const chunks = splitTelegramText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4096);
    expect(chunks.join(' ').split(/\s+/)).toEqual(text.split(/\s+/));
  });

  it('prefers a paragraph break over a space', () => {
    const para1 = 'a'.repeat(3000);
    const para2 = 'b '.repeat(1000).trim();
    expect(splitTelegramText(`${para1}\n\n${para2}`)).toEqual([para1, para2]);
  });

  it('hard-splits an unbroken string without cutting a surrogate pair', () => {
    const text = 'x'.repeat(4095) + '😀' + 'y'.repeat(10); // emoji straddles the 4096 boundary
    const chunks = splitTelegramText(text);
    expect(chunks[0]).toBe('x'.repeat(4095));
    expect(chunks[1]).toBe('😀' + 'y'.repeat(10));
  });
});

describe('telegram adapter sendOutboundMessage', () => {
  const make = (sendMessage = vi.fn(async () => {})) => ({
    sendMessage,
    adapter: createTelegramAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: { sendMessage } as any,
      webhookSecret: 's',
      channelId: 'telegram',
    }),
  });
  const out = (text: string, attachments: { fileName: string; mimeType: string; fileUrl: string }[] = []) => ({
    text,
    attachments,
    timestamp: 0,
  });

  it('sends the reply text to the chat id', async () => {
    const { adapter, sendMessage } = make();
    await adapter.sendOutboundMessage('1111111', out('Hello customer'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('1111111', 'Hello customer');
  });

  it('sends a long reply as several messages, in order', async () => {
    const { adapter, sendMessage } = make();
    await adapter.sendOutboundMessage('1', out(`${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`));
    expect(sendMessage.mock.calls.map((c) => (c as unknown as string[])[1][0])).toEqual(['a', 'b']);
  });

  it('warns and drops attachments but still sends the text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter, sendMessage } = make();
    await adapter.sendOutboundMessage('1', out('see file', [{ fileName: 'a.pdf', mimeType: 'application/pdf', fileUrl: 'https://x' }]));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('1', 'see file');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropping 1 outbound attachment'));
    warn.mockRestore();
  });

  it('sends nothing for an attachments-only reply', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter, sendMessage } = make();
    await adapter.sendOutboundMessage('1', out('', [{ fileName: 'a.png', mimeType: 'image/png', fileUrl: 'https://x' }]));
    expect(sendMessage).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('propagates a send failure so core can log it', async () => {
    const { adapter } = make(vi.fn(async () => { throw new Error('boom'); }));
    await expect(adapter.sendOutboundMessage('1', out('hi'))).rejects.toThrow('boom');
  });
});
