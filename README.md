# Tomato Live

Order dispatch and live tracking backend: order API, queue-driven asynchronous
dispatch, rider location ingestion, SSE live tracking with ETA, signed payment
webhook, LLM support endpoint, rate limiting, two-order batching and surge-aware
assignment.

Stack: Node 24 + TypeScript, Fastify 5, `fast-jwt` for tokens, Postgres via
Drizzle ORM, Redis via ioredis (GEO, pub/sub, BullMQ), Anthropic API.

Design rationale, scale estimates, trade-offs and failure modes:
[`docs/design/tomato-live.md`](docs/design/tomato-live.md).

## Architecture

```mermaid
flowchart LR
  CL["Client: customer, restaurant, rider, payment provider"]
  API["API (Fastify)"]
  PG[("Postgres + outbox table")]
  RELAY["Outbox relay"]
  Q[["BullMQ queue: dispatch"]]
  DW["Dispatch worker"]
  GEO[("Redis GEO: rider positions")]
  PS(("Redis pub/sub"))
  HUB["SSE hub"]
  SW["Sweeper"]

  CL -->|"HTTP JSON"| API
  API -->|"state change + outbox row in one transaction"| PG
  API -->|"location ping"| GEO
  PG --> RELAY
  RELAY -->|"dispatch, offer-expire jobs"| Q
  RELAY -->|"order:<id>"| PS
  Q --> DW
  DW -->|"nearby riders"| GEO
  DW -->|"reserve slot, insert offer"| PG
  SW -->|"expired offers, waiting orders"| PG
  SW --> Q
  GEO -->|"rider:<id>:loc"| PS
  PS --> HUB
  HUB -->|"SSE"| CL
```

- Postgres is the source of truth. The two assignment invariants are database constraints: a CHECK on `riders` (`active_count + reserved_count <= capacity`) and partial unique indexes on `offers` (one `PENDING`, one `ACCEPTED` per order).
- Every queue job and pub/sub message is first a row in `outbox`, written in the same transaction as the state change (transactional outbox). The relay publishes at-least-once; every consumer is idempotent.
- A pending offer reserves one rider capacity slot (reserve, then confirm on accept or release on expiry).
- A sweeper reconciles: it expires overdue offers and re-enqueues `READY` orders that have no rider and no pending offer.
- Location pings touch only Redis. Freshness is checked when riders are read, so a rider silent for `RIDER_OFFLINE_AFTER_MS` is never offered an order.
- SSE events are notifications; the hub re-reads state from Postgres before emitting, so duplicates and reordering are harmless.
- `ROLE` selects what a process runs: `api` (HTTP), `worker` (outbox relay, BullMQ worker, sweepers) or `all`.

## Module map

`src/` has one folder per layer; file names are snake_case.

| Folder | Holds |
|---|---|
| `src/server.ts` | Process entry: settings → migrate → `AppState` → HTTP and/or worker role (`ROLE`), graceful shutdown. |
| `src/common_enums/` | `enums.ts`: every closed value set. `flow.ts`: the name of each API operation. |
| `src/common_types/` | `orders.ts`, `outbox.ts`: JSON column shapes shared by storage and domain models. |
| `src/common_utils/` | `geo.ts` (haversine, travel time), `loop.ts` (jittered non-overlapping timer), `id_type.ts` (typed ids and `generateId`). |
| `src/masking/` | `secret.ts`: `Secret<T>`, the wrapper that keeps credentials out of logs and JSON. |
| `src/api_models/` | TypeBox request/response contracts only: `common` `errors` `health` `user` `orders` `payments` `riders` `dispatch` `tracking` `support` `admin` `eval`. |
| `src/domain_models/` | Business types and their conversions to and from storage (`xFromStorage`, `xToStorageNew`): `actor` `user` `rider` `order` `offer` `payment_event` `order_event` `outbox`; `errors/api_error_response.ts` (`ApiErrorResponse`, `ERROR_STATUS`). |
| `src/drizzle_models/` | `lib.ts`; `schema/<table>.ts`: one `pgTable` with its row and `New` types and partial-index predicates; `query/<table>.ts`: every query on that table. Rows in, rows out. |
| `src/storage_impl/` | The storage interface core calls; returns domain models. `database/store.ts` (`Store`: pool, `transaction`, `migrate`), `utils.ts`, one file per table, `redis/rider_locations.ts`, `redis/pub_sub.ts`. |
| `src/redis_interface/` | `index.ts` (`RedisConnectionPool`, `SubscriberClient`), `commands.ts` (typed commands, `RedisPipeline`), `types.ts`, `errors.ts` (`RedisError`), `constant.ts`. |
| `src/scheduler/` | `queue.ts` (BullMQ producer), `consumer.ts` (BullMQ worker). |
| `src/drainer/` | `relay.ts`: transactional outbox → queue and pub/sub. |
| `src/router/lib.ts`, `workflows.ts` | `mkApp(state)`: Fastify instance, plugins, route registration. `startWorkerRole(state)`: relay, consumer, sweepers. |
| `src/router/configs/` | `settings.ts`: env parsed with a TypeBox schema; throws at boot on an invalid value. |
| `src/router/routes/` | `app.ts` (`AppState`, `buildAppState` = composition root) and one file per resource, each exporting `server(state)`: `health` `user` `orders` `payments` `riders` `dispatch` `tracking` `support` `admin` `eval`. |
| `src/router/core/` | Business rules, owns transactions: `user` `orders` `payments` `riders` `dispatch` `support` `admin` `eval`, plus `orders/state_machine`, `dispatch/{scoring,surge}`, `tracking/{hub,eta}`, `support/{tools,llm,rules,delay}`. |
| `src/router/services/` | `api.ts` (`serverWrap`, error envelope), `authentication.ts` (auth types), `authentication/webhook.ts` (sign, verify), `authorization.ts` + `authorization/{permissions,roles}.ts`, `jwt.ts`. |
| `src/router/types/` | `transformers.ts`: domain model → API response builders. |
| `src/router/utils/` | `password.ts` (scrypt). |
| `src/router/workflows/` | `dispatch.ts` (job → core), `sweeper.ts` (reconciliation loops). |

