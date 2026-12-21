import { ERROR_STATUS, type ErrorCode } from '../../api_models/errors.js';

export type { ErrorCode };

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
