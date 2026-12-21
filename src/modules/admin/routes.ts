import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import { BEARER, withErrors } from '../../shared/http.js';
import { DelaysQuery, DelaysResponse, StatsResponse } from './schemas.js';
import { delayReport, stats } from './service.js';

export const adminRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const guard = { onRequest: [app.authenticate, app.requireRole('admin')] };
    const tags = ['admin'];

    app.get(
      '/api/admin/delays',
      { ...guard, schema: { tags, summary: 'Late or delayed orders with classified reasons', security: BEARER, querystring: DelaysQuery, response: withErrors({ 200: DelaysResponse }) } },
      (request) => delayReport(deps, request.query.since_hours ?? 24, request.query.limit ?? 200),
    );

    app.get(
      '/api/admin/stats',
      { ...guard, schema: { tags, summary: 'Operational counters', security: BEARER, response: withErrors({ 200: StatsResponse }) } },
      () => stats(deps),
    );
  };
