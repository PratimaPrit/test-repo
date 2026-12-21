# Security

The rules the implementation holds, and where each one is enforced.

1. Every `/api` route except `auth/register`, `auth/login`, `payments/webhook` and `eval/actors` authenticates through an auth type passed to `serverWrap` (`src/router/services/authentication.ts`). The JWT is verified with `fast-jwt` (`src/router/services/jwt.ts`): the algorithm is pinned to HS256, `iss`/`aud` are checked, and the token is read from the `Authorization` header only.
2. Route-level permission comes from the role matrix in `src/router/services/authorization/roles.ts`. Object-level ownership of every id in a path is decided in core against the object: order party check, offer `rider_id` match; `JWTAuthRiderFromRoute` ties `/api/riders/:id` to the caller.
3. Webhook: the signature is verified on the raw bytes before parsing or any database access; constant-time comparison; 300 s tolerance; event-id dedupe.
4. All queries go through the Drizzle query builder with bound parameters; `sql.raw` is never used with request data.
5. Secrets come only from the environment and are held in memory as `Secret` values (`src/masking/secret.ts`): printing, logging or serializing the settings shows a mask, and code must call `expose()` at the point of use. Boot fails on a short `JWT_SECRET`; `Authorization`, `X-Signature` and `X-Eval-Token` headers are redacted from logs; error responses never contain stacks or SQL.
6. The eval and mock-payment routes do not exist unless their flags are on.
7. LLM: the model only chooses which read-only lookups to run; no text it writes is ever returned, so it cannot invent a status, go off-topic or leak its instructions. Tools are scoped to the caller, model-supplied ids are re-authorized, the question length is capped and a per-user rate limit applies. The system prompt holds no secret.
8. Bounded input everywhere: body limits, array and string maxima, coordinate ranges, stream caps.
9. The container image runs as the non-root user `node`.

Also: passwords are hashed with scrypt and compared in constant time; helmet
sets a CSP of `default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'`;
CORS is off unless `CORS_ORIGINS` lists origins; the demo page sends the token
in a header through `fetch()` and never in a URL.

