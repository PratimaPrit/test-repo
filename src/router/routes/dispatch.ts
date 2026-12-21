import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { BEARER, withErrors } from '../../api_models/common.js';
import { SurgeRequest, SurgeResponse } from '../../api_models/dispatch.js';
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
        schema: {
          tags: ['dispatch'],
          summary: 'Demand versus rider supply around a point',
          security: BEARER,
          querystring: SurgeRequest,
          response: withErrors({ 200: SurgeResponse }),
        },
      },
      (request) => serverWrap('SurgeRetrieve', state, request, (state) => surgeAt(state, request.query), dispatchRead),
    );
  };
