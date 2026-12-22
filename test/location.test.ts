import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { count } from 'drizzle-orm';
import { MAX_LATITUDE } from '../src/common_utils/geo.js';
import { users } from '../src/drizzle_models/schema/index.js';
import { offset, sleep, startTestApp, type Actors, type ErrorReply, type TestApp } from './helpers.js';

describe('rider locations and offline detection', () => {
  let t: TestApp;
  let a: Actors;

  beforeAll(async () => {
    // RIDER_OFFLINE_AFTER_MS is 600 ms in tests
    t = await startTestApp();
    a = await t.actors({ riders: 2, restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  it('returns nearby riders nearest first', async () => {
    const [near, far] = a.riders;
    const centre = { lat: 13.05, lng: 77.7 };
    await t.ping(far, offset(centre, 900));
    await t.ping(near, offset(centre, 200));

    const { riders: found, truncated } = await t.state.locations.nearby(centre, 2000, 10);
    expect(truncated).toBe(false);
    expect(found.map((rider) => rider.id)).toEqual([near.id, far.id]);
    expect(Math.abs(found[0].distM - 200)).toBeLessThan(5);
    expect(Math.abs(found[1].distM - 900)).toBeLessThan(5);
  });

  it('answers a ping without touching Postgres state and marks the rider online', async () => {
    const [rider] = a.riders;
    const ping = await t.ping(rider, { lat: 13.05, lng: 77.7 });
    expect(ping.body).toEqual({ ok: true, online: true, ts: expect.any(String) });
    const profile = await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body).toMatchObject({
      id: rider.id,
      capacity: 2,
      active_orders: 0,
      online: true,
      location: { lat: expect.any(Number), lng: expect.any(Number) },
    });
  });

  it('rejects a position the location index cannot hold as a client error, not an outage', async () => {
    const [rider] = a.riders;
    expect((await t.ping(rider, { lat: MAX_LATITUDE, lng: 0 })).status).toBe(200);
    for (const at of [
      { lat: 85.06, lng: 0 },
      { lat: -90, lng: 0 },
      { lat: 91, lng: 0 },
      { lat: 0, lng: 180.1 },
    ]) {
      const res = await t.ping(rider, at);
      expect([res.status, (res.body as ErrorReply).error.code, (res.body as ErrorReply).error.retryable]).toEqual([
        400,
        'VALIDATION_ERROR',
        false,
      ]);
    }

    const [{ n: before }] = await t.state.store.conn.select({ n: count() }).from(users);
    const actors = await t.call<ErrorReply>('POST', '/api/eval/actors', {
      body: { riders: 3, restaurants: 0, customers: 0, near: { lat: 85.04, lng: 0 }, rider_capacity: 2 },
    });
    const [{ n: after }] = await t.state.store.conn.select({ n: count() }).from(users);
    expect([actors.status, actors.body.error.code, after]).toEqual([400, 'VALIDATION_ERROR', before]);
  });

  it('accepts the other spellings of a position', async () => {
    const [rider] = a.riders;
    const send = (body: object) => t.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body });
    const where = async () => (await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token })).body.location;

    expect((await send({ latitude: 13.1, longitude: 77.1 })).status).toBe(200);
    expect(await where()).toMatchObject({ lat: expect.closeTo(13.1, 4), lng: expect.closeTo(77.1, 4) });
    expect((await send({ location: { lat: 13.2, lon: 77.2 } })).status).toBe(200);
    expect(await where()).toMatchObject({ lat: expect.closeTo(13.2, 4), lng: expect.closeTo(77.2, 4) });
    expect((await send({ location: { lat: 'north' } })).status).toBe(400);
  });

  it('sweeps out only the riders who are still silent', async () => {
    const [silent, active] = a.riders;
    await t.ping(silent, { lat: 13.3, lng: 77.3 });
    await sleep(700);
    await t.ping(active, { lat: 13.3, lng: 77.3 });

    // the background sweeper may have taken the silent rider already; either way only that rider may be gone
    expect(await t.state.locations.sweepOffline()).not.toContain(active.id);
    const indexed = await Promise.all(
      [silent, active].map((rider) => t.state.redis.geoPosition('{riders}:geo', rider.id)),
    );
    expect(indexed).toEqual([undefined, { lat: expect.closeTo(13.3, 4), lng: expect.closeTo(77.3, 4) }]);
  });

  it('treats a silent rider as offline and offers them nothing', async () => {
    const [rider] = a.riders;
    const order = await t.paidOrder(a.customers[0], a.restaurants[0]);
    await t.ping(rider, order.pickup);
    await sleep(700);

    const profile = await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body).toMatchObject({ online: false, location: null, last_seen_at: null });

    await t.setStatus(a.restaurants[0], order.id, 'READY');
    await sleep(500);
    expect(await t.offers(rider)).toEqual([]);
    const waiting = await t.call('GET', `/api/orders/${order.id}`, { token: a.customers[0].token });
    expect(waiting.body).toMatchObject({ status: 'READY', rider_id: null });
  });
});
