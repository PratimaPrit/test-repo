import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { withErrors } from '../../api_models/common.js';
import { EvalActorsRequest, EvalActorsResponse } from '../../api_models/eval.js';
import type { Role } from '../../common_enums/enums.js';
import type { Flow } from '../../common_enums/flow.js';
import type { UserId } from '../../common_utils/id_type.js';
import { createActors } from '../core/eval.js';
import { serverWrap } from '../services/api.js';
import { EvalHookAuth } from '../services/authentication.js';
import type { AppState } from './app.js';

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const evalHook = new EvalHookAuth();
    const credential = <R extends Role>(actor: { id: UserId<R>; role: R }) => ({
      id: actor.id,
      token: state.jwt.generate({ sub: actor.id, role: actor.role }),
    });

    app.post(
      '/api/eval/actors',
      {
        preParsing: evalHook.guard(state),
        config: { rateLimit: { max: 30 } },
        schema: {
          tags: ['eval'],
          operationId: 'EvalActorsCreate' satisfies Flow,
          security: [],
          summary: 'Test hook: create actors and return their tokens',
          body: EvalActorsRequest,
          response: withErrors({ 200: EvalActorsResponse }, ['VALIDATION_ERROR', 'UNAUTHENTICATED', 'RATE_LIMITED']),
        },
      },
      (request) =>
        serverWrap(
          'EvalActorsCreate',
          state,
          request,
          async (state) => {
            const { rider_capacity: riderCapacity, ...counts } = request.body;
            const created = await createActors(state, { ...counts, riderCapacity });
            return {
              riders: created.riders.map((rider) => ({ ...credential(rider), capacity: riderCapacity })),
              restaurants: created.restaurants.map(credential),
              customers: created.customers.map(credential),
            };
          },
          evalHook,
        ),
    );
  };
