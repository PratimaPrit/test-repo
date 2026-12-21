# Design: Tomato Live

Order dispatch and live tracking backend for a food-delivery product. Stack: Node 24
+ TypeScript, Fastify 5, Postgres via Drizzle ORM (source of truth), Redis (GEO,
pub/sub, BullMQ), Anthropic API for support answers with a deterministic fallback.

## 1. Problem & scope

Functional requirements:

- Customers place orders; creation is safe to retry (**idempotency key**).
- An order moves through a fixed lifecycle (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, or `CANCELLED`) enforced by a **state machine**; each transition is restricted to the party that owns it.
- An order is accepted only after a signed payment webhook reports success.
- Riders report their location at high frequency; a rider that stops reporting is treated as offline.
- When an order is `READY`, the system asynchronously offers it to one suitable nearby rider at a time, and reassigns when the offer times out.
- Customers follow an order live (status, rider position, ETA) over SSE.
- Customers ask "where is my order" / "why is it late" and get an answer grounded in database state.
- Bonus: per-principal rate limiting, two-order batching, surge-aware assignment.

Non-functional constraints:

- An order is never assigned to two riders. A rider never holds more active orders plus pending offers than its capacity. Both must hold under arbitrary worker parallelism and retries.
- No state change is lost between the database and the queue or the event stream.
- Location ingestion must not cost a SQL write per ping.
- Every external input is bounded and authenticated; object-level authorization on every id in a path.
- The grader's HTTP contract (paths, field names, signature format) is fixed.

Out of scope: real payment provider integration, road-network routing (ETA uses
straight-line distance × 1.3 at 6.9 m/s), menus and pricing, rider payouts, push
notifications, multi-region, trip history, media, full-text search.

## 2. Scale estimates

| Quantity | Arithmetic | Result |
|---|---|---|
| Average order rate | 50,000 orders/day ÷ 86,400 s | 0.58 orders/s |
| Peak order rate | assume a 10× meal-time peak: 0.58 × 10 | ≈ 6 orders/s |
| Location pings | ~2,000 riders online at peak, one ping per 5 s: 2,000 ÷ 5 | 400 pings/s |
| Concurrent SSE streams | 15% of daily orders in the peak hour = 7,500 orders/h; each tracked ~35 min: 7,500 × 35 ÷ 60 = 4,375 | ≈ 4,500 streams |
| Postgres writes | ~12 writes per order (order, payment event, ~4 status updates, offer, rider counters, order_events, outbox) × 6 orders/s = 72 | ≈ 70 writes/s at peak |
| Storage | ~3 KB per order including its events × 50,000 | ≈ 150 MB/day, ≈ 55 GB/year |

What the numbers force:

- 70 writes/s and 55 GB/year fit one Postgres primary with no sharding. The database can therefore carry the assignment invariants with row locks and constraints.
- 400 pings/s is 5 to 6 times the whole transactional write rate and each ping is worthless after the next one. It goes to Redis GEO, not to Postgres.
- 4,500 long-lived streams are held in memory by the API process (cap 10,000 per process); they need a fan-out channel (Redis pub/sub), not polling.
- Dispatch involves a geo search, a ranked candidate loop and a 30 s offer timeout. That cannot sit inside the `READY` request, so it is queue-driven.

## 3. API (entry points)

The full contract is in the [API reference](../api.md). The entry points that shape the design:

