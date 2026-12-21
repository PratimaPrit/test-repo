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

// The one error type core and services throw. Its HTTP status is derived from the code, never passed in.
export class ApiErrorResponse<C extends ErrorCode = ErrorCode> extends Error {
  readonly statusCode: (typeof ERROR_STATUS)[C];

  constructor(
    readonly code: C,
    message: string,
    readonly details: readonly unknown[] = [],
  ) {
    super(message);
    this.name = 'ApiErrorResponse';
    this.statusCode = ERROR_STATUS[code];
  }
}
