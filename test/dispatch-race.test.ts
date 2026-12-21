import { and, count, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { offers, orders, riders } from '../src/drizzle_models/schema/index.js';
import type { OrderId } from '../src/common_utils/id_type.js';
import { dispatchOrder } from '../src/router/core/dispatch.js';
import { area, offset, sleep, startTestApp, waitFor, type Credential, type ErrorReply, type TestApp } from './helpers.js';

const ONLINE = { RIDER_OFFLINE_AFTER_MS: 60_000 };

describe('dispatch without workers: direct calls race each other', () => {
  let t: TestApp;
  const offerRows = (orderId: OrderId) => t.state.store.conn.select().from(offers).where(eq(offers.orderId, orderId));
  const riderRow = async (rider: Credential<'rider'>) =>
    (await t.state.store.conn.select().from(riders).where(eq(riders.userId, rider.id)))[0];

  beforeAll(async () => {
    t = await startTestApp({ ...ONLINE, OFFER_TTL_MS: 400 }, { workers: false });
  });
  afterAll(() => t.close());

  it('creates exactly one pending offer when 25 dispatches race for one order', async () => {
    const a = await t.actors({ riders: 10, restaurants: 1, customers: 1 }, { near: area(1) });
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);

    const outcomes = await Promise.all(Array.from({ length: 25 }, () => dispatchOrder(t.state, order.id)));
    expect(outcomes.filter((outcome) => outcome === 'offered')).toHaveLength(1);

    const rows = await offerRows(order.id);
    expect(rows.map((row) => row.status)).toEqual(['PENDING']);
    const [{ reserved }] = await t.state.store.conn
      .select({ reserved: sql<number>`sum(${riders.reservedCount})`.mapWith(Number) })
      .from(riders)
      .where(inArray(riders.userId, a.riders.map((rider) => rider.id)));
    expect(reserved).toBe(1);
  });

  it('assigns once when the same offer is accepted 10 times in parallel', async () => {
    const a = await t.actors({ riders: 1, restaurants: 1, customers: 1 }, { near: area(2) });
    const [rider] = a.riders;
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);
    await dispatchOrder(t.state, order.id);
    const [offer] = await t.offers(rider);

    const replies = await Promise.all(Array.from({ length: 10 }, () => t.accept(rider, offer.offer_id)));
    expect(replies.map((reply) => reply.status)).toEqual(Array(10).fill(200));
    expect(replies[0].body).toMatchObject({ offer_id: offer.offer_id, order_id: order.id, status: 'ACCEPTED', order: { status: 'READY', rider_id: rider.id } });
    expect(await riderRow(rider)).toMatchObject({ activeCount: 1, reservedCount: 0 });
  });

  it('rejects an accept that arrives after the offer expired and releases the slot', async () => {
    const a = await t.actors({ riders: 1, restaurants: 1, customers: 1 }, { near: area(3) });
    const [rider] = a.riders;
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);
    await dispatchOrder(t.state, order.id);
    const [offer] = await t.offers(rider);
    await sleep(450);

    const late = await t.accept(rider, offer.offer_id);
    expect([late.status, (late.body as ErrorReply).error.code]).toEqual([409, 'OFFER_NOT_AVAILABLE']);
    expect((await offerRows(order.id)).map((row) => row.status)).toEqual(['EXPIRED']);
    expect(await riderRow(rider)).toMatchObject({ activeCount: 0, reservedCount: 0 });
    expect(await t.offers(rider)).toEqual([]);
  });

  it('offers to the nearest idle rider first', async () => {
    const a = await t.actors({ riders: 3, restaurants: 1, customers: 1 }, { near: area(4) });
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);
    const [far, nearest, middle] = a.riders;
    await t.ping(far, offset(order.pickup, 1500));
    await t.ping(nearest, offset(order.pickup, 300));
    await t.ping(middle, offset(order.pickup, 0, 800));

    expect(await dispatchOrder(t.state, order.id)).toBe('offered');
    const [offer] = await offerRows(order.id);
    expect(offer.riderId).toBe(nearest.id);
    expect(Math.abs(offer.distanceM - 300)).toBeLessThan(5);
  });

  it('batches a second order from the same restaurant onto the rider already going there', async () => {
    const a = await t.actors({ riders: 2, restaurants: 1, customers: 2 }, { near: area(5) });
    const [busy, idle] = a.riders;
    const dropoffA = offset(area(5), 2000);
    const first = await t.paidReadyOrder(a.customers[0], a.restaurants[0], { dropoff: dropoffA });
    await t.ping(busy, offset(first.pickup, 100));
    await t.ping(idle, offset(first.pickup, 3000));
    await dispatchOrder(t.state, first.id);
    await t.takeOffer(busy, first.id);

    // same pickup, dropoff 1 km from the first one: cheaper to add to the trip than to send the far idle rider
    const second = await t.paidReadyOrder(a.customers[1], a.restaurants[0], { dropoff: offset(dropoffA, 0, 1000) });
    await dispatchOrder(t.state, second.id);
    const [offer] = await t.offers(busy);
    expect(offer).toMatchObject({ order_id: second.id, batched_with: first.id });

    const accepted = await t.accept(busy, offer.offer_id);
    expect(accepted.status).toBe(200);
    const batchIds = await t.state.store.conn
      .select({ batchId: orders.batchId })
      .from(orders)
      .where(inArray(orders.id, [first.id, second.id]));
    expect(batchIds[0].batchId).not.toBeNull();
    expect(batchIds[0].batchId).toBe(batchIds[1].batchId);
    expect(accepted.body.order.batch_id).toBe(batchIds[0].batchId);

    const route = await t.call('GET', `/api/riders/${busy.id}/route`, { token: busy.token });
    expect(route.body.stops.map((stop: { type: string }) => stop.type)).toEqual(['pickup', 'pickup', 'dropoff', 'dropoff']);
  });
});

