import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { BEARER, withErrors } from '../../shared/http.js';
import { AskBody, AskResponse } from './schemas.js';
import { ask } from './service.js';

export const supportRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    app.post(
      '/api/support/ask',
      {
        onRequest: [app.authenticate, app.requireRole('customer', 'admin')],
        config: { rateLimit: { max: 10 } },
        schema: {
          tags: ['support'],
          summary: 'Ask where an order is or why it is late',
          security: BEARER,
          body: AskBody,
          response: withErrors({ 200: AskResponse }),
        },
      },
      (request) => ask(deps, request.actor, request.body.question, request.body.order_id),
    );
  };
