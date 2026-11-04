import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';

describe.each(['/healthz', '/api/health'])('GET %s', (path) => {
  it('returns 200 with an ok status and the Node version', async () => {
    const res = await request(createApp()).get(path);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', node: process.version });
  });
});
