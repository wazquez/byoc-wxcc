import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app';

// server.ts passes `undefined` for a disabled channel's router (ENABLED_CHANNELS).
// These tests pin what that means on the wire: the channel's webhook URL simply does
// not exist (404), while enabled channels and the health probe are untouched.
function stubRouter() {
  const r = express.Router();
  r.post('/', (_req, res) => res.status(200).send('ok'));
  return r;
}

describe('createApp route mounting for the channel toggle', () => {
  it('mounts only the channel routers it is given', async () => {
    const app = createApp({ teamsInbound: stubRouter() });

    expect((await request(app).post('/webhooks/teams')).status).toBe(200);
    expect((await request(app).post('/webhooks/webex-messaging')).status).toBe(404);
  });

  it('does not mount /files when no relay router is given (Webex disabled)', async () => {
    const app = createApp({ teamsInbound: stubRouter() });
    expect((await request(app).get('/files/some-id')).status).toBe(404);
  });

  it('keeps the health probe and the WxCC webhook available regardless of channels', async () => {
    const app = createApp({ wxccOutbound: stubRouter() });
    expect((await request(app).get('/api/health')).status).toBe(200);
    expect((await request(app).post('/webhooks/wxcc')).status).toBe(200);
  });
});
