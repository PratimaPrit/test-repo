import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import type { Deps } from '../../container.js';
import type { UserActor } from '../../shared/actor.js';
import { AppError } from '../../shared/errors.js';
import { BEARER, IdParams, withErrors } from '../../shared/http.js';
import { CreateOrderBody, IdempotencyHeaders, OrderSchema, StatusBody } from './schemas.js';
import { serializeOrder } from './serialize.js';
import { createOrder, getOrderFor, transition, viewOf } from './service.js';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function rename(target: Json, from: string, to: string) {
  if (from in target && !(to in target)) target[to] = target[from];
}

// Accepts the field spellings other clients of this contract are known to send.
async function acceptAliases(request: FastifyRequest) {
  const { body } = request;
  if (!isObject(body)) return;
  rename(body, 'restaurantId', 'restaurant_id');
  rename(body, 'delivery_location', 'dropoff');
  if (Array.isArray(body.items)) body.items.filter(isObject).forEach((item) => rename(item, 'qty', 'quantity'));
}

async function upperCaseStatus(request: FastifyRequest) {
  const { body } = request;
  if (isObject(body) && typeof body.status === 'string') body.status = body.status.toUpperCase();
}

export const orderRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['orders'];

    app.post(
      '/api/orders',
      {
        onRequest: [app.authenticate, app.requireRole('customer')],
        preValidation: acceptAliases,
        schema: {
          tags,
          summary: 'Place an order (idempotent on the Idempotency-Key header)',
          security: BEARER,
          headers: IdempotencyHeaders,
          body: CreateOrderBody,
          response: withErrors({ 201: OrderSchema }),
        },
      },
      async (request, reply) => {
        const key = request.headers['idempotency-key'];
        if (key === undefined) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required');
        const customer = request.actor as UserActor<'customer'>;
        const { order, replayed } = await createOrder(deps, customer, key, request.body);
        if (replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(201).send(serializeOrder(await viewOf(deps, order)));
      },
    );

    app.get(
      '/api/orders/:id',
      {
        onRequest: [app.authenticate],
        schema: { tags, summary: 'Read an order with its live ETA', security: BEARER, params: IdParams, response: withErrors({ 200: OrderSchema }) },
      },
      async (request) => serializeOrder(await viewOf(deps, await getOrderFor(deps, request.params.id, request.actor))),
    );

    app.post(
      '/api/orders/:id/status',
      {
        onRequest: [app.authenticate],
        preValidation: upperCaseStatus,
        schema: {
          tags,
          summary: 'Move an order through its state machine',
          security: BEARER,
          params: IdParams,
          body: StatusBody,
          response: withErrors({ 200: OrderSchema }),
        },
      },
      async (request) => {
        const { status, reason } = request.body;
        const order = await transition(deps, request.params.id, status, request.actor, reason);
        return serializeOrder(await viewOf(deps, order));
      },
    );
  };
