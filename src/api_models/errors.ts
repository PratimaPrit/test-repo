import { Type, type Static } from 'typebox';

export const ErrorResponse = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    details: Type.Array(Type.Unknown()),
    request_id: Type.String(),
    retryable: Type.Boolean(),
  }),
});
export type ErrorResponse = Static<typeof ErrorResponse>;
