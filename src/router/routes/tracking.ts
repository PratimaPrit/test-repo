import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, OrderIdParams, withErrors } from '../../api_models/common.js';
import { TrackingEvent } from '../../api_models/tracking.js';
import { isInTerminalState } from '../../common_enums/enums.js';
import type { Flow } from '../../common_enums/flow.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { getOrderFor } from '../core/orders.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import type { AppState } from './app.js';
import type { UserId } from '../../common_utils/id_type.js';

const MAX_STREAMS_PER_USER = 5;
const MAX_STREAMS = 10_000;
const HEARTBEAT_MS = 15_000;
const RETRY_MS = 3000;

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const orderRead = new JWTAuth('OrderRead');
    const streamsByUser = new Map<UserId, number>();

    function acquire(userId: UserId): () => void {
      const mine = streamsByUser.get(userId) ?? 0;
      if (mine >= MAX_STREAMS_PER_USER) throw new ApiErrorResponse('TOO_MANY_STREAMS', 'Too many open tracking streams for this user');
      if (state.hub.streams >= MAX_STREAMS) throw new ApiErrorResponse('SERVICE_UNAVAILABLE', 'Tracking is at capacity, retry shortly');
      streamsByUser.set(userId, mine + 1);
      return () => {
        const left = (streamsByUser.get(userId) ?? 1) - 1;
        if (left > 0) streamsByUser.set(userId, left);
        else streamsByUser.delete(userId);
      };
    }

    app.get(
      '/api/orders/:id/track',
      {
        preParsing: orderRead.guard(state),
        schema: {
          tags: ['tracking'],
          operationId: 'OrdersTrack' satisfies Flow, summary: 'Live order tracking over Server-Sent Events',
          description:
            'Responds with `text/event-stream`. Events: `snapshot` (always first), `status`, `assignment`, `location`, `route`. ' +
            'Each frame is `id: <n>`, `event: <type>`, `data: <JSON>`; every `data` is the full current state in the schema below. ' +
            'A `: hb` comment is sent every 15 s. The stream ends after the event that reports DELIVERED or CANCELLED. ' +
            'A reconnect starts with a fresh snapshot.',
          security: BEARER,
          params: OrderIdParams,
          response: withErrors(
            {
              200: {
                description: 'An event stream; the schema is the JSON carried in each `data:` line',
                content: { 'text/event-stream': { schema: TrackingEvent } },
              },
            },
            [...AUTH_ERRORS, 'VALIDATION_ERROR', 'ORDER_NOT_FOUND', 'TOO_MANY_STREAMS', 'SERVICE_UNAVAILABLE'],
          ),
        },
      },
      async (request, reply) => {
        const orderId = request.params.id;
        const release = await serverWrap(
          'OrdersTrack',
          state,
          request,
          async (state, actor) => {
            await getOrderFor(state, orderId, actor);
            return acquire(actor.id);
          },
          orderRead,
        );

        reply.hijack();
        const stream = reply.raw;
        // hijack() bypasses Fastify's reply, so headers already set by plugins are carried over by hand
        for (const [name, value] of Object.entries(reply.getHeaders())) {
          if (value !== undefined) stream.setHeader(name, value);
        }
        stream.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        stream.write(`retry: ${RETRY_MS}\n\n`);

        let sequence = 0;
        const send = (event: TrackingEvent, final: boolean) => {
          stream.write(`id: ${++sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          if (final) stream.end();
        };

        // Subscribe first and hold live events back until the snapshot is out, so it is always the first frame.
        let backlog: [TrackingEvent, boolean][] | null = [];
        const unsubscribe = state.hub.subscribe(orderId, (event, final) => {
          if (backlog) backlog.push([event, final]);
          else send(event, final);
        });
        const heartbeat = setInterval(() => stream.write(': hb\n\n'), HEARTBEAT_MS);
        stream.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          release();
        });

        const snapshot = await state.hub.snapshot(orderId);
        if (!snapshot) return void stream.end();
        send(snapshot, isInTerminalState(snapshot.status));
        const held = backlog;
        backlog = null;
        for (const [event, final] of held) if (!stream.writableEnded) send(event, final);
      },
    );
  };
