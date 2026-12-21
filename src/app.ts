import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import type { Deps } from './container.js';
import { adminRoutes } from './modules/admin/routes.js';
import { authPlugin } from './modules/auth/plugin.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { mockPaymentRoutes, webhookRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { AppError, errorBody, type ErrorCode } from './shared/errors.js';
import { withErrors } from './shared/http.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
const REQUEST_ID = /^[\w-]{1,64}$/;
const READY_TIMEOUT_MS = 1000;

const FRAMEWORK_CODES: Partial<Record<number, ErrorCode>> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

// connection loss and lock timeouts: the request is safe to retry, so they are 503 rather than 500
const UNAVAILABLE_STATE = /^(08|53|57P|55P03|40P01|ECONN|ETIMEDOUT|EPIPE)/;

function isUnavailable(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    const { code } = e as NodeJS.ErrnoException;
    if (typeof code === 'string' && UNAVAILABLE_STATE.test(code)) return true;
    // ioredis rejects commands immediately while disconnected (enableOfflineQueue: false)
    if (e.message.includes('enableOfflineQueue')) return true;
  }
  return false;
}

function toAppError(err: FastifyError | AppError): AppError {
  if (err instanceof AppError) return err;
  if (err.validation) {
    const details = err.validation.map((issue) => ({
      path: `${err.validationContext ?? 'body'}${issue.instancePath ?? ''}`,
      message: issue.message ?? 'is invalid',
    }));
    return new AppError('VALIDATION_ERROR', 'Request validation failed', details);
  }
  const code = err.statusCode === undefined ? undefined : FRAMEWORK_CODES[err.statusCode];
  if (code) return new AppError(code, err.message);
  if (isUnavailable(err)) return new AppError('SERVICE_UNAVAILABLE', 'A dependency is unavailable, retry shortly');
  return new AppError('INTERNAL_ERROR', 'Internal server error');
}

function timeout(ms: number): Promise<never> {
  const { promise, reject } = Promise.withResolvers<never>();
  setTimeout(() => reject(new Error('timed out')), ms).unref();
  return promise;
}

// One bucket per token, or per client address when the caller is anonymous.
const principalKey = (request: FastifyRequest) => {
  const { authorization } = request.headers;
  return authorization ? createHash('sha256').update(authorization).digest('hex').slice(0, 32) : request.ip;
};

export async function buildApp(deps: Deps): Promise<FastifyInstance> {
  const { config } = deps;
  const app = Fastify({
    loggerInstance: deps.log,
    bodyLimit: 102_400,
    trustProxy: config.TRUST_PROXY,
    genReqId: (request) => {
      const inbound = request.headers['x-request-id'];
      return typeof inbound === 'string' && REQUEST_ID.test(inbound) ? inbound : randomUUID();
    },
  });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // The only two places a non-2xx body is produced, so every error has the same envelope.
  app.setErrorHandler<FastifyError | AppError>((err, request, reply) => {
    const error = toAppError(err);
    if (error.statusCode >= 500) request.log.error({ err }, 'request_failed');
    return reply.code(error.statusCode).send(errorBody(error, request.id));
  });
  app.setNotFoundHandler((request, reply) => {
    const error = new AppError('NOT_FOUND', `Route ${request.method} ${request.url.split('?')[0]} not found`);
    return reply.code(error.statusCode).send(errorBody(error, request.id));
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", 'data:'], styleSrc: ["'self'", "'unsafe-inline'"] },
    },
  });
  const origins = config.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length > 0) await app.register(cors, { origin: origins });

  if (config.RATE_LIMIT_ENABLED) {
    await app.register(rateLimit, {
      global: true,
      max: config.RATE_LIMIT_MAX,
      timeWindow: '1 minute',
      redis: deps.redis,
      nameSpace: 'tomato:rl:',
      // fail open: a Redis outage must not take the API down with it
      skipOnError: true,
      keyGenerator: principalKey,
      errorResponseBuilder: (_request, context) => new AppError('RATE_LIMITED', `Rate limit exceeded, retry in ${context.after}`),
    });
  }

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });
  await app.register(authPlugin, { config });

  const Health = Type.Object({ status: Type.Literal('ok') });
  const probe = { config: { rateLimit: false as const } };
  app.get('/livez', { ...probe, schema: { tags: ['health'], summary: 'Process is up', response: { 200: Health } } }, async () => ({
    status: 'ok' as const,
  }));
  app.get(
    '/readyz',
    { ...probe, schema: { tags: ['health'], summary: 'Postgres and Redis are reachable', response: withErrors({ 200: Health }) } },
    async () => {
      await Promise.race([Promise.all([deps.db.ping(), deps.redis.ping()]), timeout(READY_TIMEOUT_MS)]).catch(() => {
        throw new AppError('SERVICE_UNAVAILABLE', 'A dependency is unavailable');
      });
      return { status: 'ok' as const };
    },
  );

  await app.register(authRoutes(deps));
  await app.register(orderRoutes(deps));
  await app.register(webhookRoutes(deps));
  await app.register(riderRoutes(deps));
  await app.register(dispatchRoutes(deps));
  await app.register(trackingRoutes(deps));
  await app.register(supportRoutes(deps));
  await app.register(adminRoutes(deps));
  // test hooks: the routes do not exist at all unless their flag is on
  if (config.MOCK_PAYMENTS_ENABLED) await app.register(mockPaymentRoutes(deps));
  if (config.EVAL_HOOKS_ENABLED) {
    app.log.warn('EVAL_HOOKS_ENABLED is on: /api/eval/actors mints users and tokens without authentication');
    await app.register(evalRoutes(deps));
  }

  await app.register(fastifyStatic, { root: PUBLIC_DIR });
  return app;
}
