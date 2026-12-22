import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ApiErrorResponse } from '../domain_models/errors/api_error_response.js';
import * as admin from './routes/admin.js';
import type { AppState } from './routes/app.js';
import * as dispatch from './routes/dispatch.js';
import * as evalHooks from './routes/eval.js';
import * as health from './routes/health.js';
import * as orders from './routes/orders.js';
import * as payments from './routes/payments.js';
import * as riders from './routes/riders.js';
import * as support from './routes/support.js';
import * as tracking from './routes/tracking.js';
import * as user from './routes/user.js';
import { registerErrorHandlers } from './services/api.js';
import { parseJwtPayload } from './services/authentication.js';
import { generateId } from '../common_utils/id_type.js';

const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));
const REQUEST_ID = /^[\w-]{1,64}$/;

export async function mkApp(state: AppState): Promise<FastifyInstance> {
  const { conf } = state;
  const app = Fastify({
    loggerInstance: state.log,
    bodyLimit: 102_400,
    trustProxy: conf.TRUST_PROXY,
    genReqId: (request) => {
      const inbound = request.headers['x-request-id'];
      return typeof inbound === 'string' && REQUEST_ID.test(inbound) ? inbound : generateId('req');
    },
  });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  registerErrorHandlers(app);

  // One bucket per authenticated user. Anything else shares its client address's bucket, so sending a
  // different made-up token on every request does not buy a fresh budget.
  const principalKey = (request: FastifyRequest) => {
    try {
      return `user:${parseJwtPayload(request, state).sub}`;
    } catch {
      return request.ip;
    }
  };

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:'], styleSrc: ["'self'", "'unsafe-inline'"] },
    },
  });
  if (conf.CORS_ORIGINS !== undefined) {
    await app.register(cors, {
      origin: conf.CORS_ORIGINS.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    });
  }

  if (conf.RATE_LIMIT_ENABLED) {
    await app.register(rateLimit, {
      global: true,
      max: conf.RATE_LIMIT_MAX,
      timeWindow: '1 minute',
      // the plugin runs its own Lua script, so it takes the driver rather than the typed command set
      redis: state.redis.pool,
      nameSpace: state.redis.addPrefix('rl:'),
      // fail open: a Redis outage must not take the API down with it
      skipOnError: true,
      keyGenerator: principalKey,
      errorResponseBuilder: (_request, context) =>
        new ApiErrorResponse('RATE_LIMITED', `Rate limit exceeded, retry in ${context.after}`, []),
    });
  }

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0' },
      // relative: the API is served from wherever this document was fetched
      servers: [{ url: '/' }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });

  await app.register(health.server(state));
  await app.register(user.server(state));
  await app.register(orders.server(state));
  await app.register(payments.webhookServer(state));
  await app.register(riders.server(state));
  await app.register(dispatch.server(state));
  await app.register(tracking.server(state));
  await app.register(support.server(state));
  await app.register(admin.server(state));
  // test hooks: the routes do not exist at all unless their flag is on
  if (conf.MOCK_PAYMENTS_ENABLED) await app.register(payments.mockServer(state));
  if (conf.EVAL_HOOKS_ENABLED) {
    app.log.warn('EVAL_HOOKS_ENABLED is on: /api/eval/actors mints users and tokens without authentication');
    await app.register(evalHooks.server(state));
  }

  await app.register(fastifyStatic, { root: PUBLIC_DIR });
  return app;
}
