# Architecture

How the parts fit together, where each piece of code lives, and the rules the code follows. For the reasoning behind these choices (scale estimates, trade-offs, failure modes) see [the design document](design/tomato-live.md).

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
test/            helpers.ts and the *.test.ts files
docs/            api.md architecture.md configuration.md development.md testing.md security.md deployment.md
docs/design/     tomato-live.md
drizzle.config.ts  docker-compose.yml  tsconfig.json  tsconfig.check.json  vitest.config.ts  .env.example
```

## Conventions

- Layer direction: `routes` → `services` (`serverWrap` + an auth type) → `core` → `storage_impl` → `drizzle_models`. Routes never touch storage; core never imports `drizzle_models/query` or a row type and never touches `request`/`reply`.
- Three model layers that never mix: `api_models` (wire contract), `domain_models` (what core works with), `drizzle_models` (rows). `storage_impl` converts rows to domain models with the `xFromStorage` / `xToStorageNew` functions; `src/router/types/transformers.ts` converts domain models to API responses.
- Auth: every route calls `serverWrap(flow, state, request, func, authType)`. The auth type (`NoAuth`, `JWTAuth(permission)`, `JWTAuthRiderFromRoute(permission)`, `EvalHookAuth`) authenticates and returns typed auth data that is handed to core.
- Permissions: `JWTAuth` checks the permission against the role matrix in `src/router/services/authorization/roles.ts`; the type `RolesWith<P>` narrows the caller's role from the permission, so core receives e.g. `UserActor<'customer'>` without a cast. Ownership of an object is decided in core.
- Redis: application code uses only the typed commands of `RedisConnectionPool` (key prefix `tomato:` added inside); every failure is a `RedisError` with a `kind`. The raw ioredis client is handed only to the rate-limit plugin and BullMQ.
- No hand-written SQL query strings: the Drizzle builder is used only in `src/drizzle_models/query/`. `sql` fragments appear only for expressions (`now()`, counter arithmetic, index predicates, the health check, the advisory lock), never with interpolated request data.
- Type system first, few runtime checks: enum columns are `text` typed with `$type<Union>()` from `src/common_enums/enums.ts`; closed sets are validated once at the HTTP boundary by TypeBox (`literalUnion` = `Type.Enum`); there is no read-side enum check. Discriminated unions and exhaustive switches carry the rules.
- No column has a database default: the `New` types make a forgotten column a compile error and NOT NULL makes it a runtime one. Timestamps come from the database clock.
- Jobs and events leave a transaction only through `insertOutbox` (`src/storage_impl/outbox.ts`). Lock order: order → offer → rider.
- Comments are sparse: only where the code cannot say why.

