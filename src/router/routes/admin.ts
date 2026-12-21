import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { DelayReportRequest, DelayReportResponse, StatsResponse } from '../../api_models/admin.js';
import { BEARER, withErrors } from '../../api_models/common.js';
import { delayReport, stats } from '../core/admin.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import type { AppState } from './app.js';

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const tags = ['admin'];
    const operationsRead = new JWTAuth('OperationsRead');

    app.get(
      '/api/admin/delays',
      { schema: { tags, summary: 'Late or delayed orders with classified reasons', security: BEARER, querystring: DelayReportRequest, response: withErrors({ 200: DelayReportResponse }) } },
      (request) =>
        serverWrap(
          'DelayReport',
          state,
          request,
          (state) => delayReport(state, request.query.since_hours ?? 24, request.query.limit ?? 200),
          operationsRead,
        ),
    );

    app.get(
      '/api/admin/stats',
      { schema: { tags, summary: 'Operational counters', security: BEARER, response: withErrors({ 200: StatsResponse }) } },
      (request) => serverWrap('OperationsStats', state, request, (state) => stats(state), operationsRead),
    );
  };
