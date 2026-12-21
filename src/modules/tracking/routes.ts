import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { TERMINAL_STATUSES } from '../../shared/enums.js';
import { AppError } from '../../shared/errors.js';
import { BEARER, IdParams } from '../../shared/http.js';
import { getOrderFor } from '../orders/service.js';
import type { TrackEvent } from './schemas.js';

const MAX_STREAMS_PER_USER = 5;
const MAX_STREAMS = 10_000;
const HEARTBEAT_MS = 15_000;
const RETRY_MS = 3000;

export const trackingRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const streamsByUser = new Map<string, number>();

    function acquire(userId: string): () => void {
      const mine = streamsByUser.get(userId) ?? 0;
      if (mine >= MAX_STREAMS_PER_USER) throw new AppError('TOO_MANY_STREAMS', 'Too many open tracking streams for this user');
      if (deps.hub.streams >= MAX_STREAMS) throw new AppError('SERVICE_UNAVAILABLE', 'Tracking is at capacity, retry shortly');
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
        onRequest: [app.authenticate],
        schema: {
          tags: ['tracking'],
          summary: 'Live order tracking over Server-Sent Events',
          description:
            'Events: snapshot, status, assignment, location, route. Each `data` is the full current state. ' +
            'The stream ends after the event that reports DELIVERED or CANCELLED. A reconnect starts with a fresh snapshot.',
          security: BEARER,
          params: IdParams,
          produces: ['text/event-stream'],
        },
      },
      async (request, reply) => {
        const orderId = request.params.id;
        await getOrderFor(deps, orderId, request.actor);
        const release = acquire(request.actor.id);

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
        const send = (event: TrackEvent, final: boolean) => {
          stream.write(`id: ${++sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          if (final) stream.end();
        };

        // Subscribe first and hold live events back until the snapshot is out, so it is always the first frame.
        let backlog: [TrackEvent, boolean][] | null = [];
        const unsubscribe = deps.hub.subscribe(orderId, (event, final) => {
          if (backlog) backlog.push([event, final]);
          else send(event, final);
        });
        const heartbeat = setInterval(() => stream.write(': hb\n\n'), HEARTBEAT_MS);
        stream.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          release();
        });

        const snapshot = await deps.hub.snapshot(orderId);
        if (!snapshot) return void stream.end();
        send(snapshot, TERMINAL_STATUSES.includes(snapshot.status));
        const held = backlog;
        backlog = null;
        for (const [event, final] of held) if (!stream.writableEnded) send(event, final);
      },
    );
  };
