import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { OrderId } from '../src/common_utils/id_type.js';
import { orders } from '../src/drizzle_models/schema/index.js';
import {
  NEAR,
  offset,
  openStream,
  startTestApp,
  waitFor,
  type Actors,
  type SseStream,
  type TestApp,
} from './helpers.js';

describe('live tracking over SSE', () => {
  let t: TestApp;
  let a: Actors;
  let base: string;

  beforeAll(async () => {
    t = await startTestApp({ RIDER_OFFLINE_AFTER_MS: 60_000, OFFER_TTL_MS: 5000, TRACK_STREAMS_PER_USER: 5 });
    a = await t.actors({ riders: 1, restaurants: 1, customers: 2 });
    base = await t.listen();
  });
  afterAll(() => t.close());

  const frameCount = (stream: SseStream, event: string) =>
    stream.frames.filter((frame) => frame.event === event).length;
  const until = (stream: SseStream, event: string, n = 1) => waitFor(async () => frameCount(stream, event) >= n);
  // by value, not by count: the ACCEPTED event from the payment may still be in the relay when the stream opens
  const untilStatus = (stream: SseStream, status: string) =>
    waitFor(async () => stream.frames.some((frame) => frame.event === 'status' && frame.data.status === status));

  it('streams snapshot, status, assignment, falling location ETAs and ends on DELIVERED', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const dropoff = offset({ lat: 12.9716, lng: 77.5946 }, 3000);
    const order = await t.paidOrder(customer, restaurant, { dropoff });
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, customer.token);
    expect(stream.status).toBe(200);

    await waitFor(async () => stream.frames.length >= 1);
    expect(stream.frames[0].event).toBe('snapshot');
    expect(stream.frames[0].data).toMatchObject({
      type: 'snapshot',
      order_id: order.id,
      status: 'ACCEPTED',
      rider_id: null,
      rider_location: null,
    });
    expect(Object.keys(stream.frames[0].data).sort()).toEqual(
      ['eta_at', 'eta_minutes', 'eta_seconds', 'order_id', 'rider_id', 'rider_location', 'status', 'ts', 'type'].sort(),
    );

    await t.setStatus(restaurant, order.id, 'READY');
    await untilStatus(stream, 'READY');

    await t.ping(rider, order.pickup);
    await t.takeOffer(rider, order.id);
    await until(stream, 'assignment');
    expect(stream.frames.find((frame) => frame.event === 'assignment')?.data).toMatchObject({
      status: 'READY',
      rider_id: rider.id,
    });

    await t.setStatus(rider, order.id, 'PICKED_UP');
    await untilStatus(stream, 'PICKED_UP');
    const before = frameCount(stream, 'location');
    for (const fraction of [0.25, 0.5, 0.75]) {
      await t.ping(rider, {
        lat: order.pickup.lat + (dropoff.lat - order.pickup.lat) * fraction,
        lng: order.pickup.lng + (dropoff.lng - order.pickup.lng) * fraction,
      });
      await until(stream, 'location', before + Math.round(fraction * 4));
    }
    const moving = stream.frames.filter((frame) => frame.event === 'location').slice(before);
    const etas = moving.map((frame) => frame.data.eta_seconds as number);
    expect(moving).toHaveLength(3);
    expect(etas[0]).toBeGreaterThan(etas[1]);
    expect(etas[1]).toBeGreaterThan(etas[2]);
    expect(moving[2].data).toMatchObject({
      status: 'PICKED_UP',
      rider_id: rider.id,
      rider_location: { lat: expect.any(Number), lng: expect.any(Number) },
    });

    await t.setStatus(rider, order.id, 'DELIVERED');
    await stream.ended;
    expect(stream.frames.at(-1)).toMatchObject({
      event: 'status',
      data: { status: 'DELIVERED', eta_seconds: 0, eta_minutes: 0 },
    });
    // no frame is a named event, so a plain EventSource `onmessage` handler receives all of them
    expect(stream.frames.filter((frame) => frame.named)).toEqual([]);
  });

  it('measures a ping against the current status even when the status notification has not arrived yet', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const order = await t.paidReadyOrder(customer, restaurant, { dropoff: offset(NEAR, 3000) });
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, customer.token);
    await t.ping(rider, order.pickup);
    await t.takeOffer(rider, order.id);
    await until(stream, 'assignment');
    await t.ping(rider, order.pickup);
    await until(stream, 'location', frameCount(stream, 'location') + 1);
    const atPickup = stream.frames.at(-1)!.data.eta_seconds as number;

    // the pickup is committed, but written past the outbox so this process is never notified of it
    await t.state.store.conn
      .update(orders)
      .set({ status: 'PICKED_UP', pickedUpAt: new Date() })
      .where(eq(orders.id, order.id));
    const seen = frameCount(stream, 'location');
    await t.ping(rider, {
      lat: (order.pickup.lat + order.dropoff.lat) / 2,
      lng: (order.pickup.lng + order.dropoff.lng) / 2,
    });
    await until(stream, 'location', seen + 1);

    // without the re-read this frame would say READY and an ETA of "back to the restaurant, then deliver"
    const halfway = stream.frames.at(-1)!.data;
    expect(halfway.status).toBe('PICKED_UP');
    expect(halfway.eta_seconds as number).toBeLessThan(atPickup);
    await t.setStatus(rider, order.id, 'DELIVERED');
    await stream.ended;
  });

  it('refuses a caller who is not a party to the order', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const stranger = await openStream(`${base}/api/orders/${order.id}/track`, a.customers[1].token);
    expect(stranger.status).toBe(404);
    const anonymous = await fetch(`${base}/api/orders/${order.id}/track`);
    expect(anonymous.status).toBe(401);
  });

  it('caps concurrent streams per user', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const url = `${base}/api/orders/${order.id}/track`;
    const open = await Promise.all(Array.from({ length: 5 }, () => openStream(url, a.customers[0].token)));
    const sixth = await openStream(url, a.customers[0].token);
    expect(open.map((stream) => stream.status)).toEqual(Array(5).fill(200));
    expect(sixth.status).toBe(429);
    open.forEach((stream) => stream.close());
    await waitFor(async () => t.state.hub.streams === 0);
  });
});

