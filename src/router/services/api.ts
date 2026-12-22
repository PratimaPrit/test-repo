import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import type { ErrorResponse } from '../../api_models/errors.js';
import type { Flow } from '../../common_enums/flow.js';
import { ApiErrorResponse, type ErrorCode } from '../../domain_models/errors/api_error_response.js';
import { RedisError } from '../../redis_interface/index.js';
import type { AppState } from '../routes/app.js';
import type { AuthenticateAndFetch } from './authentication.js';

declare module 'fastify' {
  interface FastifyRequest {
    flow?: Flow;
  }
}

// Every authenticated operation goes through here: name the flow, prove who is calling, then run core with that proof.
export async function serverWrap<T, R>(
  flow: Flow,
  state: AppState,
  request: FastifyRequest,
  func: (state: AppState, auth: T) => Promise<R> | R,
  apiAuth: AuthenticateAndFetch<T>,
): Promise<R> {
  request.flow = flow;
  const auth = await apiAuth.authenticateAndFetch(request, state);
  return func(state, auth);
}

const RETRYABLE: ReadonlySet<number> = new Set([429, 500, 503]);

function errorBody(error: ApiErrorResponse, requestId: string): ErrorResponse {
  return {
    error: {
      code: error.code,
      message: error.message,
      details: [...error.details],
      request_id: requestId,
      retryable: RETRYABLE.has(error.statusCode),
    },
  };
}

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

// Postgres connection loss and lock timeouts: the request is safe to retry, so they are 503 rather than 500
const UNAVAILABLE_STATE = /^(08|53|57P|55P03|40P01|ECONN|ETIMEDOUT|EPIPE)/;
// a Redis failure that is a bug in our own payloads, not an outage
const REDIS_BUG_KINDS: ReadonlySet<string> = new Set([
  'JsonSerializationFailed',
  'JsonDeserializationFailed',
  'InvalidConfiguration',
]);

function isUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  } else if (err instanceof RedisError) {
    return !REDIS_BUG_KINDS.has(err.kind);
  } else {
    const { code } = err as NodeJS.ErrnoException;
    return (typeof code === 'string' && UNAVAILABLE_STATE.test(code)) || isUnavailable(err.cause);
  }
}

function toApiError(err: FastifyError | ApiErrorResponse): ApiErrorResponse {
  const code =
    err instanceof ApiErrorResponse || err.statusCode === undefined ? undefined : FRAMEWORK_CODES[err.statusCode];
  if (err instanceof ApiErrorResponse) {
    return err;
  } else if (err.validation !== undefined && err.validationContext !== undefined) {
    const context = err.validationContext;
    const details = err.validation.map((issue) => ({
      path: `${context}${issue.instancePath}`,
      message: issue.message,
    }));
    return new ApiErrorResponse('VALIDATION_ERROR', 'Request validation failed', details);
  } else if (code) {
    return new ApiErrorResponse(code, err.message, []);
  } else if (isUnavailable(err)) {
    return new ApiErrorResponse('SERVICE_UNAVAILABLE', 'A dependency is unavailable, retry shortly', []);
  } else {
    return new ApiErrorResponse('INTERNAL_ERROR', 'Internal server error', []);
  }
}

// The only two places a non-2xx body is produced, so every error has the same envelope.
export function registerErrorHandlers(app: FastifyInstance): void {
  app.decorateRequest('flow');
  app.setErrorHandler<FastifyError | ApiErrorResponse>((err, request, reply) => {
    const error = toApiError(err);
    if (error.statusCode >= 500) request.log.error({ err, flow: request.flow }, 'request_failed');
    return reply.code(error.statusCode).send(errorBody(error, request.id));
  });
  app.setNotFoundHandler((request, reply) => {
    const error = new ApiErrorResponse(
      'NOT_FOUND',
      `Route ${request.method} ${request.url.split('?')[0]} not found`,
      [],
    );
    return reply.code(error.statusCode).send(errorBody(error, request.id));
  });
}
