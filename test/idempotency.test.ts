import { count } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orderEvents, orders } from '../src/drizzle_models/schema/index.js';
import { NEAR, startTestApp, type Actors, type ErrorReply, type TestApp } from './helpers.js';

describe('idempotent order creation', () => {
  let t: TestApp;
  let a: Actors;

  beforeAll(async () => {
    t = await startTestApp({}, { workers: false });
    a = await t.actors({ restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  const create = (key: string | undefined, quantity = 1) =>
    t.call('POST', '/api/orders', {
      token: a.customers[0].token,
      headers: key === undefined ? {} : { 'idempotency-key': key },
      body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Idli', quantity, price: 40 }], dropoff: NEAR },
    });

  it('creates exactly one order for 20 parallel requests with one key', async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, () => create('key-parallel')));
    expect(replies.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
    expect(replies.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);

    const [{ n: rows }] = await t.state.store.conn.select({ n: count() }).from(orders);
    const [{ n: events }] = await t.state.store.conn.select({ n: count() }).from(orderEvents);
    expect([rows, events]).toEqual([1, 1]);
  });

  it('rejects the same key with a different body', async () => {
    const res = await create('key-parallel', 3);
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('refuses a create without an Idempotency-Key and stores nothing', async () => {
    const [{ n: before }] = await t.state.store.conn.select({ n: count() }).from(orders);
    for (const key of [undefined, '']) {
      const res = await create(key);
      expect([res.status, (res.body as ErrorReply).error.code]).toEqual([400, 'VALIDATION_ERROR']);
      expect(JSON.stringify((res.body as ErrorReply).error.details)).toContain('idempotency-key');
    }
    const [{ n: after }] = await t.state.store.conn.select({ n: count() }).from(orders);
    expect(after).toBe(before);
  });

  it('accepts the alias field names and computes a numeric total', async () => {
    const res = await t.call('POST', '/api/orders', {
      token: a.customers[0].token,
      headers: { 'idempotency-key': 'key-alias' },
      body: { restaurantId: a.restaurants[0].id, items: [{ name: 'Vada', qty: 3, price: 12.5 }], delivery_location: NEAR },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'PLACED', total: 37.5, payment_status: 'pending', dropoff: NEAR });
    expect(res.body.items).toEqual([{ name: 'Vada', quantity: 3, price: 12.5 }]);
  });
});