describe('a tracking stream after the assigned rider goes silent', () => {
  let t: TestApp;
  let a: Actors;
  let base: string;

  beforeAll(async () => {
    // riders count as offline after 600 ms without a ping
    t = await startTestApp({ OFFER_TTL_MS: 5000, TRACK_REFRESH_MS: 100 });
    a = await t.actors({ riders: 1, restaurants: 1, customers: 1 });
    base = await t.listen();
  });
  afterAll(() => t.close());

  it('stops showing the last position and agrees with a fresh read of the order', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    await t.ping(rider, restaurant.near);
    const order = await t.paidReadyOrder(customer, restaurant);
    await t.takeOffer(rider, order.id);
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, customer.token);
    await waitFor(async () => stream.frames.length >= 1);
    await t.ping(rider, offset(order.pickup, 1500));
    await waitFor(async () =>
      stream.frames.some((frame) => frame.event === 'location' && frame.data.rider_location !== null),
    );

    // no more pings: once the rider is offline the refresh frames must say what a new request would say
    const silent = await waitFor(async () =>
      stream.frames.findLast((frame) => frame.event === 'eta' && frame.data.rider_location === null),
    );
    const fresh = await t.call('GET', `/api/orders/${order.id}`, { token: customer.token });
    const profile = await t.call('GET', `/api/riders/${rider.id}`, { token: rider.token });
    expect(profile.body).toMatchObject({ online: false, location: null });
    expect(silent.data).toMatchObject({ status: 'READY', rider_id: rider.id, rider_location: null });
    expect(Math.abs((silent.data.eta_seconds as number) - fresh.body.eta_seconds)).toBeLessThanOrEqual(1);
    stream.close();
  });
});

