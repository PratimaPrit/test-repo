import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { AUTH_ERRORS, BEARER, IdParams, withErrors } from '../../api_models/common.js';
import { IdempotencyHeaders, OrderCreateRequest, OrderResponse, OrderStatusUpdateRequest } from '../../api_models/orders.js';
import type { Flow } from '../../common_enums/flow.js';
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
        preParsing: orderWrite.guard(state),
        preValidation: acceptAliases,
        schema: {
          tags,
          operationId: 'OrdersCreate' satisfies Flow, summary: 'Place an order (idempotent on the Idempotency-Key header)',
          description:
            'With an `Idempotency-Key`, a repeat of the same request returns the original order (201, header ' +
            '`Idempotent-Replayed: true`) and the same key with a different body is 422. Without the header every request creates a new order.',
          security: BEARER,
          headers: IdempotencyHeaders,
          body: OrderCreateRequest,
          response: withErrors({ 201: OrderResponse }, [...AUTH_ERRORS, 'VALIDATION_ERROR', 'NOT_FOUND', 'IDEMPOTENCY_KEY_REUSED']),
        },
      },
      async (request, reply) => {
        const { order, replayed } = await serverWrap(
          'OrdersCreate',
          state,
          request,
          (state, customer) => createOrder(state, customer, request.headers['idempotency-key'], request.body),
          orderWrite,
        );
        if (replayed) reply.header('idempotent-replayed', 'true');
        return reply.code(201).send(orderResponse(await viewOf(state, order)));
      },
    );

    app.get(
      '/api/orders/:id',
      {
        preParsing: orderRead.guard(state),
        schema: {
          tags,
          operationId: 'OrdersRetrieve' satisfies Flow, summary: 'Read an order with its live ETA',
          security: BEARER,
          params: IdParams,
          response: withErrors({ 200: OrderResponse }, [...AUTH_ERRORS, 'VALIDATION_ERROR', 'ORDER_NOT_FOUND']),
        },
      },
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
        preParsing: orderStatusWrite.guard(state),
        preValidation: upperCaseStatus,
        schema: {
          tags,
          operationId: 'OrdersStatusUpdate' satisfies Flow, summary: 'Move an order through its state machine',
          security: BEARER,
          params: IdParams,
          body: OrderStatusUpdateRequest,
          response: withErrors({ 200: OrderResponse }, [
            ...AUTH_ERRORS,
            'VALIDATION_ERROR',
            'PAYMENT_REQUIRED',
            'ORDER_NOT_FOUND',
            'ILLEGAL_TRANSITION',
            'NO_RIDER_ASSIGNED',
          ]),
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
