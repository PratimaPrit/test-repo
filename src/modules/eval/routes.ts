import { timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { Deps } from '../../container.js';
import type { UserActor } from '../../shared/actor.js';
import { AppError } from '../../shared/errors.js';
import { withErrors } from '../../shared/http.js';
import { DEFAULT_RIDER_CAPACITY } from '../auth/service.js';
import { ActorsBody, ActorsResponse } from './schemas.js';
import { createActors } from './service.js';

const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 };

const sameToken = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export const evalRoutes =
  (deps: Deps): FastifyPluginAsyncTypebox =>
  async (app) => {
    const { EVAL_HOOK_TOKEN: hookToken } = deps.config;
    const credential = (actor: UserActor) => ({ id: actor.id, token: app.issueToken(actor) });

    app.post(
      '/api/eval/actors',
      {
        config: { rateLimit: { max: 30 } },
        schema: {
          tags: ['eval'],
          summary: 'Test hook: create actors and return their tokens',
          body: ActorsBody,
          response: withErrors({ 200: ActorsResponse }),
        },
      },
      async (request) => {
        const given = request.headers['x-eval-token'];
        if (hookToken !== undefined && !(typeof given === 'string' && sameToken(given, hookToken))) {
          throw new AppError('UNAUTHENTICATED', 'A valid X-Eval-Token header is required');
        }
        const { body } = request;
        const riderCapacity = body.rider_capacity ?? DEFAULT_RIDER_CAPACITY;
        const created = await createActors(deps, {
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
    );
  };