describe('a tracking stream whose notifications were lost', () => {
  let t: TestApp;
  let a: Actors;
  let base: string;

  beforeAll(async () => {
    t = await startTestApp({ TRACK_REFRESH_MS: 100 }, { workers: false });
    a = await t.actors({ restaurants: 1, customers: 1 });
    base = await t.listen();
  });
  afterAll(() => t.close());

  // written straight to the table: the change happens, and nothing is published about it
  const moveSilently = (orderId: OrderId, status: 'READY' | 'CANCELLED') =>
    t.state.store.conn
      .update(orders)
      .set({ status, updatedAt: sql`now()` })
      .where(eq(orders.id, orderId));
  const sawStatus = (stream: SseStream, status: string) =>
    waitFor(async () => stream.frames.some((frame) => frame.event === 'status' && frame.data.status === status));

  it('catches up with the database on the next refresh and ends once the order is finished', async () => {
    const order = await t.paidOrder(a.customers[0], a.restaurants[0]);
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, a.customers[0].token);
    await waitFor(async () => stream.frames.length >= 1);
    expect(stream.frames[0].data.status).toBe('ACCEPTED');

    await moveSilently(order.id, 'READY');
    await sawStatus(stream, 'READY');

    await moveSilently(order.id, 'CANCELLED');
    await stream.ended;
    expect(stream.frames.at(-1)).toMatchObject({ event: 'status', data: { status: 'CANCELLED', eta_seconds: null } });
    // nothing older is sent after the newer state
    const statuses = stream.frames.map((frame) => frame.data.status);
    expect(statuses.lastIndexOf('ACCEPTED')).toBeLessThan(statuses.indexOf('READY'));
    expect(statuses.lastIndexOf('READY')).toBeLessThan(statuses.indexOf('CANCELLED'));
  });
});

describe('a tracking stream while nothing else is happening', () => {
  let t: TestApp;
  let a: Actors;
  let base: string;

  beforeAll(async () => {
    t = await startTestApp({ RIDER_OFFLINE_AFTER_MS: 60_000, OFFER_TTL_MS: 400, TRACK_REFRESH_MS: 100 });
    a = await t.actors({ riders: 2, restaurants: 1, customers: 1 });
    base = await t.listen();
  });
  afterAll(() => t.close());

  it('keeps sending a fresh ETA during food preparation', async () => {
    const order = await t.paidOrder(a.customers[0], a.restaurants[0]);
    const stream = await openStream(`${base}/api/orders/${order.id}/track`, a.customers[0].token);
    await waitFor(async () => stream.frames.filter((frame) => frame.event === 'eta').length >= 3);

    const [snapshot, ...rest] = stream.frames;
    const refreshed = rest.filter((frame) => frame.event === 'eta');
    expect(refreshed.every((frame) => frame.data.status === 'ACCEPTED' && frame.data.order_id === order.id)).toBe(true);
    expect(
      refreshed.every((frame) => (frame.data.eta_seconds as number) <= (snapshot.data.eta_seconds as number)),
    ).toBe(true);
    stream.close();
    await t.setStatus(a.customers[0], order.id, 'CANCELLED');
  });

  it("ends a rider's stream once their offer has gone, before anything about the next rider is sent", async () => {
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);
    const offered = async (rider: (typeof a.riders)[number]) =>
      (await t.offers(rider)).some((offer) => offer.order_id === order.id);
    const first = await waitFor(async () => {
      const holds = await Promise.all(a.riders.map(offered));
      return a.riders.find((_, index) => holds[index]);
    });
    const second = a.riders.find((rider) => rider.id !== first.id)!;
    const url = `${base}/api/orders/${order.id}/track`;

    const stream = await openStream(url, first.token);
    expect(stream.status).toBe(200);
    // the first rider ignores the offer; it expires and the order is offered to, and taken by, the second
    await t.takeOffer(second, order.id);
    await stream.ended;
    await t.ping(second, order.pickup);
    await t.setStatus(second, order.id, 'PICKED_UP');

    expect(stream.frames[0].event).toBe('snapshot');
    expect(stream.frames.filter((frame) => frame.data.rider_id !== null || frame.data.rider_location !== null)).toEqual(
      [],
    );
    expect((await openStream(url, first.token)).status).toBe(404);

    const assigned = await openStream(url, second.token);
    await waitFor(async () => assigned.frames.length >= 1);
    expect(assigned.frames[0].data).toMatchObject({ status: 'PICKED_UP', rider_id: second.id });
    assigned.close();
  });
});