| Endpoint | Shape | Why it matters |
|---|---|---|
| `POST /api/orders` | header `Idempotency-Key`; body `{restaurant_id, items?, total?, dropoff?}` → 201 order | **Idempotency key**: unique index `(customer_id, idempotency_key)`; a replay with the same body hash returns 201 with the same order and `Idempotent-Replayed: true`; a different body is 422 `IDEMPOTENCY_KEY_REUSED`. |
| `POST /api/orders/:id/status` | `{status, reason?}` → 200 order | The only write path for the **state machine**. Repeating the current status is a 200 retry while the order is moving, 409 once it is finished. |
| `POST /api/payments/webhook` | header `X-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>`; body `{id, type, data: {order_id, amount}}` → 200 `{received: true}` | **Idempotent consumer**: `payment_events.id` primary key dedupes provider retries. The body stays an unparsed Buffer in the route's own scope until the signature is verified in `preValidation`; only then is it parsed and validated. |
| `POST /api/riders/:id/location` | `{lat, lng}` → 200 `{ok, online, ts}` | Hot path: JWT verify, rate-limit check, one Redis pipeline, no SQL. |
| `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` | → `{offers: [...]}` / `{offer_id, order_id, status: 'ACCEPTED', order}` | Riders pull offers; accept is idempotent and is the confirm step of the reservation. |
| `GET /api/orders/:id/track` | SSE; events `snapshot`, `status`, `assignment`, `location`, `route` | Subscribe first, then snapshot. A reconnect gets a fresh snapshot; no replay. |
| `POST /api/support/ask` | `{question, order_id?}` → `{answer, status, eta_seconds, delay, source, tool_calls}` | `status`, `eta_seconds`, `delay` always come from the database. |

All errors use one envelope:
`{"error": {"code", "message", "details", "request_id", "retryable"}}`.
There are no list endpoints that need pagination; the two admin reads take a
bounded `limit`.

## 4. High-level design

```mermaid
flowchart LR
  C["Clients: customer, restaurant, rider, payment provider"]
  subgraph APIROLE["API role"]
    API["Fastify routes and core"]
    HUB["SSE hub"]
  end
  subgraph WORKERROLE["Worker role"]
    RELAY["Outbox relay"]
    DW["Dispatch workers"]
    SW["Sweepers"]
  end
  PG[("Postgres: orders, offers, riders, outbox")]
  RG[("Redis GEO and last-seen")]
  Q[["BullMQ queue: dispatch"]]
  PS(("Redis pub/sub"))
  LLM["Anthropic API"]

  C -->|"HTTPS JSON"| API
  C -->|"SSE"| HUB
  API -->|"state change + outbox row, one tx"| PG
  API -->|"location ping"| RG
  API -->|"support question"| LLM
  RELAY -->|"delete returning"| PG
  RELAY -->|"dispatch, offer-expire jobs"| Q
  RELAY -->|"order events"| PS
  Q --> DW
  DW -->|"nearby riders"| RG
  DW -->|"reserve slot, insert offer"| PG
  SW -->|"expired offers, waiting orders"| PG
  SW -->|"re-enqueue"| Q
  RG -->|"rider location"| PS
  PS --> HUB
  HUB -->|"reload order"| PG
```

| Component | Requirement or number it satisfies |
|---|---|
| Fastify API (**layered modules**: `src/router/routes` → `src/router/services` → `src/router/core` → `src/storage_impl` → `src/drizzle_models`) | The fixed HTTP contract; ~6 orders/s and 400 pings/s. Routes never touch storage, core never touches `request`/`reply` or a row type. |
| **Composition root** (`buildAppState` in `src/router/routes/app.ts`) | One `AppState` object `{conf, store, redis, queue, log, jwt, locations, relay, hub, llm}`; functions declare the slice they need with `Pick<AppState, …>`; no module-level singletons, so tests and the two roles build the same graph. |
| Postgres | Source of truth for ~70 writes/s; holds the two assignment invariants as constraints. |
| Redis GEO + last-seen ZSET | 400 pings/s without a SQL write; radius search for dispatch; offline detection at read time. The offline sweep reads and removes stale riders in one Lua script, so a rider who pings mid-sweep is never removed. A search that fills its sample is repeated with a larger one before the radius grows, so busy or stale riders cannot hide online ones behind them. |
| **Transactional outbox** + relay | "No state change is lost between the database and the queue or stream." |
| BullMQ queue, **competing consumers** | Async dispatch off the request path; `DISPATCH_CONCURRENCY` (20) workers per process pull from one queue; job id per order dedupes. |
| Dispatch core (`src/router/core/dispatch.ts`) | One offer at a time to the best-ranked rider; batching and surge. |
| Sweepers (**reconciliation loop**) | Recovery for a lost job, a lost delayed expiry and "no rider yet"; offline riders' offers are released. |
| Redis pub/sub + SSE hub (**notify-then-reload**) | ~4,500 concurrent streams; each message is only a notification, state is re-read. |
| Anthropic API behind a **circuit breaker** | Reads a support question and chooses which lookups to run; the server writes the answer from their results. When the model is unavailable the server chooses the lookups from the question's wording. |
| `ROLE` switch (`api`, `worker`, `all`) | One deployable now; API and worker scale separately later. |