```
migrations/      0000_init.sql + meta/, generated by drizzle-kit from src/drizzle_models/schema; applied at boot
public/          index.html demo.js demo.css (demo page served at /)
scripts/         simulate.ts
test/            helpers.ts and 12 *.test.ts files
docs/design/     tomato-live.md
drizzle.config.ts  docker-compose.yml  tsconfig.json  tsconfig.check.json  vitest.config.ts  .env.example
```

### Conventions

- Layer direction: `routes` → `services` (`serverWrap` + an auth type) → `core` → `storage_impl` → `drizzle_models`. Routes never touch storage; core never imports `drizzle_models/query` or a row type and never touches `request`/`reply`.
- Three model layers that never mix: `api_models` (wire contract), `domain_models` (what core works with), `drizzle_models` (rows). `storage_impl` converts rows to domain models with the `xFromStorage` / `xToStorageNew` functions; `src/router/types/transformers.ts` converts domain models to API responses.
- Auth: every route calls `serverWrap(flow, state, request, func, authType)`. The auth type (`NoAuth`, `JWTAuth(permission)`, `JWTAuthRiderFromRoute(permission)`, `EvalHookAuth`) authenticates and returns typed auth data that is handed to core.
- Permissions: `JWTAuth` checks the permission against the role matrix in `src/router/services/authorization/roles.ts`; the type `RolesWith<P>` narrows the caller's role from the permission, so core receives e.g. `UserActor<'customer'>` without a cast. Ownership of an object is decided in core.
- Redis: application code uses only the typed commands of `RedisConnectionPool` (key prefix `tomato:` added inside); every failure is a `RedisError` with a `kind`. The raw ioredis client is handed only to the rate-limit plugin and BullMQ.
- No hand-written SQL query strings: the Drizzle builder is used only in `src/drizzle_models/query/`. `sql` fragments appear only for expressions (`now()`, counter arithmetic, index predicates, the health check, the advisory lock), never with interpolated request data.
- Type system first, few runtime checks: enum columns are `text` typed with `$type<Union>()` from `src/common_enums/enums.ts`; closed sets are validated once at the HTTP boundary by TypeBox (`literalUnion` = `Type.Enum`); there is no read-side enum check. Discriminated unions and exhaustive switches carry the rules.
- No column has a database default: the `New` types make a forgotten column a compile error and NOT NULL makes it a runtime one. Timestamps come from the database clock.
- Jobs and events leave a transaction only through `insertOutbox` (`src/storage_impl/outbox.ts`). Lock order: order → offer → rider.
- Every folder has an `AGENTS.md` describing its files and invariants; comments are sparse.

## Local run

Requirements: Node 24, Docker.

```sh
cp .env.example .env     # set JWT_SECRET (>= 32 chars), WEBHOOK_SECRET and ANTHROPIC_API_KEY
npm ci
npm run infra            # postgres:16 on host port 54329, redis:7 on host port 63799
npm run dev              # tsx watch src/server.ts; loads .env when present
```

The default `PORT` is 8080; override it in `.env` if that port is occupied.
Migrations are applied at boot by Drizzle's migrator under
`pg_advisory_lock(727274)`. After changing a file in `src/drizzle_models/schema/`, run
`npm run db:generate -- <name>` to generate the next SQL file under
`migrations/`; generated files are never edited by hand.

- API docs (OpenAPI UI): `http://localhost:8080/docs`
- Demo page: `http://localhost:8080/` ("Run demo" needs `EVAL_HOOKS_ENABLED=true` and `MOCK_PAYMENTS_ENABLED=true`)

Scripts (`package.json`):

