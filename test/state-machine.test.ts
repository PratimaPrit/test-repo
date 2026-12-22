import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RiderId } from '../src/common_utils/id_type.js';
import { riders } from '../src/drizzle_models/schema/index.js';
import { startTestApp, type Actors, type ErrorReply, type TestApp } from './helpers.js';

describe('order state machine', () => {
  let t: TestApp;
  let a: Actors;
  const activeCount = async (riderId: RiderId) =>
    (await t.state.store.conn.select().from(riders).where(eq(riders.userId, riderId)))[0].activeCount;

  beforeAll(async () => {
    t = await startTestApp({ RIDER_OFFLINE_AFTER_MS: 60_000, OFFER_TTL_MS: 5000 });
    a = await t.actors({ riders: 1, restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  it('walks the full legal path to DELIVERED', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const placed = await t.placeOrder(customer, restaurant);
    expect(placed.status).toBe('PLACED');

    await t.pay(placed);
    const accepted = await t.call('GET', `/api/orders/${placed.id}`, { token: customer.token });
    expect([accepted.body.status, accepted.body.payment_status]).toEqual(['ACCEPTED', 'paid']);

    expect((await t.setStatus(restaurant, placed.id, 'READY')).body.status).toBe('READY');
    await t.ping(rider, placed.pickup);
    await t.takeOffer(rider, placed.id);

    expect((await t.setStatus(rider, placed.id, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    const delivered = await t.setStatus(rider, placed.id, 'DELIVERED');
    expect(delivered.status).toBe(200);
    expect(delivered.body).toMatchObject({ status: 'DELIVERED', rider_id: rider.id, eta_seconds: 0 });
    expect(await activeCount(rider.id)).toBe(0);

    const again = await t.setStatus(rider, placed.id, 'DELIVERED');
    expect([again.status, (again.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
    expect((again.body as ErrorReply).error.details).toEqual([{ from: 'DELIVERED', to: 'DELIVERED', allowed: [] }]);
    expect(await activeCount(rider.id)).toBe(0);
  });

  it('rejects illegal jumps with 409 ILLEGAL_TRANSITION', async () => {
    const [customer, restaurant] = [a.customers[0], a.restaurants[0]];

    const placed = await t.placeOrder(customer, restaurant);
    const skip = await t.setStatus(customer, placed.id, 'DELIVERED');
    expect([skip.status, (skip.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
    expect((skip.body as ErrorReply).error.details).toEqual([
      { from: 'PLACED', to: 'DELIVERED', allowed: ['ACCEPTED', 'CANCELLED'] },
    ]);

    const ready = await t.paidReadyOrder(customer, restaurant);
    const backwards = await t.setStatus(restaurant, ready.id, 'ACCEPTED');
    expect([backwards.status, (backwards.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);

    await t.setStatus(restaurant, ready.id, 'CANCELLED');
    const afterEnd = await t.setStatus(customer, ready.id, 'DELIVERED');
    expect([afterEnd.status, (afterEnd.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
  });

  it('does not let a restaurant accept an unpaid order', async () => {
    const placed = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const res = await t.setStatus(a.restaurants[0], placed.id, 'ACCEPTED');
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([402, 'PAYMENT_REQUIRED']);
  });

  it('lets a customer cancel before READY but not after', async () => {
    const [customer, restaurant] = [a.customers[0], a.restaurants[0]];
    const early = await t.paidOrder(customer, restaurant);
    const cancelled = await t.setStatus(customer, early.id, 'CANCELLED', 'changed my mind');
    // it was already paid for, so the money is now owed back
    expect(cancelled.body).toMatchObject({
      status: 'CANCELLED',
      payment_status: 'refund_due',
      cancel_reason: 'changed my mind',
      eta_seconds: null,
    });

    const ready = await t.paidReadyOrder(customer, restaurant);
    const late = await t.setStatus(customer, ready.id, 'CANCELLED');
    expect([late.status, (late.body as ErrorReply).error.code]).toEqual([403, 'FORBIDDEN']);
    await t.setStatus(restaurant, ready.id, 'CANCELLED');
  });

  it('accepts a repeat of the current status only from a role that may make that move', async () => {
    const [customer, restaurant] = [a.customers[0], a.restaurants[0]];
    const paid = await t.paidOrder(customer, restaurant);
    // the webhook already accepted it; the restaurant confirming is a retry, not an error
    const confirm = await t.setStatus(restaurant, paid.id, 'ACCEPTED');
    expect([confirm.status, confirm.body.status]).toEqual([200, 'ACCEPTED']);

    const ready = (await t.setStatus(restaurant, paid.id, 'READY')).body;
    const again = await t.setStatus(restaurant, paid.id, 'ready');
    expect([again.status, again.body.ready_at]).toEqual([200, ready.ready_at]);

    const notTheirs = await t.setStatus(customer, paid.id, 'READY');
    expect([notTheirs.status, (notTheirs.body as ErrorReply).error.code]).toEqual([403, 'FORBIDDEN']);
    await t.setStatus(restaurant, paid.id, 'CANCELLED');
  });

  it('rejects a repeat on a finished order', async () => {
    const [customer, restaurant] = [a.customers[0], a.restaurants[0]];
    const order = await t.placeOrder(customer, restaurant);
    expect((await t.setStatus(customer, order.id, 'CANCELLED')).status).toBe(200);

    const again = await t.setStatus(customer, order.id, 'CANCELLED');
    expect([again.status, (again.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
    const placedAgain = await t.setStatus(customer, (await t.placeOrder(customer, restaurant)).id, 'PLACED');
    expect([placedAgain.status, (placedAgain.body as ErrorReply).error.code]).toEqual([409, 'ILLEGAL_TRANSITION']);
  });

  it('frees the rider when an assigned order is cancelled', async () => {
    const [customer, restaurant, rider] = [a.customers[0], a.restaurants[0], a.riders[0]];
    const ready = await t.paidReadyOrder(customer, restaurant);
    await t.ping(rider, ready.pickup);
    await t.takeOffer(rider, ready.id);
    expect(await activeCount(rider.id)).toBe(1);

    const cancelled = await t.setStatus(restaurant, ready.id, 'CANCELLED');
    expect(cancelled.status).toBe(200);
    expect(await activeCount(rider.id)).toBe(0);
  });
});