Dispatch sequence, from `READY` to an assigned rider:

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant P as Postgres
  participant O as Outbox relay
  participant Q as BullMQ
  participant W as Dispatch worker
  participant G as Redis GEO
  participant D as Rider

  R->>A: POST /api/orders/:id/status {status: READY}
  A->>P: tx: lock order, set READY, order_events, outbox dispatch.requested, outbox order.event
  A-->>R: 200 order
  O->>P: tx: delete up to 200 outbox rows (for update, skip locked) returning them
  O->>Q: add dispatch, jobId dispatch-<order_id>
  Q->>W: job dispatch
  W->>G: GEOSEARCH around pickup, drop stale riders
  W->>P: read candidates with a free slot, rank
  W->>P: tx: lock order, reserved_count + 1 if below capacity, insert PENDING offer, outbox offer.expire
  D->>A: GET /api/riders/:id/offers
  A-->>D: offers
  D->>A: POST /api/riders/:id/offers/:offerId/accept
  A->>P: tx: lock order, lock offer, offer ACCEPTED, orders.rider_id, reserved - 1, active + 1, outbox order.event
  A-->>D: 200 {offer_id, order_id, status: ACCEPTED, order}
  Note over O,W: No accept: the delayed offer-expire job or the sweeper marks the offer EXPIRED, releases the slot and writes dispatch.requested again
