import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp, type ErrorReply, type TestApp } from './helpers.js';

describe('rate limiting', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await startTestApp({ RATE_LIMIT_ENABLED: true, RATE_LIMIT_MAX: 5 }, { workers: false });
  });
  afterAll(() => t.close());

  it('returns 429 in the standard envelope once a principal exceeds its budget', async () => {
    const token = t.token('customer');
    const replies = [];
    for (let i = 0; i < 6; i++) replies.push(await t.call('GET', '/api/surge?lat=12.97&lng=77.59', { token }));

    expect(replies.slice(0, 5).map((reply) => reply.status)).toEqual(Array(5).fill(200));
    const limited = replies[5];
    expect(limited.status).toBe(429);
    expect((limited.body as ErrorReply).error).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      request_id: expect.any(String),
    });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
  });

  it('does not give a fresh budget to each made-up token', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const res = await t.call('GET', '/api/surge?lat=12.97&lng=77.59', { token: `aaaa.bbbb.cccc${i}` });
      statuses.push(res.status);
    }
    // invalid tokens share the caller's address bucket: five rejections, then the limiter
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('budgets each principal separately and exempts the health check', async () => {
    const other = await t.call('GET', '/api/surge?lat=12.97&lng=77.59', { token: t.token('customer') });
    expect(other.status).toBe(200);
    for (let i = 0; i < 8; i++) expect((await t.call('GET', '/health')).status).toBe(200);
  });
});