| Script | Runs |
|---|---|
| `npm run dev` | `tsx watch --env-file-if-exists=.env src/server.ts` |
| `npm run build` | `tsc -p tsconfig.json` (emits `dist/`) |
| `npm start` | `node dist/server.js` (reads the process environment only) |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.check.json` |
| `npm test` | `vitest run` |
| `npm run simulate` | `tsx --env-file-if-exists=.env scripts/simulate.ts` |
| `npm run infra` | `docker compose up -d postgres redis` |
| `npm run db:generate -- <name>` | `drizzle-kit generate --name <name>` |

## Configuration

Parsed once at boot by a TypeBox schema in `src/router/configs/settings.ts`; an invalid value
stops the process with a message that names the key, never the value. An empty
value counts as unset.

| Key | Default | Rule |
|---|---|---|
| `PORT` / `HOST` | `8080` / `::` | |
| `DATABASE_URL`, `REDIS_URL` | required | |
| `JWT_SECRET` | required | at least 32 chars, else boot fails |
| `WEBHOOK_SECRET` | required | |
| `WEBHOOK_TOLERANCE_S` | `300` | |
| `WEBHOOK_DUPLICATE_STATUS` | `200` | answer to an already-processed event id: `200` (acknowledge) or `409` (refuse); nothing else is accepted |
| `EVAL_HOOKS_ENABLED` | `false` | registers `/api/eval/*` |
| `EVAL_HOOK_TOKEN` | unset | if set, `/api/eval/*` requires header `X-Eval-Token` |
| `MOCK_PAYMENTS_ENABLED` | `false` | registers the mock payment route |
| `ANTHROPIC_API_KEY` | required | the support assistant's model key; the app does not start without it. A key the provider rejects makes `/api/support/ask` answer 503 |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | a model this key cannot use makes `/api/support/ask` answer 503 |
| `LLM_TIMEOUT_MS` | `8000` | one deadline for a whole support answer from the model, across all its tool rounds; after it the rules answer is returned |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | both set: upsert one admin user at boot; password at least 10 chars |
| `ROLE` | `all` | `api`, `worker` or `all` |
| `OFFER_TTL_MS` | `30000` | |
| `RIDER_OFFLINE_AFTER_MS` | `60000` | |
| `DISPATCH_RADIUS_M` / `DISPATCH_MAX_RADIUS_M` | `5000` / `20000` | |
| `DISPATCH_SWEEP_MS` | `2000` | |
| `DISPATCH_CONCURRENCY` | `20` | |
| `TRACK_STREAMS_PER_USER` | `100` | concurrent tracking streams one user may hold |
| `TRACK_REFRESH_MS` | `15000` | how often an open tracking stream gets a fresh ETA frame and is checked against the database |
| `RATE_LIMIT_ENABLED` / `RATE_LIMIT_MAX` | `true` / `1200` | per principal per minute |
| `CORS_ORIGINS` | empty | comma list; empty registers no CORS plugin |
| `TRUST_PROXY` | `false` | `true` on Railway |
| `PG_POOL_MAX` | `20` | |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |

## HTTP contract

### Request conventions

- JSON request and response bodies; request body limit 100 KB (webhook 64 KB). A larger body is 413 `PAYLOAD_TOO_LARGE`; a body with an unsupported content type is 415 `UNSUPPORTED_MEDIA_TYPE`.
- Unknown body fields are ignored. Closed value sets (`role`, `status`) are validated at this boundary.
- Auth: `Authorization: Bearer <token>` header only. Tokens are never accepted from a query string. Tokens are HS256 JWTs valid for 24 h with claims `{sub, role, iss: "tomato-live", aud: "tomato-api"}`.
- Roles: `customer`, `restaurant`, `rider`, `admin`. An admin is created only from `ADMIN_EMAIL`/`ADMIN_PASSWORD` at boot.
- Authentication runs before the body is parsed or validated, so a request without valid credentials is always answered 401, whatever its body. The rate limiter runs first, so rejected requests still count against the caller's budget. The webhook verifies its signature on the raw bytes before parsing.
- Ids are prefixed strings that say what they name: `customer_…`, `restaurant_…`, `rider_…`, `admin_…`, `order_…`, `offer_…`, `batch_…`, `evt_…` (mock payment events) and `req_…` (request ids), each followed by 20 random letters and digits, for example `order_p3Ke9TaX6vNw0JrB5hUo`. Treat them as opaque and case-sensitive.
- An id sent to the API is checked for shape only: 1..64 characters from letters, digits, `_` and `-`. Any such id that matches nothing is 404, not 400, whether it is one of ours, a UUID or a plain word; other characters or a longer value are 400 `VALIDATION_ERROR`.
- An inbound `x-request-id` matching `^[\w-]{1,64}$` is reused, otherwise one is generated; it is echoed in the response header and in every error.
- Timestamps are ISO 8601 UTC. `total` is a JSON number.

### Error envelope

Every non-2xx response has this shape and no other:

```json
{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": [], "request_id": "...", "retryable": false}}
```

`retryable` is true only for 429, 503 and 500. Validation errors carry
`details: [{path, message}]`.

| Status | Codes |
|---|---|
| 400 | `VALIDATION_ERROR` |
| 401 | `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `INVALID_SIGNATURE`, `SIGNATURE_EXPIRED` |
| 402 | `PAYMENT_REQUIRED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND`, `ORDER_NOT_FOUND`, `OFFER_NOT_FOUND` |
| 409 | `DUPLICATE_EVENT`, `EMAIL_TAKEN`, `ILLEGAL_TRANSITION`, `NO_RIDER_ASSIGNED`, `OFFER_NOT_AVAILABLE` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 422 | `IDEMPOTENCY_KEY_REUSED` |
| 429 | `RATE_LIMITED`, `TOO_MANY_STREAMS` |
| 500 | `INTERNAL_ERROR` |
| 503 | `SERVICE_UNAVAILABLE` |

The status of a code is fixed by the `ERROR_STATUS` table in
`src/domain_models/errors/api_error_response.ts`. A lost database or Redis connection and a lock timeout
are 503, not 500.

### Route summary

| Method | Path | Auth |
|---|---|---|
| GET | `/livez` | none |
| GET | `/readyz` | none |
| GET | `/docs` | none (OpenAPI UI) |
| GET | `/` | none (demo page) |
| POST | `/api/auth/register` | none |
| POST | `/api/auth/login` | none |
| GET | `/api/auth/me` | any role |
| POST | `/api/orders` | customer |
| GET | `/api/orders/:id` | order party or admin |
| POST | `/api/orders/:id/status` | order party or admin (per transition) |
| GET | `/api/orders/:id/track` | order party or admin (SSE) |
| POST | `/api/payments/webhook` | `X-Signature` |
| POST | `/api/payments/mock/:orderId/pay` | owning customer or admin; flag `MOCK_PAYMENTS_ENABLED` |
| POST | `/api/riders/:id/location` | that rider or admin |
| GET | `/api/riders/:id` | that rider or admin |
| GET | `/api/riders/:id/route` | that rider or admin |
| GET | `/api/riders/:id/offers` | that rider or admin |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider or admin |
| GET | `/api/surge` | any role |
| POST | `/api/support/ask` | customer, admin |
| GET | `/api/admin/delays` | admin |
| GET | `/api/admin/stats` | admin |
| POST | `/api/eval/actors` | none (optional `X-Eval-Token`); flag `EVAL_HOOKS_ENABLED` |

"Order party" means the owning customer, the owning restaurant or the assigned
rider. For `GET /api/orders/:id` and the track stream, a rider holding a
`PENDING` offer for the order also counts. To anyone else the order does not
exist: they get 404 `ORDER_NOT_FOUND`, the same as for an unknown id.

### Health

- `GET /livez` → 200 `{"status": "ok"}`. Process only.
- `GET /readyz` → 200 `{"status": "ok"}` when Postgres and Redis both answer within 1 s, else 503 `SERVICE_UNAVAILABLE` in the error envelope.

Both are exempt from auth and rate limiting.

### Auth

`POST /api/auth/register`. The body is one of three variants, selected by `role`:

```json
{"role": "customer", "name": "Asha", "email": "asha@example.com", "password": "at-least-10-chars", "lat": 12.97, "lng": 77.59}
{"role": "restaurant", "name": "Dosa Corner", "email": "dosa@example.com", "password": "at-least-10-chars", "lat": 12.97, "lng": 77.59}
{"role": "rider", "name": "Ravi", "email": "ravi@example.com", "password": "at-least-10-chars", "capacity": 2}
```

- Common fields: `name` 1..80 chars, `email` 3..254 chars containing `@` (stored lower-cased), `password` 10..128 chars.
- `customer`: `lat`/`lng` optional (the default dropoff). `restaurant`: `lat`/`lng` required (the pickup point). `rider`: `capacity` optional, 1..10 (default 2); a rider has no stored location.
- There is no `admin` variant, so `role: "admin"` (or any other value) is 400.
- 201 `{"token": "...", "user": {"id", "role", "name", "email"}}`.
- Errors: 400 `VALIDATION_ERROR`, 409 `EMAIL_TAKEN`. Limited to 10 requests per minute per IP.

`POST /api/auth/login` `{"email", "password"}` → 200 `{"token", "user"}`.
Errors: 400 `VALIDATION_ERROR`, 401 `INVALID_CREDENTIALS` (same response for unknown email and wrong password). 10 requests per minute per IP.

`GET /api/auth/me` → 200 `{"user": {"id", "role", "name", "email"}}`. Errors: 401 `UNAUTHENTICATED` (also when the account no longer exists).

### Orders

Order object (returned by every order route):

```json
{"id": "…", "status": "PLACED", "total": 250, "customer_id": "…", "restaurant_id": "…", "rider_id": null,
 "items": [{"name": "Masala dosa", "quantity": 2, "price": 125}], "payment_status": "pending",
 "pickup": {"lat": 12.97, "lng": 77.59}, "dropoff": {"lat": 12.98, "lng": 77.6},
 "batch_id": null, "eta_seconds": 1123, "eta_at": "…", "promised_at": "…",
 "created_at": "…", "paid_at": null, "accepted_at": null, "ready_at": null, "assigned_at": null,
 "picked_up_at": null, "delivered_at": null, "cancelled_at": null, "cancel_reason": null, "updated_at": "…"}
```

`status`: `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`.
`payment_status`: `pending`, `paid`, `failed`, `refund_due` (money was received for an order that is cancelled).

`POST /api/orders` (customer). Header `Idempotency-Key` (1..255 chars) is required; a request without it is 400 `VALIDATION_ERROR` and creates nothing.

```json
{"restaurant_id": "…", "items": [{"name": "Masala dosa", "quantity": 2, "price": 125}],
 "total": 250, "dropoff": {"lat": 12.98, "lng": 77.6}}
```

- `items` optional, max 100; each `{name?: string ≤ 120, quantity?: int 1..100 (default 1), price?: number 0..100000 (default 0)}`. `total` optional, number 0..1000000000. At least one of non-empty `items` or `total` is required, else 400.
- `total` = sum of `price × quantity` when any item has a price, else body `total`, else 0.
- Pickup is the restaurant's stored location. `dropoff` defaults to the customer's stored location; neither present → 400.
- Accepted aliases: `restaurantId` → `restaurant_id`, item `qty` → `quantity`, `delivery_location` → `dropoff`.
- 201 order with `status: "PLACED"`.
- Replay with the same key and the same body → 201 with the existing order and header `Idempotent-Replayed: true`. Same key, different body → 422 `IDEMPOTENCY_KEY_REUSED`.
- Errors: 400 `VALIDATION_ERROR` (includes a missing or empty `Idempotency-Key`), 401 `UNAUTHENTICATED`, 403 `FORBIDDEN` (caller is not a customer), 404 `NOT_FOUND` (restaurant missing, not a restaurant, or without a location), 422 `IDEMPOTENCY_KEY_REUSED`.

`GET /api/orders/:id` → 200 order, with `eta_seconds`/`eta_at` computed at read
time. Errors: 404 `ORDER_NOT_FOUND` (unknown id, or the caller is not a party).

`POST /api/orders/:id/status` body `{"status": "READY", "reason": "optional, ≤ 200 chars"}`
(`status` is upper-cased before validation) → 200 order.

| Target | From | Who | Guard |
|---|---|---|---|
| `ACCEPTED` | `PLACED` | owning restaurant, admin | `payment_status = paid`, else 402 `PAYMENT_REQUIRED` |
| `READY` | `ACCEPTED` | owning restaurant, admin | |
| `PICKED_UP` | `READY` | assigned rider, admin | a rider is assigned, else 409 `NO_RIDER_ASSIGNED` |
| `DELIVERED` | `PICKED_UP` | assigned rider, admin | |
| `CANCELLED` | `PLACED`, `ACCEPTED` | owning customer, owning restaurant, admin | |
| `CANCELLED` | `READY` | owning restaurant, admin | |
| `CANCELLED` | `PICKED_UP` | admin | |

- Checks run in this order: order exists and the caller is a party (else 404 `ORDER_NOT_FOUND`) → the move is legal (else 409 `ILLEGAL_TRANSITION`, `details: [{from, to, allowed}]`) → the caller's role may make it (else 403) → guards.
- Repeating the current status is a retry and returns 200 with the order unchanged, but only while the order is still moving and only from a role that may make that move. Repeating `DELIVERED` or `CANCELLED` on a finished order is 409; a customer repeating `READY` is 403.
- A successful payment webhook moves `PLACED → ACCEPTED` automatically; a later restaurant `ACCEPTED` call is such a retry and returns 200.
- Cancelling an order that was paid for sets `payment_status` to `refund_due`.
- `READY` enqueues dispatch. Rider assignment does not change `status`; the order stays `READY` with `rider_id` set until `PICKED_UP`.
- Unknown status value → 400 `VALIDATION_ERROR`.

### Live tracking (SSE)

`GET /api/orders/:id/track` with the bearer header. Response headers:
`content-type: text/event-stream`, `cache-control: no-cache, no-transform`,
`x-accel-buffering: no`.

- The stream starts with `retry: 3000`, then frames `id: <n>\ndata: <json>\n\n`. There is no `event:` line, so a standard `EventSource` receives every frame in `onmessage`.
- The kind of frame is `type` inside the JSON: `snapshot` (always first), `status`, `assignment`, `location`, `route`, and `eta`, a refresh sent every `TRACK_REFRESH_MS` (15 s) so the ETA keeps updating while the order waits. It also keeps the connection alive.
- A stream does not depend on every notification arriving. On each refresh the server compares the orders it is streaming with the database (one query for all of them) and re-reads any that changed without a notification: the stream then gets the `status` or `assignment` frame it missed, and ends if the order is finished. A stream is therefore out of date for at most `TRACK_REFRESH_MS`.
- Every `data` object has the same shape and carries full current state.
- A rider's stream ends as soon as the order is no longer theirs to see (their offer expired or was withdrawn, or the order went to another rider); no frame about the other rider is sent to them.
- After the event for a terminal status (`DELIVERED`, `CANCELLED`) the server ends the stream. `DELIVERED` has `eta_seconds: 0`; `CANCELLED` has `eta_seconds: null`.
- A reconnect gets a fresh `snapshot`; there is no replay.
- Limits: `TRACK_STREAMS_PER_USER` (100) concurrent streams per user (429 `TOO_MANY_STREAMS`), 10000 per process (503 `SERVICE_UNAVAILABLE`).
- Errors before the stream opens use the JSON envelope: 401, 404 `ORDER_NOT_FOUND` (unknown id or not a party), 429, 503.

Example:

```
retry: 3000

id: 1
data: {"type":"snapshot","order_id":"…","status":"READY","rider_id":null,"rider_location":null,"eta_seconds":1040,"eta_minutes":18,"eta_at":"2026-12-21T12:40:28.000Z","ts":"2026-12-21T12:23:08.000Z"}

id: 2
data: {"type":"location","order_id":"…","status":"PICKED_UP","rider_id":"…","rider_location":{"lat":12.97,"lng":77.59},"eta_seconds":412,"eta_minutes":7,"eta_at":"2026-12-21T12:30:00.000Z","ts":"2026-12-21T12:23:08.000Z"}
```

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://localhost:8080/api/orders/$ORDER_ID/track"
```

### Payment webhook

`POST /api/payments/webhook`. No bearer auth; exempt from rate limiting.

Signature header:

```
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<t>." + raw body)>
```

The HMAC covers the exact bytes of the request body. Inside the webhook's own
route scope the body stays an unparsed Buffer; the signature is verified in
`preValidation`, then the bytes are parsed as JSON, then the schema is
validated, and only then is the database touched. `|now − t|` must be at most
`WEBHOOK_TOLERANCE_S` (300 s).

Body:

```json
{"id": "evt_123", "type": "payment.succeeded", "data": {"order_id": "…", "amount": 250}}
```

- `id` 1..255 chars (the dedupe key), `type` 1..100 chars, `data.order_id` an order id, `data.amount` number 0..1000000000.
- `payment.succeeded`: sets `payment_status = paid`, `paid_at`, and moves a `PLACED` order to `ACCEPTED`. For a `CANCELLED` order it is recorded but the order is never marked paid: `payment_status` becomes `refund_due` and the order stays cancelled.
- `payment.failed`: sets `payment_status = failed` when currently `pending`.
- Any other `type` is stored with no effect.
- 200 `{"received": true}`.
- An event id seen before has no second effect. By default it is acknowledged: 200 `{"received": true, "duplicate": true}`. With `WEBHOOK_DUPLICATE_STATUS=409` it is refused: 409 `DUPLICATE_EVENT` in the standard error envelope.
- A captured request that is sent again later is refused by its timestamp: older than `WEBHOOK_TOLERANCE_S` → 401 `SIGNATURE_EXPIRED`.
- Errors: 401 `INVALID_SIGNATURE` (missing or malformed header, wrong digest), 401 `SIGNATURE_EXPIRED`, 400 `VALIDATION_ERROR` (signed body is not JSON or fails the schema), 404 `ORDER_NOT_FOUND` (`payment.succeeded` for an unknown order; the event is not recorded, so a retry can succeed), 413 `PAYLOAD_TOO_LARGE` (over 64 KB).
- `amount` is stored, not compared with the order's `total`: a verified `payment.succeeded` is what accepts the order.

Signing with openssl:

```sh
BODY='{"id":"evt_'$(date +%s)'","type":"payment.succeeded","data":{"order_id":"'"$ORDER_ID"'","amount":250}}'
T=$(date +%s)
SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $NF}')
curl -s -X POST http://localhost:8080/api/payments/webhook \
  -H 'content-type: application/json' \
  -H "X-Signature: t=$T,v1=$SIG" \
  --data-binary "$BODY"
```

### Riders

All rider routes require the token's `sub` to equal `:id` with role `rider`, or
role `admin`; otherwise 403 `FORBIDDEN`.

`POST /api/riders/:id/location` `{"lat": -85.05112878..85.05112878, "lng": -180..180}` → 200
`{"ok": true, "online": true, "ts": "<ISO 8601 time of the ping>"}`. Only location pings keep a rider online;
a rider with no ping for `RIDER_OFFLINE_AFTER_MS` is offline and receives no
offers. The body may also be sent as `{"latitude", "longitude"}` (or `lon`), or wrapped as
`{"location": {…}}`. Errors: 400 `VALIDATION_ERROR`.

Latitude is limited to ±85.05112878 everywhere a coordinate is accepted (pings, `dropoff`, registration, surge,
eval `near`), because that is the range the location index can hold. A value outside it is 400.

`GET /api/riders/:id` → 200
`{"id", "capacity", "active_orders", "pending_offers", "online", "location", "last_seen_at"}`.
`location` (`{lat, lng}`) and `last_seen_at` are null while the rider is offline.
Errors: 404 `NOT_FOUND` (no rider with that id).

`GET /api/riders/:id/route` → 200
`{"stops": [{"type": "pickup"|"dropoff", "order_id", "lat", "lng", "eta_seconds"}]}`.
Stops cover the rider's active orders in visiting order. `eta_seconds` is null
on every stop while the rider is offline: the order of stops is still valid,
the times are not.

`GET /api/riders/:id/offers` → 200, offers that are pending and not expired:

```json
{"offers": [{"offer_id": "…", "order_id": "…", "expires_at": "…", "distance_m": 420,
  "pickup": {"lat": 12.97, "lng": 77.59}, "dropoff": {"lat": 12.98, "lng": 77.6}, "batched_with": null}]}
```

`batched_with` is the id of an order the rider already holds that this one would
be batched with, or null. An offer expires `OFFER_TTL_MS` after creation and the
order is then offered to another rider.

`POST /api/riders/:id/offers/:offerId/accept` (no body) → 200
`{"offer_id", "order_id", "status": "ACCEPTED", "order": {…}}`. The order's own
status stays `READY`. Accepting an already accepted offer returns the same 200.
Errors: 404 `OFFER_NOT_FOUND` (missing, or the offer belongs to another rider),
409 `OFFER_NOT_AVAILABLE` (expired, cancelled, or the order is no longer `READY`
and unassigned).

### Surge

`GET /api/surge?lat=<lat>&lng=<lng>` (any authenticated role) → 200
`{"waiting_orders", "free_riders", "ratio", "level"}`. `ratio` = waiting orders ÷
`max(1, free riders)` within 3 km; `level` is `normal` (≤ 1), `busy` (≤ 1.5) or
`surge` (> 1.5). `lat` and `lng` are required (400 otherwise). Surge widens the
first dispatch radius and favours batching; it never changes `total`.

### Support

`POST /api/support/ask` (customer, admin; 60 requests per minute per principal).

```json
{"question": "Where is my order?", "order_id": "…"}
```

`question` 1..500 chars; `order_id` optional order id. → 200:

```json
{"answer": "Status: PICKED_UP. …", "order_id": "…", "status": "PICKED_UP", "eta_seconds": 412,
 "intent": "where_is_my_order",
 "delay": {"is_late": false, "late_by_seconds": 0, "reason_code": "ON_TIME", "reason_text": "…",
           "stages": {"payment_s": 4, "prep_s": 310, "assignment_s": 12, "pickup_s": 95, "transit_s": 140},
           "expired_offers": 0, "surge_ratio": 0.5},
 "source": "llm",
 "tool_calls": [{"name": "get_order_status", "input": {"order_id": "…"}, "output": {}}]}
```

- Without `order_id` the customer's most recent order is used. A customer with no orders gets 200 with `answer: "I couldn't find any orders on your account."`, null `order_id`/`status`/`eta_seconds`/`delay`, empty `tool_calls` and `source: "rules"`. An admin must pass `order_id` (else 400).
- `delay.stages.*` and `delay.surge_ratio` are null when the stage has not started or no surge was recorded.
- `intent`: `out_of_scope` when the question uses none of the words a question about an order would (order, food, delivery, rider, late, where, when, status, …); otherwise `why_late` when it matches `/late|delay|long|slow|why/i`, else `where_is_my_order`.
- The assistant answers two questions, where the order is and why it is late, and every sentence of `answer` is written by the server from the lookup results using fixed templates. The model never writes any part of the reply: its job is to read the question and choose which lookups to run (`get_order_status`, and `get_delay_analysis` for a lateness question). Whatever text it produces is discarded, so an answer cannot state a status, a time or a reason the database does not hold, cannot go off-topic and cannot repeat the model's instructions.
- "Where is my order?" → `Status: <STATUS>. <one fixed sentence for that status>. Estimated arrival in about <n> min.` "Why is it late?" adds the delay analysis: `It is running about <n> min late. Reason: <reason>.` or `It is currently on time.` For a delivered order the same sentence is in the past (`It arrived about <n> min late. Reason: <reason>.` or `It arrived on time.`), and for a cancelled order nothing is added: it is neither late nor on time.
- An `out_of_scope` question is not sent to the model: the answer is "I can only help with where your order is and why it is late." followed by the status sentence.
- `status`, `eta_seconds`, `delay` and the text of `answer` all come from the same database reads.
- `source`: `llm` when the model chose the lookups within `LLM_TIMEOUT_MS`, looked up the order in context, and ran the delay lookup for a lateness question; `intent` is then what the model's lookups say was asked. Otherwise `rules`: the server picks the lookups from the question's wording (model slow or failing, or its routing incomplete). The wording of `answer` is the same on both paths.
- `delay.reason_code`: `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_SLOW`, `HIGH_DEMAND`, `RIDER_UNRESPONSIVE`, `NO_RIDER_AVAILABLE`, `RIDER_PICKUP_DELAY`, `BATCHED_ROUTE`, `IN_TRANSIT_DELAY`, `CANCELLED`, `UNKNOWN`.
- Errors: 400 `VALIDATION_ERROR`, 404 `ORDER_NOT_FOUND` (not found or not owned), 429 `RATE_LIMITED`, 503 `SERVICE_UNAVAILABLE` when the model provider refuses the configured key or model (the message names which). That case is a server misconfiguration, so it is reported as an error and not covered up with a rules answer; a provider that is merely slow or failing still gets the rules answer.

### Admin

`GET /api/admin/delays?since_hours=24&limit=200` (admin) → 200
`{"summary": {"<reason_code>": <count>}, "orders": [{"order_id", "status", …delay fields}]}`
for orders in the window that are late or whose reason is not `ON_TIME`.
`since_hours` 1..720 (default 24), `limit` 1..1000 (default 200).
The whole window is examined: `summary` counts every delayed order in it, and
`orders` lists the newest `limit` of them. On-time orders never use up the limit.

`GET /api/admin/stats` (admin) → 200
`{"orders_by_status", "waiting_orders", "online_riders", "queue": {"waiting", "active", "delayed"}, "outbox_pending", "dispatch_latency_ms": {"p50", "p95"}, "sse_connections"}`.
Dispatch latency is `assigned_at − ready_at` over the last hour; `p50`/`p95` are
null when nothing was assigned in that hour.

### Test hooks

Both hooks are absent (404 `NOT_FOUND`) unless their flag is on.

`POST /api/eval/actors`, registered only when `EVAL_HOOKS_ENABLED=true`. No
bearer auth; if `EVAL_HOOK_TOKEN` is set the header `X-Eval-Token` must match
it, else 401 `UNAUTHENTICATED`. 30 requests per minute.

```json
{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}
```

All five fields are required, with no defaults: counts 0..1000, `near` (`lat` within ±85 so
every actor placed around it is inside the latitude limit), `rider_capacity` 1..10. A body
missing any of them is 400 `VALIDATION_ERROR`. → **200** with exactly:

```json
{"riders": [{"id": "…", "token": "…", "capacity": 2}],
 "restaurants": [{"id": "…", "token": "…"}],
 "customers": [{"id": "…", "token": "…"}]}
```

Restaurants are placed within 1 km of `near`, customers within 3 km, riders
within 2 km. Each rider starts online at its point for `RIDER_OFFLINE_AFTER_MS`
and must ping to stay online.

`POST /api/payments/mock/:orderId/pay`, registered only when
`MOCK_PAYMENTS_ENABLED=true` (owning customer or admin). Builds a
`payment.succeeded` event for the order's `total`, signs it with
`WEBHOOK_SECRET` and delivers it to the webhook route. → 202 `{"event_id": "evt_…"}`.
Errors: 403 `FORBIDDEN` (a restaurant or rider token), 404 `ORDER_NOT_FOUND`
(unknown id, or another customer's order).

### Rate limiting

When `RATE_LIMIT_ENABLED`: `RATE_LIMIT_MAX` (1200) requests per minute per
principal (the user id of a valid token, else the client IP, so made-up tokens share one budget). Overrides:
register and login 10/min per IP, `/api/support/ask` 60/min, `/api/eval/actors`
30/min; the webhook, `/livez` and `/readyz` are exempt. Over the limit → 429
`RATE_LIMITED` in the standard envelope with `x-ratelimit-*` and `retry-after`
headers. The limiter fails open if Redis is unavailable.

### End-to-end example

```sh
B=http://localhost:8080
A=$(curl -s -X POST $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}')
CT=$(echo "$A" | jq -r '.customers[0].token');  RT=$(echo "$A" | jq -r '.restaurants[0].token')
RID=$(echo "$A" | jq -r '.restaurants[0].id');  DID=$(echo "$A" | jq -r '.riders[0].id')
DT=$(echo "$A" | jq -r '.riders[0].token')

ORDER_ID=$(curl -s -X POST $B/api/orders -H "Authorization: Bearer $CT" -H 'Idempotency-Key: k1' \
  -H 'content-type: application/json' \
  -d '{"restaurant_id":"'$RID'","items":[{"name":"dosa","quantity":2,"price":125}]}' | jq -r .id)

# pay: send the signed webhook from "Payment webhook" above, then
curl -s -X POST $B/api/orders/$ORDER_ID/status -H "Authorization: Bearer $RT" \
  -H 'content-type: application/json' -d '{"status":"READY"}'
curl -s $B/api/riders/$DID/offers -H "Authorization: Bearer $DT"
```

## Tests

```sh
npm run infra        # tests use the real Postgres (54329) and Redis (63799, db 1)
npm run typecheck
npm test
```

13 files, 91 tests. All but `masking.test.ts` are integration tests: vitest runs them one file at a
time against the real Postgres and Redis started by `npm run infra`, with no
mocks of either. `test/helpers.ts` builds the app with short timers
(`OFFER_TTL_MS=400`, `RIDER_OFFLINE_AFTER_MS=600`, `DISPATCH_SWEEP_MS=100`),
rate limiting off and both test hooks on, and resets the tables and the Redis
database between files. HTTP goes through `app.inject()`, except SSE, which
uses a real socket.

| File | Covers |
|---|---|
| `test/auth.test.ts` | Missing, foreign-secret, `alg: none` and query-string tokens are 401, also when the body is invalid; any well-formed id that matches nothing (ours, a UUID, a plain word, an id of another kind) is 404 and a malformed one is 400; the role permission matrix (a role without the route's permission is 403); cross-customer and cross-rider access is refused; no admin self-registration; register, login, duplicate email. |
| `test/state-machine.test.ts` | Full legal path to `DELIVERED`; illegal jumps are 409; unpaid accept is 402; customer cancel only before `READY`; a repeat of the current status is 200 only for a role that may make the move and 409 on a finished order; cancelling a paid order leaves `refund_due`; cancel frees the rider. |
| `test/idempotency.test.ts` | 20 parallel creates with one key give one order; same key with another body is 422; a missing or empty key is 400 and creates nothing; alias field names and numeric `total`. |
| `test/payments.test.ts` | Valid signature accepts and pays the order; flipped digit, altered body, old timestamp and missing header are 401; a repeated event id is processed once and acknowledged with 200; with `WEBHOOK_DUPLICATE_STATUS=409` the replay is 409 `DUPLICATE_EVENT`, still with one effect, and any other value for the setting is refused at boot; unknown order is 404 and does not consume the id; a payment for a cancelled order leaves `refund_due`; malformed signed event is 400. |
| `test/location.test.ts` | `nearby` returns riders nearest first; a ping marks the rider online; a latitude the index cannot hold is 400, not 503, for pings and for eval `near` (no actors created); alternative spellings of a position are accepted; the offline sweep removes only silent riders; a silent rider goes offline and gets no offer. |
| `test/dispatch-race.test.ts` | 25 racing dispatches give one pending offer; 10 parallel accepts assign once; accept after expiry is 409 and releases the slot; nearest idle rider first; batching; expiry re-offers to another rider; an online rider behind 31 just-offline ones is still found; 10 riders and 30 orders never double-assign or exceed capacity. |
| `test/tracking.test.ts` | Stream order `snapshot`, `status`, `assignment`, falling `location` ETAs, end on `DELIVERED`; no frame is a named event; a ping right after a pickup is measured against the new status; non-party is 404; per-user stream cap; a fresh ETA frame keeps arriving during preparation; an order changed with no notification is caught up on the next refresh, in order, and the stream ends when it is finished; after the rider goes silent the stream drops the last position and matches a fresh read; a rider's stream ends when their offer is gone, with nothing about the next rider sent. |
| `test/support.test.ts` | Rules path: the answer is the status template with the real status; settings refuse to load without a model key; off-topic questions get only the scope note and the status; slow kitchen classified as `RESTAURANT_PREP_SLOW`; another customer's order is 404; no-orders case; question length cap; a cancelled order gets no lateness sentence and a delivered one gets it in the past. Delay report: a delayed order older than more on-time orders than `limit` is still reported; the summary counts every delayed order while the list stops at `limit`; the window is read in pages without skipping or repeating an order. |
| `test/support-llm.test.ts` | LLM path against a stub Messages API: a refused key or unknown model is a 503 naming the setting, on every request; the model's lookups give `source: "llm"` with a server-written answer; nothing the model writes (a false status, an invented time or reason, its instructions, a long story) is ever returned; lateness is explained only from the delay lookup; routing that never looked the order up is not accepted; an off-topic question never reaches the model; the model cannot read another customer's order; one deadline covers the whole conversation, then the rules answer; three API failures open the breaker. |
| `test/rate-limit.test.ts` | 429 in the standard envelope over budget; one budget per user; made-up tokens share the address budget; health probes exempt. |
| `test/eval.test.ts` | Exact response shape and usable tokens; a body missing any of the five fields is 400; every issued id carries its kind as prefix; generated ids are unique and well-formed; `X-Eval-Token` enforced when configured; route absent when the flag is off. |
| `test/masking.test.ts` | A `Secret` gives its value only through `expose()`; loaded settings never show a credential when printed, serialized or logged. |
| `test/schema.test.ts` | No column defaults; a forgotten column is a NOT NULL violation; no native enum types; exactly two CHECK constraints; partial-index predicates name only known enum values; capacity CHECK holds below the application; enum values and ranges rejected at the HTTP boundary. |

## Simulator

Drives a running server over HTTP: creates actors through `/api/eval/actors`,
places orders at a uniform rate, pays each with a locally signed webhook, marks
them `READY`, and runs riders that ping every 5 s, poll offers every second,
accept, pick up and deliver. The server needs `EVAL_HOOKS_ENABLED=true`.

```sh
npm run simulate -- --orders 300 --riders 100 --duration 120
```

| Flag | Default | Meaning |
|---|---|---|
| `--base` | `http://localhost:8080` | server base URL |
| `--orders` | `200` | orders to create (at least 1) |
| `--riders` | `100` | riders |
| `--restaurants` | `10` | restaurants |
| `--customers` | `50` | customers |
| `--duration` | `120` | seconds over which orders are created; the run ends when all are delivered or at `duration + 90` s |
| `--secret` | `$WEBHOOK_SECRET` | webhook signing secret |
| `--lat`, `--lng` | `12.9716`, `77.5946` | centre point |
| `--accept-rate` | `0.9` | probability a rider accepts an offer |
| `--min-delivered` | `0.9` | share of the orders that must be delivered by the cutoff for the run to pass |

The run ends with one `PASS` or `FAIL` line per check, then `OK` (exit code 0) or
`FAILED` (exit code 1). All seven checks must pass:

1. every requested order was created;
2. every order was paid (the signed webhook was accepted);
3. every order was marked `READY`;
4. every order was assigned to a rider;
5. at least `--min-delivered` of the orders were delivered by the cutoff;
6. no order was accepted by more than one rider;
7. no rider held more accepted, undelivered orders than their capacity.

So a server that takes orders but never pays, dispatches or delivers them fails
the run. The delivery check is a share and not "all" because the last orders are
created too late to finish their trip before the cutoff; those must still have a
rider (check 4).

Time-to-assign p50/p95/max covers every order that became ready. An order that
never got a rider is counted with the time it had waited when the run ended, and
the line says how many such orders there are.

Run one simulation against a server at a time. Riders are not tied to a run, so
the riders of a second run accept this run's orders, and this run then counts
those orders as never assigned.

## Security notes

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

## Assumptions

Behaviours the brief does not specify, chosen as follows. Each is a one-line change.

- Validation errors are **400** (not 422).
- A replayed order create returns **201** with the original order.
- A duplicate webhook event id returns **200** with `duplicate: true` (set `WEBHOOK_DUPLICATE_STATUS=409` to answer 409 `DUPLICATE_EVENT` instead). Either way it is processed once.
- Signature failures are **401**.
- `/api/eval/actors` returns **200**.
- An order the caller is not a party to is **404**, the same as an unknown id, so order ids cannot be probed.
- `Idempotency-Key` is mandatory on `POST /api/orders`; a request without it is 400. The brief lists the route "with an Idempotency-Key header" and asks for idempotent creation, so every create carries the guarantee.
- A successful payment webhook moves `PLACED → ACCEPTED` automatically, and a later restaurant `ACCEPTED` call is a retry that returns 200. This satisfies both readings of "only accept the order after payment succeeds".
- Only location pings keep a rider online. Eval-created riders start online at a random point near `near` for 60 s.
- The webhook `amount` is stored, not compared with `total`. The brief says to accept the order after payment succeeds and does not define the amount's unit, so a verified `payment.succeeded` event is the condition.
- ETA uses straight-line distance × 1.3 at 6.9 m/s plus fixed dwell times; there is no road routing.
- `claude-sonnet-5-5` is the default model; if the API rejects it, set `ANTHROPIC_MODEL`. No code change.
- Enums are application-only (plain `text` columns, no membership CHECK), typed end to end and validated once at the HTTP boundary; there is no read-side check, so the database will store any string a manual write gives it.

## Deployment

Deployment URL: _not deployed yet_

Nothing is deployed and the repository is local only. `Dockerfile` is a
multi-stage `node:24-slim` image that runs as user `node` with
`CMD ["node","dist/server.js"]`; `railway.json` selects the Dockerfile builder
and uses `/readyz` as the health check. `.github/workflows/ci.yml` runs
typecheck, build, tests and `npm audit` against Postgres and Redis services.

Railway steps:

1. `npm i -g @railway/cli`, then `railway login` (interactive).
2. `railway init --name tomato-live`.
3. Add a Postgres and a Redis service to the project (CLI or dashboard; confirm the subcommand with `railway --help`).
4. Set variables on the app service:

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   REDIS_URL=${{Redis.REDIS_URL}}
   JWT_SECRET=<openssl rand -hex 32>
   WEBHOOK_SECRET=whsec_aiopen_r2_test
   EVAL_HOOKS_ENABLED=true
   MOCK_PAYMENTS_ENABLED=true
   TRUST_PROXY=true
   ANTHROPIC_API_KEY=<key>
   ADMIN_EMAIL=<email>
   ADMIN_PASSWORD=<password>
   ```

5. `railway up`.
6. Generate a public domain for the app service (CLI or dashboard) and record it above.
7. Verify: `curl https://<domain>/readyz` returns 200, then
   `npm run simulate -- --base https://<domain> --orders 50 --riders 20 --duration 60` exits 0.

`EVAL_HOOKS_ENABLED` and `MOCK_PAYMENTS_ENABLED` are on in this deployment
because the grader and the demo page need them; leave them off in any
deployment that holds real data. To split API and worker, run two services from
the same image with `ROLE=api` and `ROLE=worker`.