```

Candidate search in the dispatch worker (`src/router/core/dispatch.ts`): the
first radius is `DISPATCH_RADIUS_M × clamp(ceil(surge), 1, 3)`, capped at
`DISPATCH_MAX_RADIUS_M`. Redis returns the nearest 30 riders in that radius; if
none of them is eligible and the sample came back full, nearer-but-busy riders
may be hiding free ones at the same radius, so the sample grows ×4 (30, 120,
480, 1,920; no further growth past 2,000) before the radius is doubled. The
search stops at the first sample with an eligible rider, or with no candidates
once the radius is at its maximum and the sample is exhausted; the sweeper
retries.

Order **state machine** (`src/router/core/orders/state_machine.ts`, table-driven):

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: payment.succeeded webhook, restaurant or admin (requires paid)
  ACCEPTED --> READY: restaurant or admin
  READY --> PICKED_UP: assigned rider or admin (requires rider_id)
  PICKED_UP --> DELIVERED: assigned rider or admin
  PLACED --> CANCELLED: customer, restaurant or admin
  ACCEPTED --> CANCELLED: customer, restaurant or admin
  READY --> CANCELLED: restaurant or admin
  PICKED_UP --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

`transition` checks, in order: order exists and the actor is a party (else 404 `ORDER_NOT_FOUND`) → the
move is legal (else 409 `ILLEGAL_TRANSITION`) → role rule (403) → guards (402 `PAYMENT_REQUIRED`, 409
`NO_RIDER_ASSIGNED`). Legality is checked before role so an illegal jump is always
409. A repeat of the current status counts as legal only while the order is not in a terminal state
(`isInTerminalState` in `src/common_enums/enums.ts`, an exhaustive switch over every status) and is held
to the same role rule; it then returns the order unchanged. Rider assignment does not change the order status: an assigned order stays
`READY` until the rider posts `PICKED_UP`.

Patterns in use, and where:

| Pattern | Where |
|---|---|
| Transactional outbox | `outbox` table (`src/drizzle_models/schema/outbox.ts`); `insertOutbox` and `claimOutboxBatch` in `src/storage_impl/outbox.ts`; `src/drainer/relay.ts` |
| Reservation (reserve / confirm / release) | `riders.reserved_count`, through `reserveSlot` / `confirmSlot` / `releaseSlot` in `src/drizzle_models/query/riders.ts`, called via `src/storage_impl/riders.ts`: reserve on offer, confirm on accept (`reserved − 1`, `active + 1`), release on expiry, cancel or offline |
| Reconciliation loop | `src/router/workflows/sweeper.ts`, `sweepOffline` in `src/storage_impl/redis/rider_locations.ts` |
| Idempotency key | `createOrder` in `src/router/core/orders.ts` (`POST /api/orders`), index `orders_idem`, `request_hash` |
| Idempotent consumer | webhook (`payment_events.id`), `dispatchOrder` (re-checks state under lock), `expireOffer` (conditional `UPDATE`), `acceptOffer` (already `ACCEPTED` → same 200), SSE hub (reloads) |
| State machine | `src/router/core/orders/state_machine.ts` (`TRANSITIONS`, `performers()`), `transition` in `src/router/core/orders.ts` |
| Composition root | `buildAppState` in `src/router/routes/app.ts` |
| Layered modules | Layer direction `routes` → `services` (`serverWrap` + auth type) → `core` → `storage_impl` → `drizzle_models`; queries per table in `src/drizzle_models/query/`, tables in `src/drizzle_models/schema/` |
| Circuit breaker | `src/router/core/support/llm.ts`: 3 consecutive failures open it for 60 s |
| Competing consumers | BullMQ `Worker` concurrency 20 on queue `dispatch` (`src/scheduler/consumer.ts`); `.for('update', {skipLocked: true})` in the relay's claim (`src/drizzle_models/query/outbox.ts`) |
| Notify-then-reload pub/sub | `order:<id>` messages (`src/storage_impl/redis/pub_sub.ts`) and `src/router/core/tracking/hub.ts` |

### Code organisation

`src/` has one folder per layer (`common_enums`, `common_types`,
`common_utils`, `api_models`, `domain_models`, `drizzle_models`,
`storage_impl`, `redis_interface`, `scheduler`, `drainer`, `router`); the
[architecture page](../architecture.md) has the full map. Each boundary exists for a reason:

| Boundary | Why |
|---|---|
| `api_models` vs `domain_models` vs `drizzle_models` | The HTTP contract is fixed by the grader, the tables change with migrations, and the business rules should follow neither. Core works only with domain models; `storage_impl` converts rows with `xFromStorage` / `xToStorageNew` (`src/domain_models/*`), and `src/router/types/transformers.ts` builds API responses. A column rename or a response field change stops at one conversion. |
| `storage_impl` in front of `drizzle_models/query` | Core calls a storage interface that returns domain models and never sees a row type or the query builder, so every SQL statement stays in one folder per table. |
| `redis_interface` | Application code calls typed commands on `RedisConnectionPool` (key prefix added inside) and gets a `RedisError` with a `kind` on failure, so the error mapping (outage → 503) does not depend on driver messages. The raw ioredis client goes only to the rate-limit plugin and BullMQ. |
| Auth types (`src/router/services/authentication.ts`) | Every route passes one to `serverWrap`, so no route can skip authentication by omission. `JWTAuth(permission)` checks the role matrix in `src/router/services/authorization/roles.ts` and its return type narrows the caller's role, so core cannot be called with a role the route did not admit. Ownership of an object stays in core. |
| `scheduler` and `drainer` outside `router` | The queue and the outbox relay know nothing about orders; `src/router/workflows/` maps a job to a core function. |

## 5. Data model

Postgres, because the core problem is a multi-row invariant under concurrency
(order, offer and rider counters change together) and the write rate is small.
Redis holds only data that is cheap to lose: positions, last-seen, surge cache,
rate-limit counters, queue state.

Schema ownership and data access:

- `src/drizzle_models/schema/*` is the source of truth for tables, constraints and indexes: one Drizzle `pgTable` per file (`users.ts`, `riders.ts`, `orders.ts`, `offers.ts`, `payment_events.ts`, `order_events.ts`, `outbox.ts`, shared column helpers in `columns.ts`, re-exported by `index.ts`). Each file also exports the row and insert types (`Order`, `OrderNew`, …) and the partial-index predicates (`orderWaiting`, `orderActive`, `offerPending`), so queries reuse the exact expression the index was built with.
- `migrations/0000_init.sql` and `migrations/meta/` are generated from the schema by drizzle-kit (`npm run db:generate -- <name>`) and are never edited by hand. Drizzle's migrator applies them at boot, in every role, under `pg_advisory_lock(727274)` so concurrent instances do not race (`migrate()` in `src/storage_impl/database/store.ts`).
- The query layer is `src/drizzle_models/query/<table>.ts`: every query on a table lives in that table's file, and these files are the only place the Drizzle query builder is used. They take and return rows.
- `src/domain_models/*` holds the business types and the conversions between them and rows (`orderFromStorage`, `orderToStorageNew`, …). `src/storage_impl/<table>.ts` binds each query to its conversion, so core calls named functions (`lockOrder`, `insertOffer`, `reserveSlot`, `claimOutboxBatch`, …) and receives domain models. Core runs them inside `store.transaction()` from `src/storage_impl/database/store.ts`, which sets `lock_timeout = '3s'`, retries once on a deadlock or lock timeout and nudges the relay after a commit that wrote outbox rows.
- Application code contains no hand-written SQL query strings. Row locks are `.for('update')` (with `skipLocked` in the relay's claim); idempotent inserts are `onConflictDoNothing().returning()`.
- Small `sql` template fragments appear only for expressions (`now()`, counter arithmetic such as `reserved_count + 1`, the index predicates, the health check and the advisory lock), never with interpolated request data.

| Table | Key | Purpose and access pattern |
|---|---|---|
| `users` | `id varchar(64)` | All actors; `role`, optional `email` (unique) and `password_hash`, optional `lat/lng` (restaurant pickup, customer default dropoff), `is_eval`. |
| `riders` | `user_id` → `users` | `capacity`, `active_count`, `reserved_count`. `CHECK (active_count >= 0 AND reserved_count >= 0 AND active_count + reserved_count <= capacity)`. |
| `orders` | `id varchar(64)` | Parties, `status`, `payment_status`, `items jsonb`, `total numeric(12,2) CHECK (total >= 0)`, pickup and dropoff coordinates, `idempotency_key`, `request_hash`, `batch_id`, `dispatch_round`, `surge_ratio`, `promised_at`, cancel fields, one `*_at` timestamp per lifecycle stage. |
| `offers` | `id varchar(64)` | `order_id`, `rider_id`, `status`, `round`, `distance_m`, `batched_with`, `expires_at`, `responded_at`. |
| `payment_events` | `id text` (provider event id) | Webhook dedupe and audit: `type`, `order_id`, `amount`, `payload`. |
| `order_events` | `id bigint identity` | Append-only history per order: `type`, `from_status`, `to_status`, actor, `meta`. Read by delay classification. |
| `outbox` | `id bigint identity` | `topic`, `payload`, `delay_ms`. Rows are deleted by the relay once published. |

Indexes and what each serves:

| Index | Serves |
|---|---|
| `orders_idem` unique `(customer_id, idempotency_key)` | Idempotent creation; the insert uses `onConflictDoNothing().returning()`. |
| `orders_waiting (ready_at) WHERE status = 'READY' AND rider_id IS NULL` | Sweeper's oldest-first re-dispatch; surge waiting count. |
| `orders_rider_active (rider_id) WHERE status IN ('READY','PICKED_UP')` | A rider's active orders for scoring, routes and ETA siblings. |
| `orders_customer (customer_id, created_at DESC)` | "Most recent order" for support. |
| `offers_one_pending_per_order` unique `(order_id) WHERE status = 'PENDING'` | At most one open offer per order. |
| `offers_one_accepted_per_order` unique `(order_id) WHERE status = 'ACCEPTED'` | Never two riders for one order. |
| `offers_rider_pending (rider_id) WHERE status = 'PENDING'` | Rider offer polling; releasing offers of an offline rider. |
| `offers_pending_expiry (expires_at) WHERE status = 'PENDING'` | Sweeper's expiry scan. |
| `offers_order_round (order_id, round)` | Excluding riders already offered in the current round. |
| `order_events_order (order_id, id)` | Event history in order. |

The `riders` CHECK and the two partial unique indexes on `offers` are the
database-level guarantee of "never over capacity" and "never two riders for one
order". No application path may bypass them; the code relies on them failing
closed. Lock order in every transaction that touches more than one of them:
**order row → offer row → rider row**.

Application-side enum and default rule:

- No column has a `DEFAULT`. Business values (`'PLACED'`, `'pending'`, `0`, capacity) come from core and ids from `generateId(kind)` in `src/common_utils/id_type.ts`: `<kind>_<20 random letters and digits>`, typed `Id<kind>` so the compiler rejects an order id where a rider id is expected. Id columns are `varchar(64)` typed with the kind they hold. The insert types (`OrderNew`, `OfferNew`, …) make a forgotten column a compile error; below the type system it fails with a NOT NULL violation instead of silently taking a value.
- Timestamps are written as an explicit `now()` in SQL, never from the Node clock. The database is the single time authority; offer expiry depends on it.
- The only database-generated values are the identity ids of `outbox` and `order_events`, whose order must come from one sequence.
- Enums are application-only and typed end to end. Enum columns are plain `text NOT NULL` (no native Postgres `ENUM`, no `CHECK (… IN (…))`), typed in the schema with Drizzle `$type<Union>()`. `src/common_enums/enums.ts` is the single definition of every closed value set (`ROLES`, `ORDER_STATUSES`, `PAYMENT_STATUSES`, `OFFER_STATUSES`, `ORDER_EVENT_TYPES`, `ACTOR_ROLES`, `OUTBOX_TOPICS`, `DELAY_REASONS` and the API-only sets), so adding a value is a code change with no migration.
- Membership is checked once, at the HTTP boundary, by TypeBox (`literalUnion` = `Type.Enum`). Past that point the union types carry it: discriminated unions and exhaustive switches (`SignUpRequest` per role, `AcceptResult`, `OutboxMessage`, `Actor`, `performers()`) make an unhandled value a compile error. There is no read-side runtime check.
- Enum values reach SQL as bound parameters typed with those unions. The one exception is a predicate that must match a partial index: it is a literal, defined once in the table's schema file and reused by queries, so the planner can use the index. `test/schema.test.ts` asserts those literals are known enum values.
- Accepted cost: the database will store any string a buggy or manual write gives it, and such a row is read back as if it were valid.
- Business ranges (capacity 1..10, quantities, string lengths) are validated in route schemas. The database keeps only what the application cannot guarantee when requests race: `NOT NULL`, foreign keys, the unique and partial unique indexes, the `riders` CHECK and `total >= 0`.

Redis keys: `tomato:{riders}:geo` (GEO set), `tomato:{riders}:seen` (ZSET, score = last
ping ms), `tomato:surge:<cell>` (5 s cache), `tomato:rl:*` (rate limiter), BullMQ
keys under prefix `tomato`. Channels: `order:<order_id>`, `rider:<id>:loc`.

## 6. Key decisions & trade-offs

| # | Decision | Solves | Worsens | Change it when |
|---|---|---|---|---|
| 1 | Postgres row lock + `riders` CHECK + partial unique indexes hold the assignment invariants | Any worker parallelism is safe; a bug in application code fails closed on a constraint instead of double-assigning | One transaction per offer; contention on hot rider rows | Above ~1,000 assignments/s, or multi-city: partition orders, offers and riders by zone |
| 2 | Redis GEO for pings, no SQL write | 400 pings/s cost one pipeline each; radius search is a single command | Positions are lost on a Redis restart (recovered by the next ping, within 5 s); no location history | Trip history or replay is needed: add a stream or time-series store behind the ping |
| 3 | **Transactional outbox** in front of BullMQ and pub/sub | Removes the database/queue dual write: a committed state change always produces its job and event | Up to 250 ms added latency; at-least-once delivery, so duplicates reach consumers | The relay becomes the bottleneck (outbox backlog grows at steady load): move to log-based CDC |
| 4 | An offer reserves a capacity slot (**reservation**: reserve → confirm or release) | No over-commit and no wasted offers; one rider is asked at a time | A silent rider blocks a slot, and the order, for up to 30 s | Acceptance rate is low enough that serial offers dominate time-to-assign: switch to broadcast offers, first accept wins |
| 5 | SSE with **notify-then-reload** events | Ordering, duplicates and reconnects are trivial: every event carries full current state read from Postgres | One Postgres read per status event per API instance tracking that order, plus one query per refresh interval per instance that compares every streamed order with the database | Beyond ~50,000 concurrent streams: dedicated gateway tier with sharded channels |
| 6 | Modular monolith with a `ROLE` switch | One deployable, one codebase, one migration path | API and worker share a release cadence and a failure domain when `ROLE=all` | API and worker load diverge: run separate `ROLE=api` and `ROLE=worker` services (env change only) |

Smaller choices that follow from these: riders poll for offers (no rider push
channel to operate; costs one indexed read per rider per second); enums live in
the application (no migration to add a value; the database will store any string
a buggy or manual write gives it, guarded only by typed writes, boundary
validation and `test/schema.test.ts`); the webhook amount is stored and not compared with `total`
(the provider's amount unit is unspecified).

Breaking point: the single Postgres primary. Every invariant, the outbox and
every status event read go through it. It is far from saturated at 70 writes/s,
but it is the component whose loss stops the product and whose hot rows (popular
riders) limit dispatch throughput first.

## 7. Failure modes & degradation

| Failure | Behaviour | User experience | Recovery |
|---|---|---|---|
| Lost tracking notification (Redis restart, dropped subscription) | The stream keeps showing the state it last read. | Out of date for at most `TRACK_REFRESH_MS` (15 s). | Each refresh compares the streamed orders with Postgres in one query and re-reads the ones that changed; the stream gets the frame it missed and ends if the order is finished. |
| Redis down | Pings, dispatch and streams fail. Orders and payments still commit; their outbox rows accumulate. The rate limiter fails open (`skipOnError`). `/readyz` returns 503. | Orders can be placed and paid; no new assignments; tracking streams stall. | The outbox drains in id order; the next ping restores each rider's position; the sweeper re-enqueues waiting orders. |
| Postgres down | Every stateful route returns 503 `SERVICE_UNAVAILABLE` (`retryable: true`); `/readyz` 503; `/livez` still 200. | Requests fail fast with a retryable error. | Idempotency keys and webhook event ids make client and provider retries safe. |
| Worker crash mid-dispatch | The open transaction rolls back: no offer, no reserved slot. | Assignment is delayed by at most one sweep interval. | BullMQ retries the job (3 attempts, exponential backoff); the sweeper re-enqueues any `READY` order with no rider and no pending offer. |
| Lost delayed `offer-expire` job | The offer stays `PENDING` past `expires_at`. | None beyond the sweep interval. | The sweeper selects `PENDING` offers with `expires_at <= now()` and expires them. Accept also checks `expires_at` against the database clock. |
| LLM down, slow or wrong | Timeout (`LLM_TIMEOUT_MS`), API error or routing that skipped a needed lookup → rules path. The model's own text is never used, so a wrong statement cannot reach the customer. Three consecutive failures open the **circuit breaker** for 60 s. | A templated answer with the same `status`, `eta_seconds` and `delay`; `source: "rules"`. | The breaker closes after 60 s. |
| Duplicate webhook | The `payment_events` insert with `onConflictDoNothing().returning()` returns no row. | No second transition. 200 `{"received": true, "duplicate": true}`, or 409 `DUPLICATE_EVENT` when `WEBHOOK_DUPLICATE_STATUS=409`. | None needed. |
| Silent rider | No ping for `RIDER_OFFLINE_AFTER_MS` (60 s): excluded from `nearby` at read time; the offline sweep releases its pending offers. | The order is offered to another rider. | The rider's next ping brings it back online. |
| Duplicate or reordered pub/sub message | The hub reloads state and emits it. | A repeated event with identical content. | None needed. |
| API instance restart | Its SSE streams close. | The client reconnects (`retry: 3000`) and receives a fresh `snapshot`. | None needed. |
| Poison dispatch job | After 3 attempts it is logged as `dispatch_job_dead` and removed. | Delayed assignment. | The sweeper re-enqueues the order while it is still waiting. |

Single points of failure: the Postgres primary and the single Redis instance.
Both are accepted at this scale; the degradation above is the mitigation. There
is no retry storm path: clients retry with idempotency keys, BullMQ retries are
bounded with backoff, the relay and sweepers run on jittered timers with no
overlapping runs, and `lock_timeout = '3s'` bounds lock waits.

## 8. Scale evolution

Current bottleneck: Postgres row locks on rider rows during dispatch, then the
outbox relay's 200-row batch per drain.

| Load | What changes | Signal |
|---|---|---|
| 1× (6 orders/s, 400 pings/s, 4,500 streams) | Nothing: one `ROLE=all` process, one Postgres, one Redis. | — |
| 10× (60 orders/s, 4,000 pings/s, 45,000 streams) | Split `ROLE=api` (several instances behind a load balancer) from `ROLE=worker`. Raise `PG_POOL_MAX` behind a pooler. Move rate-limit and GEO traffic to a separate Redis from BullMQ. Archive `order_events` and delivered orders by month (~1.5 GB/day). | Dispatch latency p95 (`/api/admin/stats`) above the sweep interval; `outbox_pending` not returning to 0; SSE connections near the per-process cap. |
| 100× (600 orders/s, 40,000 pings/s, 450,000 streams) | Partition orders, offers and riders by city or zone (the invariants are local to a zone). Replace the polling relay with log-based CDC. Dedicated SSE gateway tier with sharded channels. Shard the GEO set by zone. Broadcast offers if serial offering dominates time-to-assign. | Lock wait time on `riders`; replication lag; pub/sub fan-out CPU on API instances. |

## 9. Open questions

- Grader behaviours the brief leaves unspecified (validation errors 400, replayed create 201, duplicate webhook 200, signature failures 401, eval actors 200, foreign order 404, mandatory `Idempotency-Key`). Each is a one-line change.
- Whether the webhook `amount` should be compared with `orders.total`. The brief only says to accept after payment succeeds and leaves the amount unit unspecified, so the amount is stored only.
- `claude-sonnet-5-5` is the `ANTHROPIC_MODEL` in `.env.example`; if the key cannot use it, set another model id.
- Straight-line ETA at a fixed speed is a placeholder for a routing service.
- Enum membership has no database CHECK. If defence in depth is wanted, one migration adds it with no application change.
- Deferred by the coverage sweep: media (none), search (none), unique ids (prefixed random ids from the application, about 119 bits; identity columns only where order matters), logs (structured pino to stdout with request ids, no shipping pipeline), SLOs (not defined; `/api/admin/stats` exposes dispatch latency p50/p95, queue depth and outbox backlog as the inputs).

---
### Validation

- [x] Every row in §6 has a non-empty "Worsens" and a breaking point is named (the single Postgres primary).
- [x] §2 estimates carry units and state their assumptions (10× peak, 5 s ping interval, 15% peak hour, 35 min stream lifetime, 12 writes and 3 KB per order).
- [x] §7 names a degradation path for each critical dependency: Postgres, Redis, the queue and worker, the LLM.
- [x] Each component in §4 ties to a requirement in §1 or a number in §2.
- [x] The coverage sweep ran: media, ids, search, logs and SLOs are addressed or deferred in §9.

Self-score on the skill's seven dimensions (0 to 5):

| Dimension | Score | To reach 5 |
|---|---|---|
| Fundamentals | 4 | State the behaviour under a Postgres failover and replica lag; today there is one primary and no replica. |
| Building blocks | 4 | Measure BullMQ and pub/sub behaviour under a Redis memory limit and document eviction settings. |
| Requirements | 5 | — |
| Trade-offs | 5 | — |
| Numbers | 4 | Replace the assumed 10× peak and 35 min stream lifetime with measured values; add bandwidth and Redis memory estimates. |
| Failure | 4 | Add a tested Redis-outage drill. Streams already recover from missed notifications at the next refresh. |
| Collaboration | 3 | The grader assumptions in §9 are unconfirmed; the design was not reviewed against a second opinion. |

Total: 29 / 35. Weakest dimension: **Collaboration**. The contract assumptions
were chosen without confirmation from the grader's owner; confirming the seven
behaviours in §9 would raise it. The part that breaks first under load is the
single Postgres primary holding every invariant (§6); the move then is zone
partitioning.
