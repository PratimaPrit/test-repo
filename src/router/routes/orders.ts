import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { BEARER, IdParams, withErrors } from '../../api_models/common.js';
import { IdempotencyHeaders, OrderCreateRequest, OrderResponse, OrderStatusUpdateRequest } from '../../api_models/orders.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { createOrder, getOrderFor, transition, viewOf } from '../core/orders.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import { orderResponse } from '../types/transformers.js';
import type { AppState } from './app.js';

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

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['orders'];
    const orderWrite = new JWTAuth('OrderWrite');
    const orderRead = new JWTAuth('OrderRead');
    const orderStatusWrite = new JWTAuth('OrderStatusWrite');

    app.post(
      '/api/orders',
      {
        preValidation: acceptAliases,
        schema: {
          tags,
          summary: 'Place an order (idempotent on the Idempotency-Key header)',
          security: BEARER,
          headers: IdempotencyHeaders,
          body: OrderCreateRequest,
          response: withErrors({ 201: OrderResponse }),
        },
      },
      async (request, reply) => {
        const { order, replayed } = await serverWrap(
          'OrdersCreate',
          state,
          request,
          (state, customer) => {
            const key = request.headers['idempotency-key'];
            if (key === undefined) throw new ApiErrorResponse('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required');
            return createOrder(state, customer, key, request.body);
          },
          orderWrite,
        );
        if (replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(201).send(orderResponse(await viewOf(state, order)));
      },
    );

    app.get(
      '/api/orders/:id',
      { schema: { tags, summary: 'Read an order with its live ETA', security: BEARER, params: IdParams, response: withErrors({ 200: OrderResponse }) } },
      (request) =>
        serverWrap(
          'OrdersRetrieve',
          state,
          request,
          async (state, actor) => orderResponse(await viewOf(state, await getOrderFor(state, request.params.id, actor))),
          orderRead,
        ),
    );

    app.post(
      '/api/orders/:id/status',
      {
        preValidation: upperCaseStatus,
        schema: {
          tags,
          summary: 'Move an order through its state machine',
          security: BEARER,
          params: IdParams,
          body: OrderStatusUpdateRequest,
          response: withErrors({ 200: OrderResponse }),
        },
      },
      (request) =>
        serverWrap(
          'OrdersStatusUpdate',
          state,
          request,
          async (state, actor) => {
            const { status, reason } = request.body;
            return orderResponse(await viewOf(state, await transition(state, request.params.id, status, actor, reason)));
          },
          orderStatusWrite,
        ),
    );
  };
