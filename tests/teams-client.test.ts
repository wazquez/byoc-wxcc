import { describe, it, expect, vi, afterEach } from 'vitest';
import { TeamsClient } from '../src/channels/teams/client';

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

afterEach(() => vi.unstubAllGlobals());

describe('TeamsClient.getAccessToken', () => {
  it('fetches a client-credentials token with the expected request shape', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password');
    const token = await client.getAccessToken();

    expect(token).toBe('tok-1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = fetchMock.mock.calls[0][1].body as URLSearchParams;
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('app-id');
    expect(body.get('client_secret')).toBe('app-password');
    expect(body.get('scope')).toBe('https://api.botframework.com/.default');
  });

  it('uses the multi-tenant login host when no tenantId is given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);

    await new TeamsClient('app-id', 'app-password').getAccessToken();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token',
      expect.anything(),
    );
  });

  it('uses the real tenant ID in the login URL for a single-tenant registration', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password', { tenantId: 'my-tenant-guid' });
    await client.getAccessToken();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://login.microsoftonline.com/my-tenant-guid/oauth2/v2.0/token',
      expect.anything(),
    );
  });

  it('caches the token and does not re-fetch before expiry', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password');
    await client.getAccessToken();
    await client.getAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes once the cached token is within the expiry skew', async () => {
    let now = 0;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse(200, { access_token: 'tok-2', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password', { now: () => now });
    expect(await client.getAccessToken()).toBe('tok-1');

    now += 3600_000; // advance past expiry
    expect(await client.getAccessToken()).toBe('tok-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws with the response status on a non-2xx token response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'invalid_client' });
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'bad-password');
    await expect(client.getAccessToken()).rejects.toThrow(/401/);
  });
});

describe('TeamsClient.sendMessage', () => {
  it('posts to {serviceUrl}/v3/conversations/{conversationId}/activities with the swapped from/recipient', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password');
    await client.sendMessage({
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversationId: 'conv-1',
      from: { id: 'bot-28-id', name: 'Teams TestBot' },
      recipient: { id: 'user-29-id', name: 'Jane Customer' },
      text: 'hi there',
    });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://smba.trafficmanager.net/amer/v3/conversations/conv-1/activities');
    expect(init.headers.Authorization).toBe('Bearer tok-1');
    expect(JSON.parse(init.body)).toEqual({
      type: 'message',
      from: { id: 'bot-28-id', name: 'Teams TestBot' },
      recipient: { id: 'user-29-id', name: 'Jane Customer' },
      conversation: { id: 'conv-1' },
      text: 'hi there',
    });
  });

  it('strips a trailing slash from serviceUrl before building the URL', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password');
    await client.sendMessage({
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversationId: 'conv-1',
      from: { id: 'bot' },
      recipient: { id: 'user' },
      text: 'hi',
    });

    expect(fetchMock.mock.calls[1][0]).toBe('https://smba.trafficmanager.net/amer/v3/conversations/conv-1/activities');
  });

  it('throws with the response status on a non-2xx send response', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'Too Many Requests' });
    vi.stubGlobal('fetch', fetchMock);

    const client = new TeamsClient('app-id', 'app-password');
    await expect(
      client.sendMessage({
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        conversationId: 'conv-1',
        from: { id: 'bot' },
        recipient: { id: 'user' },
        text: 'hi',
      }),
    ).rejects.toThrow(/429/);
  });
});
