import { randomUUID } from 'node:crypto';
import { generateId, type OfferId, type OrderId, type UserId } from '../src/common_utils/id_type.js';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkApp } from '../src/router/lib.js';
import { loadSettings, type SettingsInput } from '../src/router/configs/settings.js';
import { buildAppState, type OwnedAppState } from '../src/router/routes/app.js';
import { migrate } from '../src/storage_impl/database/store.js';
import { startWorkerRole, type WorkerRole } from '../src/router/workflows.js';
import type { OrderResponse } from '../src/api_models/orders.js';
import { Secret } from '../src/masking/secret.js';
import { sign } from '../src/router/services/authentication/webhook.js';
import type { TrackingEvent } from '../src/api_models/tracking.js';
import type { OrderStatus, Role } from '../src/common_enums/enums.js';
import { metresToLat, metresToLng, type Point } from '../src/common_utils/geo.js';

const WEBHOOK_SECRET_VALUE = 'whsec_test_secret';
// what a test signs webhook bodies with; the app under test is configured with the same value
export const WEBHOOK_SECRET = new Secret(WEBHOOK_SECRET_VALUE);
export const NEAR: Point = { lat: 12.9716, lng: 77.5946 };

export const offset = (from: Point, northM: number, eastM = 0): Point => ({
  lat: from.lat + metresToLat(northM),
  lng: from.lng + metresToLng(eastM, from.lat),
});

// Areas are 50 km apart: further than DISPATCH_MAX_RADIUS_M, so riders of one test are never candidates in another.
export const area = (n: number): Point => offset(NEAR, n * 50_000);

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false>,
  timeoutMs = 4000,
  everyMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!value) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await sleep(everyMs);
    value = await probe();
  }
  return value;
}

export interface Credential<R extends Role = Role> {
  id: UserId<R>;
  token: string;
  // centre of the area this actor was created in; tests use distant areas to stay out of each other's dispatch radius
  near: Point;
}
export interface RiderCredential extends Credential<'rider'> {
  capacity: number;
}
export interface Actors {
  riders: RiderCredential[];
  restaurants: Credential<'restaurant'>[];
  customers: Credential<'customer'>[];
}

export interface Reply<T> {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: T;
}

export interface ErrorReply {
  error: { code: string; message: string; details: unknown[]; request_id: string; retryable: boolean };
}

export interface Offer {
  offer_id: OfferId;
  order_id: OrderId;
  expires_at: string;
  distance_m: number;
  pickup: Point;
  dropoff: Point;
  batched_with: OrderId | null;
}

interface CallOptions {
  token?: string;
  body?: object;
  headers?: Record<string, string>;
}

export interface TestApp {
  app: FastifyInstance;
  state: OwnedAppState;
  call<T = any>(method: 'GET' | 'POST', url: string, options?: CallOptions): Promise<Reply<T>>;
  actors(
    counts: Partial<Record<'riders' | 'restaurants' | 'customers', number>>,
    options?: { capacity?: number; near?: Point },
  ): Promise<Actors>;
  token(role: Role, id?: UserId): string;
  webhook(event: object, options?: { timestamp?: number; signature?: string }): Promise<Reply<any>>;
  placeOrder(
    customer: Credential,
    restaurant: Credential,
    options?: { dropoff?: Point; key?: string },
  ): Promise<OrderResponse>;
  pay(order: Pick<OrderResponse, 'id' | 'total'>): Promise<Reply<any>>;
  setStatus(actor: Credential, orderId: OrderId, status: OrderStatus | string, reason?: string): Promise<Reply<any>>;
  paidOrder(customer: Credential, restaurant: Credential, options?: { dropoff?: Point }): Promise<OrderResponse>;
  paidReadyOrder(customer: Credential, restaurant: Credential, options?: { dropoff?: Point }): Promise<OrderResponse>;
  ping(rider: Credential, at: Point): Promise<Reply<any>>;
  offers(rider: Credential): Promise<Offer[]>;
  accept(rider: Credential, offerId: OfferId): Promise<Reply<any>>;
  // waits for an offer, accepts it and returns it
  takeOffer(rider: Credential, orderId: OrderId): Promise<Offer>;
  listen(): Promise<string>;
  close(): Promise<void>;
}

// Tests never talk to the real model, so they need no real key: unless a file points the SDK at a stub of its own,
// the model is unreachable here (nothing listens on port 1) and support answers come from the rules path at once.
process.env.ANTHROPIC_BASE_URL ??= 'http://127.0.0.1:1';

// What the app under test is started with. Nothing is filled in by the app, so every setting is given here: short
// timers so expiry and offline detection happen within a test, the test hooks on, and Redis database 1 so a local dev
// server on database 0 is left alone.
export const TEST_SETTINGS: SettingsInput = {
  PORT: 0,
  HOST: '127.0.0.1',
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:54329/tomato',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:63799/1',
  JWT_SECRET: 'test-jwt-secret-that-is-long-enough-0123456789',
  WEBHOOK_SECRET: WEBHOOK_SECRET_VALUE,
  WEBHOOK_TOLERANCE_S: 300,
  WEBHOOK_DUPLICATE_STATUS: 200,
  EVAL_HOOKS_ENABLED: true,
  MOCK_PAYMENTS_ENABLED: true,
  ANTHROPIC_API_KEY: 'test-key',
  ANTHROPIC_MODEL: 'claude-sonnet-5-5',
  LLM_TIMEOUT_MS: 8000,
  ROLE: 'all',
  OFFER_TTL_MS: 400,
  RIDER_OFFLINE_AFTER_MS: 600,
  DISPATCH_RADIUS_M: 5000,
  DISPATCH_MAX_RADIUS_M: 20000,
  DISPATCH_SWEEP_MS: 100,
  DISPATCH_CONCURRENCY: 20,
  TRACK_STREAMS_PER_USER: 100,
  TRACK_REFRESH_MS: 15000,
  RATE_LIMIT_ENABLED: false,
  RATE_LIMIT_MAX: 1200,
  TRUST_PROXY: false,
  PG_POOL_MAX: 20,
  LOG_LEVEL: 'silent',
};

