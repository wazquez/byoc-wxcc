import { describe, it, expect, vi, afterEach } from 'vitest';
import { WxccTasksClient } from '../src/core/wxcc/tasks-client';
import { WxccTokenManager, InMemoryTokenStore } from '../src/core/wxcc/token-manager';

const BASE = 'https://api.wxcc-us1.cisco.com';

function tokenManager() {
  // Seed a comfortably-valid token (far-future expiry) so getAccessToken() returns it
  // without a proactive refresh — these tests exercise the task calls, not refresh.
  const store = new InMemoryTokenStore({ accessToken: 'tok', refreshToken: 'ref', expiresAt: 86_400_000 });
  return new WxccTokenManager({ clientId: 'c', clientSecret: 's', store, now: () => 0 });
}

function jsonResponse(body: object, ok = true, status = 200) {
  return { ok, status, text: async () => JSON.stringify(body) } as Response;
}

afterEach(() => vi.unstubAllGlobals());

// These tests pin the GA ("enhanced") BYOC wire contract from Cisco's guide
// (developer.webex.com .../bring-your-own-custom-messaging-channel): address-based
// origin/destination, everything channel-related under `channelProperties`, and
// `direction` + `timestampEpoch` inside `message`. The legacy shape
// (`channelParams`, `origin.id`, `fileUrl`, `mediaType`) must NOT be sent — the guide
// says the two schemas are not interchangeable and sending both is not supported.
describe('WxccTasksClient', () => {
  it('creates a task with the GA channelProperties body and returns the taskId from data.id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'task-123' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    const taskId = await client.createTask({
      originAddress: 'customer-1',
      originName: 'Customer One',
      destinationAddress: 'support@channel.biz',
      channel: 'Webex-messaging',
      message: { aliasId: 'a1', text: 'hello', timestamp: 111 },
    });

    expect(taskId).toBe('task-123');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/v2/tasks`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    // toEqual (not toMatchObject): the exact body matters, including the ABSENCE of
    // every legacy field.
    expect(JSON.parse(init.body)).toEqual({
      origin: { address: 'customer-1', type: 'customerAddress', name: 'Customer One' },
      destination: { address: 'support@channel.biz', type: 'businessAddress' },
      channelProperties: {
        channelType: 'customMessaging',
        channel: 'Webex-messaging',
        message: {
          type: 'text',
          direction: 'inbound',
          aliasId: 'a1',
          text: 'hello',
          timestampEpoch: 111,
        },
      },
    });
  });

  it('falls back to the origin address for origin.name when no display name is given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'task-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    await client.createTask({
      originAddress: 'customer-1',
      destinationAddress: 'support@channel.biz',
      channel: 'ch',
      message: { aliasId: 'a1', text: 'hello', timestamp: 111 },
    });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).origin).toEqual({
      address: 'customer-1',
      type: 'customerAddress',
      name: 'customer-1',
    });
  });

  it('sends type "text-with-attachments" and maps attachment fileUrl -> url when attachments are present', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'task-456' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    const attachments = [{ fileName: 'order.pdf', mimeType: 'application/pdf', fileUrl: 'https://relay.example/files/1' }];
    await client.createTask({
      originAddress: 'customer-1',
      destinationAddress: 'support@channel.biz',
      channel: 'Webex-messaging',
      message: { aliasId: 'a1', text: 'see attached', timestamp: 111, attachments },
    });

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.channelProperties.message).toEqual({
      type: 'text-with-attachments',
      direction: 'inbound',
      aliasId: 'a1',
      text: 'see attached',
      timestampEpoch: 111,
      // Core's NormalizedAttachment says `fileUrl`; the WxCC wire says `url`.
      attachments: [{ fileName: 'order.pdf', mimeType: 'application/pdf', url: 'https://relay.example/files/1' }],
    });
  });

  it('allows an attachment-only message: empty text is valid when at least one attachment is supplied', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'task-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    await client.createTask({
      originAddress: 'c',
      destinationAddress: 'd',
      channel: 'ch',
      message: {
        aliasId: 'a',
        text: '',
        timestamp: 1,
        attachments: [{ fileName: 'a.png', mimeType: 'image/png', fileUrl: 'https://relay.example/files/2' }],
      },
    });

    const message = JSON.parse(fetchMock.mock.calls[0][1].body).channelProperties.message;
    expect(message.type).toBe('text-with-attachments');
    expect(message.text).toBe('');
  });

  it('omits the attachments field for a text-only message (an empty array is rejected for type "text")', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'task-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    await client.createTask({
      originAddress: 'c',
      destinationAddress: 'd',
      channel: 'ch',
      message: { aliasId: 'a', text: 'hi', timestamp: 1, attachments: [] },
    });

    const message = JSON.parse(fetchMock.mock.calls[0][1].body).channelProperties.message;
    expect(message.type).toBe('text');
    expect(message).not.toHaveProperty('attachments');
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   \n '],
  ])('rejects a message with %s text and no attachments before calling WxCC', async (_label, text) => {
    // WxCC would reject this with a 400 / INVALID_CONTENT; failing here gives a clear
    // local error instead and saves a round trip.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    await expect(
      client.createTask({
        originAddress: 'c',
        destinationAddress: 'd',
        channel: 'ch',
        message: { aliasId: 'a', text, timestamp: 1 },
      }),
    ).rejects.toThrow(/no text and no attachments/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('appends a message to the correct task path with channelProperties (no mediaType/channelParams)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: { id: 'a2' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    await client.appendMessage('task-123', 'Webex-messaging', { aliasId: 'a2', text: 'more', timestamp: 222 });

    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/v2/tasks/task-123/messages`);
    // The Task Messages body carries NO origin/destination (the URL identifies the
    // task), but `channel` is required and must match the one used at Create Task.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      channelProperties: {
        channelType: 'customMessaging',
        channel: 'Webex-messaging',
        message: {
          type: 'text',
          direction: 'inbound',
          aliasId: 'a2',
          text: 'more',
          timestampEpoch: 222,
        },
      },
    });
  });

  it('refreshes and retries once on a 401', async () => {
    const fetchMock = vi
      .fn()
      // first task call: 401
      .mockResolvedValueOnce(jsonResponse({}, false, 401))
      // token refresh call
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 'tok2', expires_in: 1209600 }), text: async () => '' } as unknown as Response)
      // retried task call: success
      .mockResolvedValueOnce(jsonResponse({ data: { id: 'task-9' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new WxccTasksClient(BASE, tokenManager());
    const taskId = await client.createTask({
      originAddress: 'c', destinationAddress: 'd', channel: 'ch', message: { aliasId: 'a', text: 't', timestamp: 1 },
    });

    expect(taskId).toBe('task-9');
    // retried task call used the refreshed token
    expect(fetchMock.mock.calls[2][1].headers.Authorization).toBe('Bearer tok2');
  });

  it('throws on a non-401 error status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ msg: 'bad' }, false, 400)));
    const client = new WxccTasksClient(BASE, tokenManager());
    await expect(
      client.createTask({ originAddress: 'c', destinationAddress: 'd', channel: 'ch', message: { aliasId: 'a', text: 't', timestamp: 1 } }),
    ).rejects.toThrow(/failed: 400/);
  });
});
