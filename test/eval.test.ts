import { afterAll, describe, expect, it } from 'vitest';
import { generateId, ID_PATTERN } from '../src/common_utils/id_type.js';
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

    const none = { riders: 0, restaurants: 0, customers: 0, near: NEAR, rider_capacity: 2 };
    expect((await t.call('POST', '/api/eval/actors', { body: none })).body).toEqual({
      riders: [],
      restaurants: [],
      customers: [],
    });
    // every field of the documented body is required: nothing is filled in on the caller's behalf
    for (const field of Object.keys(none)) {
      const partial = await t.call('POST', '/api/eval/actors', { body: { ...none, riders: 1, [field]: undefined } });
      expect([field, partial.status, partial.body.error.code]).toEqual([field, 400, 'VALIDATION_ERROR']);
    }
    expect((await t.actors({})).riders).toEqual([]);

    // every id the API hands out says what it names
    const [restaurant] = res.body.restaurants;
    const [customer] = res.body.customers;
    const order = await t.placeOrder({ ...customer, near: NEAR }, { ...restaurant, near: NEAR });
    const paid = await t.call('POST', `/api/payments/mock/${order.id}/pay`, { token: customer.token });
    const missing = await t.call('GET', '/api/orders/nothing-here', { token: customer.token });
    const issued = {
      rider: rider.id,
      restaurant: restaurant.id,
      customer: customer.id,
      order: order.id,
      evt: paid.body.event_id,
      req: missing.body.error.request_id,
    };
    for (const [kind, id] of Object.entries(issued)) expect(id).toMatch(new RegExp(`^${kind}_[0-9A-Za-z]{20}$`));
    await t.close();
  });

  it('generates ids that are unique and always pass the id rule', () => {
    const ids = Array.from({ length: 20_000 }, () => generateId('offer'));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => new RegExp(ID_PATTERN).test(id) && id.length === 'offer_'.length + 20)).toBe(true);
  });

  it('requires X-Eval-Token when one is configured', async () => {
    t = await startTestApp({ EVAL_HOOK_TOKEN: 'grader-token' }, { workers: false });
    const invalid = await t.call('POST', '/api/eval/actors', { body: { customers: -1 } });
    expect(invalid.status).toBe(401);
    const body = { riders: 0, restaurants: 0, customers: 1, near: NEAR, rider_capacity: 2 };
    const without = await t.call('POST', '/api/eval/actors', { body });
    const withToken = await t.call('POST', '/api/eval/actors', { body, headers: { 'x-eval-token': 'grader-token' } });
    expect([without.status, withToken.status]).toEqual([401, 200]);
    await t.close();
  });

  it('does not exist when the flag is off', async () => {
    t = await startTestApp({ EVAL_HOOKS_ENABLED: false, MOCK_PAYMENTS_ENABLED: false }, { workers: false });
    const actors = await t.call('POST', '/api/eval/actors', { body: { riders: 1 } });
    const pay = await t.call('POST', '/api/payments/mock/7b0a4f0e-8f5a-4a57-9d54-0c9a5b1f2a11/pay', {
      token: t.token('customer'),
    });
    expect([actors.status, pay.status]).toEqual([404, 404]);
  });
});
