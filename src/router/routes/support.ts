import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { AUTH_ERRORS, BEARER, withErrors } from '../../api_models/common.js';
import { SupportAskRequest, SupportAskResponse } from '../../api_models/support.js';
import type { Flow } from '../../common_enums/flow.js';
import { ask } from '../core/support.js';
import { serverWrap } from '../services/api.js';
import { JWTAuth } from '../services/authentication.js';
import type { AppState } from './app.js';

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const supportWrite = new JWTAuth('SupportWrite');

    app.post(
      '/api/support/ask',
      {
        preParsing: supportWrite.guard(state),
        config: { rateLimit: { max: 60 } },
        schema: {
          tags: ['support'],
          operationId: 'SupportAsk' satisfies Flow,
          summary: 'Ask where an order is or why it is late',
          security: BEARER,
          body: SupportAskRequest,
          response: withErrors({ 200: SupportAskResponse }, [
            ...AUTH_ERRORS,
            'VALIDATION_ERROR',
            'ORDER_NOT_FOUND',
            'SERVICE_UNAVAILABLE',
          ]),
        },
      },
      (request) =>
        serverWrap(
          'SupportAsk',
          state,
          request,
          (state, actor) => ask(state, actor, request.body.question, request.body.order_id),
          supportWrite,
        ),
    );
  };
