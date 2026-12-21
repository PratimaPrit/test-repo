import { afterAll, describe, expect, it } from 'vitest';
import { NEAR, startTestApp, type TestApp } from './helpers.js';

describe('eval hook', () => {
  let t: TestApp;
  afterAll(() => t?.close());

  it('returns exactly the documented shape and usable tokens', async () => {
    t = await startTestApp({}, { workers: false });
    const res = await t.call('POST', '/api/eval/actors', {
      body: { riders: 2, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 3 },
    });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(2);
    expect(Object.keys(res.body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(res.body.riders[0].capacity).toBe(3);
    expect(Object.keys(res.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(res.body.customers[0]).sort()).toEqual(['id', 'token']);

    const [rider] = res.body.riders;
    const profile = await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body).toMatchObject({ capacity: 3, online: true });
    expect((await t.ping(rider, NEAR)).status).toBe(200);

    const empty = await t.call('POST', '/api/eval/actors', { body: {} });
    expect(empty.body).toEqual({ riders: [], restaurants: [], customers: [] });
    await t.close();
  });

  it('requires X-Eval-Token when one is configured', async () => {
    t = await startTestApp({ EVAL_HOOK_TOKEN: 'grader-token' }, { workers: false });
    const invalid = await t.call('POST', '/api/eval/actors', { body: { customers: -1 } });
    expect(invalid.status).toBe(401);
    const without = await t.call('POST', '/api/eval/actors', { body: { customers: 1 } });
    const withToken = await t.call('POST', '/api/eval/actors', { body: { customers: 1 }, headers: { 'x-eval-token': 'grader-token' } });
    expect([without.status, withToken.status]).toEqual([401, 200]);
    await t.close();
  });

  it('does not exist when the flag is off', async () => {
    t = await startTestApp({ EVAL_HOOKS_ENABLED: false, MOCK_PAYMENTS_ENABLED: false }, { workers: false });
    const actors = await t.call('POST', '/api/eval/actors', { body: { riders: 1 } });
    const pay = await t.call('POST', '/api/payments/mock/7b0a4f0e-8f5a-4a57-9d54-0c9a5b1f2a11/pay', { token: t.token('customer') });
    expect([actors.status, pay.status]).toEqual([404, 404]);
  });
});
