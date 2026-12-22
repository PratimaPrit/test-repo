import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { DelayReportRequest, DelayReportResponse, StatsResponse } from '../../api_models/admin.js';
import { AUTH_ERRORS, BEARER, withErrors } from '../../api_models/common.js';
import type { Flow } from '../../common_enums/flow.js';
import { delayReport, REPORT_PAGE, stats } from '../core/admin.js';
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
      {
        preParsing: operationsRead.guard(state),
        schema: {
          tags,
          operationId: 'DelayReport' satisfies Flow,
          summary: 'Late or delayed orders with classified reasons',
          security: BEARER,
          querystring: DelayReportRequest,
          response: withErrors({ 200: DelayReportResponse }, [...AUTH_ERRORS, 'VALIDATION_ERROR']),
        },
      },
      (request) =>
        serverWrap(
          'DelayReport',
          state,
          request,
          (state) => delayReport(state, request.query.since_hours, request.query.limit, REPORT_PAGE),
          operationsRead,
        ),
    );

    app.get(
      '/api/admin/stats',
      {
        preParsing: operationsRead.guard(state),
        schema: {
          tags,
          operationId: 'OperationsStats' satisfies Flow,
          summary: 'Operational counters',
          security: BEARER,
          response: withErrors({ 200: StatsResponse }, AUTH_ERRORS),
        },
      },
      (request) => serverWrap('OperationsStats', state, request, (state) => stats(state), operationsRead),
    );
  };
