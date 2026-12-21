import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orderEvents, paymentEvents } from '../src/drizzle_models/schema/index.js';
import { sign } from '../src/router/services/authentication/webhook.js';
import { startTestApp, WEBHOOK_SECRET, type Actors, type ErrorReply, type TestApp } from './helpers.js';

describe('payment webhook', () => {
  let t: TestApp;
  let a: Actors;
  const nowS = () => Math.floor(Date.now() / 1000);
  const succeeded = (orderId: string, id = `evt_${randomUUID()}`) => ({
    id,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 180 },
  });
  const statusOf = async (orderId: string) =>
    (await t.call('GET', `/api/orders/${orderId}`, { token: a.customers[0].token })).body;

  beforeAll(async () => {
    t = await startTestApp({}, { workers: false });
    a = await t.actors({ restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  it('accepts a valid signature and moves the order to ACCEPTED / paid', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const res = await t.webhook(succeeded(order.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(await statusOf(order.id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'paid' });
  });

  it('rejects a signature with one flipped hex digit', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const event = succeeded(order.id);
    const good = sign(JSON.stringify(event), WEBHOOK_SECRET, nowS());
    const last = good.at(-1) === '0' ? '1' : '0';
    const res = await t.webhook(event, { signature: good.slice(0, -1) + last });
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([401, 'INVALID_SIGNATURE']);
    expect((await statusOf(order.id)).status).toBe('PLACED');
  });

  it('rejects a body altered after signing', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const signature = sign(JSON.stringify(succeeded(order.id, 'evt_original')), WEBHOOK_SECRET, nowS());
    const res = await t.webhook(succeeded(order.id, 'evt_tampered'), { signature });
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([401, 'INVALID_SIGNATURE']);
  });

  it('rejects a timestamp older than the tolerance', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const res = await t.webhook(succeeded(order.id), { timestamp: nowS() - 301 });
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([401, 'SIGNATURE_EXPIRED']);
  });

  it('rejects a missing signature header before reading the body', async () => {
    const res = await t.call<ErrorReply>('POST', '/api/payments/webhook', { body: { anything: true } });
    expect([res.status, res.body.error.code]).toEqual([401, 'INVALID_SIGNATURE']);
  });

  it('processes a repeated event id once', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const event = succeeded(order.id);
    const first = await t.webhook(event);
    const second = await t.webhook(event);
    expect(first.body).toEqual({ received: true });
    expect([second.status, second.body]).toEqual([200, { received: true, duplicate: true }]);

    const orm = t.state.store.conn;
    const [{ n: stored }] = await orm.select({ n: count() }).from(paymentEvents).where(eq(paymentEvents.id, event.id));
    const [{ n: acceptedEvents }] = await orm
      .select({ n: count() })
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, order.id), eq(orderEvents.toStatus, 'ACCEPTED')));
    expect([stored, acceptedEvents]).toEqual([1, 1]);
  });

  it('returns 404 for an unknown order and does not consume the event id', async () => {
    const event = succeeded(randomUUID());
    const res = await t.webhook(event);
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([404, 'ORDER_NOT_FOUND']);
    const [{ n }] = await t.state.store.conn.select({ n: count() }).from(paymentEvents).where(eq(paymentEvents.id, event.id));
    expect(n).toBe(0);
  });

  it('never marks a cancelled order paid: a late payment becomes a refund that is due', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    await t.setStatus(a.customers[0], order.id, 'CANCELLED');
    const event = succeeded(order.id);

    const res = await t.webhook(event);
    expect([res.status, res.body]).toEqual([200, { received: true }]);
    expect(await statusOf(order.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'refund_due', accepted_at: null });

    const recorded = await t.state.store.conn
      .select({ meta: orderEvents.meta })
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, order.id), eq(orderEvents.type, 'payment')));
    expect(recorded).toEqual([{ meta: { event_id: event.id, amount: 180, outcome: 'payment_after_cancel' } }]);
  });

  it('does not accept an order on a payment below its total, and accepts it once paid in full', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    expect(order.total).toBe(180);
    const short = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 1 } };

    const res = await t.webhook(short);
    expect([res.status, res.body]).toEqual([200, { received: true, underpaid: true }]);
    expect(await statusOf(order.id)).toMatchObject({ status: 'PLACED', payment_status: 'pending', paid_at: null });
    const blocked = await t.setStatus(a.restaurants[0], order.id, 'ACCEPTED');
    expect([blocked.status, (blocked.body as ErrorReply).error.code]).toEqual([402, 'PAYMENT_REQUIRED']);

    expect((await t.webhook(succeeded(order.id))).body).toEqual({ received: true });
    expect(await statusOf(order.id)).toMatchObject({ status: 'ACCEPTED', payment_status: 'paid' });
  });

  it('accepts an amount above the total', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const res = await t.webhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 18000 } });
    expect(res.body).toEqual({ received: true });
    expect((await statusOf(order.id)).status).toBe('ACCEPTED');
  });

  it('rejects a signed but malformed event', async () => {
    const res = await t.webhook({ id: 'evt_bad', type: 'payment.succeeded', data: { order_id: 'not-a-uuid', amount: -1 } });
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });
});
