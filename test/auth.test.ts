import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NEAR, offset, startTestApp, waitFor, type Actors, type ErrorReply, type TestApp } from './helpers.js';

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

function forge(alg: 'HS256' | 'none', secret: string, sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg, typ: 'JWT' })}.${b64({ sub, role: 'admin', iss: 'tomato-live', aud: 'tomato-api', iat: now, exp: now + 600 })}`;
  const signature = alg === 'none' ? '' : createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

describe('authentication and authorization', () => {
  let t: TestApp;
  let a: Actors;

  beforeAll(async () => {
    t = await startTestApp({ RIDER_OFFLINE_AFTER_MS: 60_000 });
    a = await t.actors({ riders: 2, restaurants: 1, customers: 2 });
  });
  afterAll(() => t.close());

  it('rejects a request without a token', async () => {
    const res = await t.call<ErrorReply>('GET', '/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('answers 401, not a validation error, when the body is also invalid', async () => {
    const id = a.riders[0].id;
    const attempts = await Promise.all([
      t.call<ErrorReply>('POST', '/api/orders', { body: {} }),
      t.call<ErrorReply>('POST', '/api/orders', { headers: { 'content-type': 'application/json' } }),
      t.call<ErrorReply>('POST', `/api/orders/${id}/status`, { body: { status: 'x' } }),
      t.call<ErrorReply>('POST', `/api/riders/${id}/location`, { body: { lat: 'north' } }),
      t.call<ErrorReply>('POST', '/api/support/ask', { body: {} }),
      t.call<ErrorReply>('GET', '/api/orders/not-a-uuid'),
    ]);
    expect(attempts.map((res) => [res.status, res.body.error.code])).toEqual(Array(6).fill([401, 'UNAUTHENTICATED']));
  });

  it('answers 404 for any well-formed id that matches nothing, and 400 only for a malformed one', async () => {
    const { token } = a.customers[0];
    const get = (id: string) => t.call<ErrorReply>('GET', `/api/orders/${id}`, { token });
    // our own format, a UUID, a plain word, and a real id of another kind: all are just "no such order"
    const unknown = [
      'order_0000000000000000000A',
      '018f4c3a-7b2e-7c11-9a55-3f2b1c0d9e77',
      'does-not-exist',
      a.riders[0].id,
    ];
    const replies = await Promise.all(unknown.map(get));
    expect(replies.map((res) => [res.status, res.body.error.code])).toEqual(Array(4).fill([404, 'ORDER_NOT_FOUND']));

    const malformed = await Promise.all(['bad%20id', 'semi;colon', 'x'.repeat(65)].map(get));
    expect(malformed.map((res) => [res.status, res.body.error.code])).toEqual(Array(3).fill([400, 'VALIDATION_ERROR']));
  });

  it('rejects a token signed with another secret', async () => {
    const token = forge('HS256', 'a-completely-different-secret-0123456789', a.customers[0].id);
    expect((await t.call('GET', '/api/auth/me', { token })).status).toBe(401);
  });

  it('rejects an unsigned alg:none token', async () => {
    const token = forge('none', '', a.customers[0].id);
    expect((await t.call('GET', '/api/auth/me', { token })).status).toBe(401);
  });

  it('does not accept a token from the query string', async () => {
    const res = await t.call('GET', `/api/auth/me?token=${a.customers[0].token}&access_token=${a.customers[0].token}`);
    expect(res.status).toBe(401);
  });

  it("forbids reading another customer's order", async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const own = await t.call('GET', `/api/orders/${order.id}`, { token: a.customers[0].token });
    const other = await t.call<ErrorReply>('GET', `/api/orders/${order.id}`, { token: a.customers[1].token });
    expect(own.status).toBe(200);
    // the same answer as an id that does not exist, so order ids cannot be probed
    const missing = await t.call<ErrorReply>('GET', `/api/orders/${randomUUID()}`, { token: a.customers[1].token });
    expect([other.status, other.body.error.code]).toEqual([404, 'ORDER_NOT_FOUND']);
    expect([missing.status, missing.body.error.code]).toEqual([404, 'ORDER_NOT_FOUND']);
    const meddle = await t.setStatus(a.customers[1], order.id, 'CANCELLED');
    const pay = await t.call('POST', `/api/payments/mock/${order.id}/pay`, { token: a.customers[1].token });
    expect([meddle.status, pay.status]).toEqual([404, 404]);
  });

  it("forbids a rider from posting another rider's location", async () => {
    const [riderA, riderB] = a.riders;
    const res = await t.call('POST', `/api/riders/${riderB.id}/location`, { token: riderA.token, body: NEAR });
    expect(res.status).toBe(403);
  });

  it("does not let a rider accept another rider's offer", async () => {
    const [riderA, riderB] = a.riders;
    const order = await t.paidOrder(a.customers[0], a.restaurants[0]);
    await t.ping(riderB, order.pickup);
    await t.ping(riderA, offset(order.pickup, 4000));
    await t.setStatus(a.restaurants[0], order.id, 'READY');
    const offer = await waitFor(async () => (await t.offers(riderB))[0]);

    const viaVictimPath = await t.call('POST', `/api/riders/${riderB.id}/offers/${offer.offer_id}/accept`, {
      token: riderA.token,
    });
    const viaOwnPath = await t.call<ErrorReply>('POST', `/api/riders/${riderA.id}/offers/${offer.offer_id}/accept`, {
      token: riderA.token,
    });
    expect(viaVictimPath.status).toBe(403);
    expect(viaOwnPath.status).toBe(404);
    expect(viaOwnPath.body.error.code).toBe('OFFER_NOT_FOUND');
  });

  it('opens each route only to roles holding its permission', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const admin = t.token('admin');
    const order = { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 1, price: 90 }], dropoff: NEAR };
    const place = (token: string) =>
      t.call('POST', '/api/orders', { token, body: order, headers: { 'idempotency-key': token.slice(-16) } });
    const status = async (method: 'GET' | 'POST', url: string, token: string, body?: object) =>
      (await t.call(method, url, { token, body })).status;

    // OrderWrite: customers only
    expect([
      (await place(customer.token)).status,
      (await place(restaurant.token)).status,
      (await place(admin)).status,
    ]).toEqual([201, 403, 403]);
    // OperationsRead: admins only
    expect(await status('GET', '/api/admin/stats', customer.token)).toBe(403);
    expect(await status('GET', '/api/admin/stats', admin)).toBe(200);
    // SupportWrite: customers and admins
    expect(await status('POST', '/api/support/ask', rider.token, { question: 'Where is my order?' })).toBe(403);
    // RiderRead: the rider themself or an admin, never another role
    expect(await status('GET', `/api/riders/${rider.id}`, customer.token)).toBe(403);
    expect(await status('GET', `/api/riders/${rider.id}`, admin)).toBe(200);
    // DispatchRead: every role
    expect(await status('GET', '/api/surge?lat=12.97&lng=77.59', restaurant.token)).toBe(200);
  });

  it('cannot self-register as admin', async () => {
    const res = await t.call<ErrorReply>('POST', '/api/auth/register', {
      body: { role: 'admin', name: 'Mallory', email: 'mallory@example.com', password: 'correct horse battery' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('registers, logs in and rejects a wrong password or a duplicate email', async () => {
    const account = {
      role: 'customer',
      name: 'Asha',
      email: `asha-${randomUUID()}@example.com`,
      password: 'correct horse battery',
    };
    const registered = await t.call('POST', '/api/auth/register', { body: account });
    expect(registered.status).toBe(201);
    expect(registered.body.user).toEqual({
      id: expect.any(String),
      role: 'customer',
      name: 'Asha',
      email: account.email,
    });

    const duplicate = await t.call<ErrorReply>('POST', '/api/auth/register', { body: account });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');

    const login = await t.call('POST', '/api/auth/login', {
      body: { email: account.email, password: account.password },
    });
    expect(login.status).toBe(200);
    const me = await t.call('GET', '/api/auth/me', { token: login.body.token });
    expect(me.body.user.id).toBe(registered.body.user.id);

    const wrong = await t.call<ErrorReply>('POST', '/api/auth/login', {
      body: { email: account.email, password: 'not the password' },
    });
    const unknown = await t.call<ErrorReply>('POST', '/api/auth/login', {
      body: { email: 'nobody@example.com', password: 'not the password' },
    });
    expect([wrong.status, wrong.body.error.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    expect([unknown.status, unknown.body.error.code]).toEqual([401, 'INVALID_CREDENTIALS']);
  });
});
