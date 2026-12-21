import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { BEARER, withErrors } from '../../shared/http.js';
import { SurgeQuery, SurgeReading } from './schemas.js';
import { surgeAt } from './surge.js';

export const dispatchRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    app.get(
      '/api/surge',
      {
        onRequest: [app.authenticate],
        schema: {
          tags: ['dispatch'],
          summary: 'Demand versus rider supply around a point',
          security: BEARER,
          querystring: SurgeQuery,
          response: withErrors({ 200: SurgeReading }),
        },
      },
      (request) => surgeAt(deps, request.query),
    );
  };