export async function startTestApp(overrides: SettingsInput = {}, { workers = true } = {}): Promise<TestApp> {
  const conf = loadSettings({ ...TEST_SETTINGS, ...overrides });
  await migrate(conf);
  const state = await buildAppState(conf);
  await state.store.conn.execute(
    sql`truncate users, riders, orders, offers, payment_events, order_events, outbox restart identity cascade`,
  );
  await state.redis.pool.flushdb();
  const app = await mkApp(state);
  await app.ready();
  await state.hub.start();
  const worker: WorkerRole | null = workers ? startWorkerRole(state) : null;

  const t: TestApp = {
    app,
    state,

    async call(method, url, { token, body, headers } = {}) {
      const res = await app.inject({
        method,
        url,
        headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
        ...(body && { payload: body }),
      });
      return { status: res.statusCode, headers: res.headers, body: res.json() };
    },

    async actors(counts, { capacity = 2, near = NEAR } = {}) {
      const { body } = await t.call<Actors>('POST', '/api/eval/actors', {
        body: { riders: 0, restaurants: 0, customers: 0, ...counts, near, rider_capacity: capacity },
      });
      const placed = <C extends { id: UserId; token: string }>(actor: C) => ({ ...actor, near });
      return {
        riders: body.riders.map(placed),
        restaurants: body.restaurants.map(placed),
        customers: body.customers.map(placed),
      };
    },

    token: (role, id = generateId(role)) => state.jwt.generate({ sub: id, role }),

    async webhook(event, { timestamp = Math.floor(Date.now() / 1000), signature } = {}) {
      const payload = JSON.stringify(event);
      const res = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: {
          'content-type': 'application/json',
          'x-signature': signature ?? sign(payload, WEBHOOK_SECRET, timestamp),
        },
        payload,
      });
      return { status: res.statusCode, headers: res.headers, body: res.json() };
    },

    async placeOrder(customer, restaurant, { dropoff = offset(customer.near, 1500), key = randomUUID() } = {}) {
      const res = await t.call<OrderResponse>('POST', '/api/orders', {
        token: customer.token,
        headers: { 'idempotency-key': key },
        body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 90 }], dropoff },
      });
      if (res.status !== 201) throw new Error(`placeOrder failed: ${JSON.stringify(res.body)}`);
      return res.body;
    },

    pay: (order) =>
      t.webhook({
        id: `evt_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      }),

    setStatus: (actor, orderId, status, reason) =>
      t.call('POST', `/api/orders/${orderId}/status`, {
        token: actor.token,
        body: { status, ...(reason && { reason }) },
      }),

    async paidOrder(customer, restaurant, options) {
      const order = await t.placeOrder(customer, restaurant, options);
      const paid = await t.pay(order);
      if (paid.status !== 200) throw new Error(`payment failed: ${JSON.stringify(paid.body)}`);
      return order;
    },

    async paidReadyOrder(customer, restaurant, options) {
      const order = await t.paidOrder(customer, restaurant, options);
      const ready = await t.setStatus(restaurant, order.id, 'READY');
      if (ready.status !== 200) throw new Error(`READY failed: ${JSON.stringify(ready.body)}`);
      return ready.body;
    },

    ping: (rider, at) => t.call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: at }),

    async offers(rider) {
      const res = await t.call<{ offers: Offer[] }>('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      return res.body.offers;
    },

    accept: (rider, offerId) =>
      t.call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token }),

    async takeOffer(rider, orderId) {
      const offer = await waitFor(async () => (await t.offers(rider)).find((o) => o.order_id === orderId));
      const accepted = await t.accept(rider, offer.offer_id);
      if (accepted.status !== 200) throw new Error(`accept failed: ${JSON.stringify(accepted.body)}`);
      return offer;
    },

    listen: () => app.listen({ port: 0, host: '127.0.0.1' }),

    async close() {
      await worker?.stop();
      await app.close();
      await state.hub.stop();
      await state.close();
    },
  };
  return t;
}

export interface SseFrame {
  // the frame's kind, read from `type` in its data
  event: string;
  data: TrackingEvent;
  // true when the frame carried an `event:` line, which would hide it from EventSource.onmessage
  named: boolean;
}

export interface SseStream {
  status: number;
  frames: SseFrame[];
  ended: Promise<void>;
  close(): void;
}

// Reads a text/event-stream response with fetch, the same way the demo page does (token in a header, never in the URL).
export async function openStream(url: string, token: string): Promise<SseStream> {
  const controller = new AbortController();
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
  const frames: SseFrame[] = [];
  const ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of (res.ok && res.body) || []) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let cut = buffer.indexOf('\n\n'); cut !== -1; cut = buffer.indexOf('\n\n')) {
          const lines = buffer.slice(0, cut).split('\n');
          buffer = buffer.slice(cut + 2);
          const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
          const data = field('data');
          if (data !== undefined) {
            const parsed = JSON.parse(data) as TrackingEvent;
            frames.push({ event: parsed.type, data: parsed, named: field('event') !== undefined });
          }
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  return { status: res.status, frames, ended, close: () => controller.abort() };
}
