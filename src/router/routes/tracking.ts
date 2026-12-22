import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, OrderIdParams, withErrors } from '../../api_models/common.js';
import { TrackingEvent } from '../../api_models/tracking.js';
import { isInTerminalState } from '../../common_enums/enums.js';
import type { Flow } from '../../common_enums/flow.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import { getOrderFor, mayKeepTracking } from '../core/orders.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import type { AppState } from './app.js';
import type { UserId } from '../../common_utils/id_type.js';

const MAX_STREAMS = 10_000;
const RETRY_MS = 3000;

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const orderRead = new JWTAuth('OrderRead');
    const streamsByUser = new Map<UserId, number>();

    function acquire(userId: UserId): () => void {
      const mine = streamsByUser.get(userId) ?? 0;
      if (mine >= state.conf.TRACK_STREAMS_PER_USER) {
        throw new ApiErrorResponse('TOO_MANY_STREAMS', 'Too many open tracking streams for this user', []);
      }
      if (state.hub.streams >= MAX_STREAMS)
        throw new ApiErrorResponse('SERVICE_UNAVAILABLE', 'Tracking is at capacity, retry shortly', []);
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
          operationId: 'OrdersTrack' satisfies Flow,
          summary: 'Live order tracking over Server-Sent Events',
          description:
            'Responds with `text/event-stream`. Each frame is `id: <n>` and `data: <JSON>`, with no `event:` line, so a ' +
            'standard EventSource receives every frame in `onmessage`. The kind of frame is `type` inside the JSON: ' +
            '`snapshot` (always first), `status`, `assignment`, `location`, `route`, `eta` (a refresh every 15 s). ' +
            'Every `data` is the full current state in the schema below. The stream ends after the frame that reports ' +
            'DELIVERED or CANCELLED. A reconnect starts with a fresh snapshot.',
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
        const { actor, release } = await serverWrap(
          'OrdersTrack',
          state,
          request,
          async (state, actor) => {
            await getOrderFor(state, orderId, actor);
            return { actor, release: acquire(actor.id) };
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
        // No `event:` line: an unnamed frame is what EventSource delivers to `onmessage`. The kind is `type` in the data.
        const write = (event: TrackingEvent, final: boolean) => {
          if (!stream.writableEnded) {
            stream.write(`id: ${++sequence}\ndata: ${JSON.stringify(event)}\n\n`);
            if (final) stream.end();
          }
        };
        // A rider was let in by an offer or an assignment, and either can end while the stream is open. Their frames
        // are re-authorized one at a time, in order; the first one they may not see ends the stream unsent.
        let gate = Promise.resolve();
        const send = (event: TrackingEvent, final: boolean) => {
          if (actor.role === 'rider') {
            gate = gate
              .then(async () => {
                if (stream.writableEnded) {
                  // the stream is over: nothing left to authorize
                } else if (await mayKeepTracking(state, actor, orderId, event.rider_id)) {
                  write(event, final);
                } else {
                  stream.end();
                }
              })
              .catch((err: unknown) => {
                request.log.error({ err }, 'tracking_access_check_failed');
                stream.end();
              });
          } else {
            write(event, final);
          }
        };

        // Subscribe first and hold live events back until the snapshot is out, so it is always the first frame.
        let backlog: [TrackingEvent, boolean][] | null = [];
        const unsubscribe = state.hub.subscribe(orderId, (event, final) => {
          if (backlog) backlog.push([event, final]);
          else send(event, final);
        });
        stream.on('close', () => {
          unsubscribe();
          release();
        });

        const snapshot = await state.hub.snapshot(orderId);
        if (snapshot) {
          send(snapshot, isInTerminalState(snapshot.status));
          const held = backlog;
          backlog = null;
          for (const [event, final] of held) send(event, final);
        } else {
          stream.end();
        }
      },
    );
  };
