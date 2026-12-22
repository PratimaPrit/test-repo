import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, withErrors } from '../../api_models/common.js';
import { SurgeRequest, SurgeResponse } from '../../api_models/dispatch.js';
import type { Flow } from '../../common_enums/flow.js';
import { surgeAt } from '../core/dispatch/surge.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import type { AppState } from './app.js';

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const dispatchRead = new JWTAuth('DispatchRead');

    app.get(
      '/api/surge',
      {
        preParsing: dispatchRead.guard(state),
        schema: {
          tags: ['dispatch'],
          operationId: 'SurgeRetrieve' satisfies Flow,
          summary: 'Demand versus rider supply around a point',
          security: BEARER,
          querystring: SurgeRequest,
          response: withErrors({ 200: SurgeResponse }, [...AUTH_ERRORS, 'VALIDATION_ERROR']),
        },
      },
      (request) => serverWrap('SurgeRetrieve', state, request, (state) => surgeAt(state, request.query), dispatchRead),
    );
  };