describe('dispatch with workers', () => {
  let t: TestApp;
  let stopPinging = () => {};

  const keepOnline = (group: readonly Credential[], at: (index: number) => { lat: number; lng: number }) => {
    const beat = () => Promise.all(group.map((rider, index) => t.ping(rider, at(index))));
    const timer = setInterval(beat, 200);
    stopPinging = () => clearInterval(timer);
    return beat();
  };

  beforeAll(async () => {
    t = await startTestApp({ OFFER_TTL_MS: 400 });
  });
  afterEach(() => stopPinging());
  afterAll(() => t.close());

  it('expires an unanswered offer and re-offers to a different rider', async () => {
    const a = await t.actors({ riders: 2, restaurants: 1, customers: 1 }, { near: area(6) });
    const order = await t.paidOrder(a.customers[0], a.restaurants[0]);
    await keepOnline(a.riders, (index) => offset(order.pickup, 200 + index * 600));
    await t.setStatus(a.restaurants[0], order.id, 'READY');

    const first = await waitFor(async () => (await t.offers(a.riders[0]))[0]);
    const started = Date.now();
    const second = await waitFor(async () => (await t.offers(a.riders[1]))[0], 1500);
    expect(second.order_id).toBe(order.id);
    expect(Date.now() - started).toBeLessThan(1500);

    const rows = await t.state.store.conn.select().from(offers).where(eq(offers.id, first.offer_id));
    expect(rows[0].status).toBe('EXPIRED');
  });

  it('never double-assigns or exceeds capacity when 10 riders take 30 orders', async () => {
    const centre = area(7);
    const a = await t.actors({ riders: 10, restaurants: 3, customers: 30 }, { near: centre });
    const placed = await Promise.all(
      a.customers.map((customer, index) => t.paidOrder(customer, a.restaurants[index % 3], { dropoff: offset(centre, 500 + index * 40, index * 30) })),
    );
    await keepOnline(a.riders, (index) => offset(centre, index * 100, -index * 100));
    await Promise.all(placed.map((order, index) => t.setStatus(a.restaurants[index % 3], order.id, 'READY')));
    const orderIds = placed.map((order) => order.id);
    const riderIds = a.riders.map((rider) => rider.id);
    const orm = t.state.store.conn;

    const assignedCount = async () =>
      (await orm.select({ n: count() }).from(orders).where(and(inArray(orders.id, orderIds), isNotNull(orders.riderId))))[0].n;

    let overCommitted = 0;
    await waitFor(async () => {
      await Promise.all(
        a.riders.map(async (rider) => {
          for (const offer of await t.offers(rider)) await t.accept(rider, offer.offer_id);
        }),
      );
      const rows = await orm.select().from(riders).where(inArray(riders.userId, riderIds));
      overCommitted += rows.filter((row) => row.activeCount + row.reservedCount > row.capacity).length;
      return (await assignedCount()) === 20;
    }, 15_000, 50);
    await sleep(600);

    expect(overCommitted).toBe(0);
    expect(await assignedCount()).toBe(20);
    const riderRows = await orm.select().from(riders).where(inArray(riders.userId, riderIds));
    expect(riderRows.map((row) => row.activeCount)).toEqual(Array(10).fill(2));
    expect(riderRows.every((row) => row.reservedCount === 0)).toBe(true);

    const acceptedPerOrder = await orm
      .select({ orderId: offers.orderId, n: count() })
      .from(offers)
      .where(and(inArray(offers.orderId, orderIds), eq(offers.status, 'ACCEPTED')))
      .groupBy(offers.orderId);
    expect(acceptedPerOrder).toHaveLength(20);
    expect(acceptedPerOrder.every((row) => row.n === 1)).toBe(true);

    const perRider = await orm
      .select({ riderId: orders.riderId, n: count() })
      .from(orders)
      .where(and(inArray(orders.id, orderIds), isNotNull(orders.riderId)))
      .groupBy(orders.riderId);
    expect(perRider.every((row) => row.n <= 2)).toBe(true);
  });
});

describe('dispatch when many riders have just gone offline', () => {
  let t: TestApp;
  beforeAll(async () => {
    // riders go offline after 600 ms here and, with no workers, nothing sweeps them out of the index
    t = await startTestApp({ OFFER_TTL_MS: 400 }, { workers: false });
  });
  afterAll(() => t.close());

  it('finds the online rider standing behind them', async () => {
    const a = await t.actors({ riders: 32, restaurants: 1, customers: 1 }, { near: area(9) });
    const order = await t.paidReadyOrder(a.customers[0], a.restaurants[0]);
    await sleep(700);
    // the only online rider is farther from the pickup than all 31 stale ones, but inside the first search radius
    await t.ping(a.riders[0], offset(order.pickup, 4500));

    expect(await dispatchOrder(t.state, order.id)).toBe('offered');
    expect((await t.offers(a.riders[0])).map((offer) => offer.order_id)).toEqual([order.id]);
  });
});
