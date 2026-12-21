import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offset, sleep, startTestApp, type Actors, type TestApp } from './helpers.js';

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

    const found = await t.state.locations.nearby(centre, 2000, 10);
    expect(found.map((rider) => rider.id)).toEqual([near.id, far.id]);
    expect(Math.abs(found[0].distM - 200)).toBeLessThan(5);
    expect(Math.abs(found[1].distM - 900)).toBeLessThan(5);
  });

  it('answers a ping without touching Postgres state and marks the rider online', async () => {
    const [rider] = a.riders;
    const ping = await t.ping(rider, { lat: 13.05, lng: 77.7 });
    expect(ping.body).toEqual({ ok: true, online: true, ts: expect.any(String) });
    const profile = await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body).toMatchObject({ id: rider.id, capacity: 2, active_orders: 0, online: true, location: { lat: expect.any(Number), lng: expect.any(Number) } });
  });

  it('rejects out-of-range coordinates', async () => {
    const res = await t.ping(a.riders[0], { lat: 91, lng: 0 });
    expect(res.status).toBe(400);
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
