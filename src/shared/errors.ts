import { Type, type Static } from 'typebox';

export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  INVALID_SIGNATURE: 401,
  SIGNATURE_EXPIRED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  OFFER_NOT_FOUND: 404,
  EMAIL_TAKEN: 409,
  ILLEGAL_TRANSITION: 409,
  NO_RIDER_ASSIGNED: 409,
  OFFER_NOT_AVAILABLE: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  IDEMPOTENCY_KEY_REUSED: 422,
  RATE_LIMITED: 429,
  TOO_MANY_STREAMS: 429,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError<C extends ErrorCode = ErrorCode> extends Error {
  readonly statusCode: (typeof ERROR_STATUS)[C];

  constructor(
    readonly code: C,
    message: string,
    readonly details: readonly unknown[] = [],
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = ERROR_STATUS[code];
  }
}

export const ErrorSchema = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Array(Type.Unknown()),
    request_id: Type.String(),
    retryable: Type.Boolean(),
  }),
});
export type ErrorBody = Static<typeof ErrorSchema>;

const RETRYABLE: ReadonlySet<number> = new Set([429, 500, 503]);

export function errorBody(error: AppError, requestId: string): ErrorBody {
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
