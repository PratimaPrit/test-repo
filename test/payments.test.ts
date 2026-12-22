import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { orderEvents, paymentEvents } from '../src/drizzle_models/schema/index.js';
import { loadSettings } from '../src/router/configs/settings.js';
import { sign } from '../src/router/services/authentication/webhook.js';
import { startTestApp, TEST_SETTINGS, WEBHOOK_SECRET, type Actors, type ErrorReply, type TestApp } from './helpers.js';

describe('payment webhook configured to refuse a repeated event', () => {
  let t: TestApp;
  let a: Actors;

  beforeAll(async () => {
    t = await startTestApp({ WEBHOOK_DUPLICATE_STATUS: 409 }, { workers: false });
    a = await t.actors({ restaurants: 1, customers: 1 });
  });
  afterAll(() => t.close());

  it('answers the first delivery 200 and the replay 409, with one payment effect', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 180 } };
    const first = await t.webhook(event);
    const replay = await t.webhook(event);
    expect([first.status, first.body]).toEqual([200, { received: true }]);
    expect(replay.status).toBe(409);
    expect(replay.body.error).toMatchObject({ code: 'DUPLICATE_EVENT', retryable: false });

    const [{ n: acceptedEvents }] = await t.state.store.conn
      .select({ n: count() })
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, order.id), eq(orderEvents.toStatus, 'ACCEPTED')));
    expect(acceptedEvents).toBe(1);
  });

  it('accepts only 200 or 409 for the setting', () => {
    expect(() => loadSettings({ ...TEST_SETTINGS, WEBHOOK_DUPLICATE_STATUS: '500' })).toThrow(
      /WEBHOOK_DUPLICATE_STATUS/,
    );
  });
});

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
    const [{ n }] = await t.state.store.conn
      .select({ n: count() })
      .from(paymentEvents)
      .where(eq(paymentEvents.id, event.id));
    expect(n).toBe(0);
  });

  it('never marks a cancelled order paid: a late payment becomes a refund that is due', async () => {
    const order = await t.placeOrder(a.customers[0], a.restaurants[0]);
    await t.setStatus(a.customers[0], order.id, 'CANCELLED');
    const event = succeeded(order.id);

    const res = await t.webhook(event);
    expect([res.status, res.body]).toEqual([200, { received: true }]);
    expect(await statusOf(order.id)).toMatchObject({
      status: 'CANCELLED',
      payment_status: 'refund_due',
      accepted_at: null,
    });

    const recorded = await t.state.store.conn
      .select({ meta: orderEvents.meta })
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, order.id), eq(orderEvents.type, 'payment')));
    expect(recorded).toEqual([{ meta: { event_id: event.id, amount: 180, outcome: 'payment_after_cancel' } }]);
  });

  it('rejects a signed but malformed event', async () => {
    const res = await t.webhook({
      id: 'evt_bad',
      type: 'payment.succeeded',
      data: { order_id: 'not-a-uuid', amount: -1 },
    });
    expect([res.status, (res.body as ErrorReply).error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });
});
