import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { withErrors } from '../../api_models/common.js';
import { HealthResponse } from '../../api_models/health.js';
import type { Flow } from '../../common_enums/flow.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { AppState } from './app.js';

const READY_TIMEOUT_MS = 1000;

function timeout(ms: number): Promise<never> {
  const { promise, reject } = Promise.withResolvers<never>();
  setTimeout(() => reject(new Error('timed out')), ms).unref();
  return promise;
}

export const server =
  (state: AppState): FastifyPluginAsyncTypebox =>
  async (app) => {
    const probe = { config: { rateLimit: false as const } };
    const tags = ['health'];

    app.get(
      '/livez',
      {
        ...probe,
        schema: {
          tags,
          operationId: 'HealthLive' satisfies Flow,
          security: [],
          summary: 'Process is up',
          response: { 200: HealthResponse },
        },
      },
      async () => ({
        status: 'ok' as const,
      }),
    );

    app.get(
      '/readyz',
      {
        ...probe,
        schema: {
          tags,
          operationId: 'HealthReady' satisfies Flow,
          security: [],
          summary: 'Postgres and Redis are reachable',
          response: withErrors({ 200: HealthResponse }, ['SERVICE_UNAVAILABLE']),
        },
      },
      async () => {
        await Promise.race([Promise.all([state.store.ping(), state.redis.ping()]), timeout(READY_TIMEOUT_MS)]).catch(
          () => {
            throw new ApiErrorResponse('SERVICE_UNAVAILABLE', 'A dependency is unavailable', []);
          },
        );
        return { status: 'ok' as const };
      },
    );
  };
