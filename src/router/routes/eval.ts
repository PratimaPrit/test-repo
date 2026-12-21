import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { withErrors } from '../../api_models/common.js';
import { EvalActorsRequest, EvalActorsResponse } from '../../api_models/eval.js';
import type { Role } from '../../common_enums/enums.js';
import type { Flow } from '../../common_enums/flow.js';
import type { UserId } from '../../common_utils/id_type.js';

import { createActors } from '../core/eval.js';
import { DEFAULT_RIDER_CAPACITY } from '../core/user.js';
import { serverWrap } from '../services/api.js';
import { EvalHookAuth } from '../services/authentication.js';
import type { AppState } from './app.js';

const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 };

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
          operationId: 'EvalActorsCreate' satisfies Flow, security: [], summary: 'Test hook: create actors and return their tokens',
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
            const { body } = request;
            const riderCapacity = body.rider_capacity ?? DEFAULT_RIDER_CAPACITY;
            const created = await createActors(state, {
              riders: body.riders ?? 0,
              restaurants: body.restaurants ?? 0,
              customers: body.customers ?? 0,
              near: body.near ?? DEFAULT_NEAR,
              riderCapacity,
            });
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
