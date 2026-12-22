import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorOf } from '../src/storage_impl/database/store.js';
import { OFFER_STATUSES, ORDER_STATUSES } from '../src/common_enums/enums.js';
import { startTestApp, type Actors, type TestApp } from './helpers.js';

describe('schema rules: defaults and enums live in the application, invariants in the database', () => {
  let t: TestApp;
  let a: Actors;
  const rows = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) =>
    (await t.state.store.conn.execute<T>(query)).rows;

  beforeAll(async () => {
    t = await startTestApp({}, { workers: false });
    a = await t.actors({ restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  it('has no column defaults', async () => {
    const found = await rows(sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and column_default is not null`);
    expect(found).toEqual([]);
  });

  it('fails with a NOT NULL violation when an insert forgets a column', async () => {
    const [customer, restaurant] = [a.customers[0].id, a.restaurants[0].id];
    const insert = t.state.store.conn.execute(sql`
      insert into orders (id, customer_id, restaurant_id, payment_status, items, total, pickup_lat, pickup_lng,
        dropoff_lat, dropoff_lng, idempotency_key, request_hash, dispatch_round, promised_at, created_at, updated_at)
      values (${randomUUID()}, ${customer}, ${restaurant}, 'pending', '[]', 0, 0, 0, 0, 0, 'k', 'h', 0, now(), now(), now())`);
    const err = await insert.then(
      () => null,
      (e: unknown) => pgErrorOf(e),
    );
    expect(err).toMatchObject({ code: '23502', column: 'status' });
  });

  it('uses no native enum types', async () => {
    expect(await rows(sql`select typname from pg_type where typtype = 'e'`)).toEqual([]);
  });

  it('keeps exactly two CHECK constraints', async () => {
    const found = await rows<{ conname: string }>(sql`
      select conname from pg_constraint
      where contype = 'c' and connamespace = 'public'::regnamespace order by conname`);
    expect(found.map((row) => row.conname)).toEqual(['orders_total_check', 'riders_capacity_check']);
  });

  it('names only known enum values in partial-index predicates', async () => {
    const indexes = await rows<{ indexdef: string }>(sql`
      select indexdef from pg_indexes where schemaname = 'public' and indexdef like '% WHERE %'`);
    const known: readonly string[] = [...ORDER_STATUSES, ...OFFER_STATUSES];
    const literals = indexes.flatMap((row) =>
      [...row.indexdef.split(' WHERE ')[1].matchAll(/'([^']+)'/g)].map((m) => m[1]),
    );
    expect(indexes).toHaveLength(6);
    expect(literals.length).toBeGreaterThanOrEqual(6);
    expect(literals.filter((literal) => !known.includes(literal))).toEqual([]);
  });

  it('enforces the capacity invariant below the application', async () => {
    const { riders } = await t.actors({ riders: 1 }, { capacity: 2 });
    const overCommit = t.state.store.conn.execute(
      sql`update riders set active_count = 2, reserved_count = 1 where user_id = ${riders[0].id}`,
    );
    const err = await overCommit.then(
      () => null,
      (e: unknown) => pgErrorOf(e),
    );
    expect(err).toMatchObject({ code: '23514', constraint: 'riders_capacity_check' });
  });

  it('validates enum values and business ranges at the HTTP boundary', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const shipped = await t.setStatus(a.restaurants[0], order.id, 'SHIPPED');
    expect(shipped.status).toBe(400);

    const rider = await t.call('POST', '/api/auth/register', {
      body: { role: 'rider', name: 'Ravi', email: 'ravi@example.com', password: 'correct horse battery', capacity: 11 },
    });
    expect(rider.status).toBe(400);

    const noCapacity = await t.call('POST', '/api/auth/register', {
      body: { role: 'rider', name: 'Ravi', email: 'ravi@example.com', password: 'correct horse battery' },
    });
    expect(noCapacity.status).toBe(400);
  });
});
