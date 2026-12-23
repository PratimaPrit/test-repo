<h1 align="center">Tomato Live</h1>

<p align="center">
  <strong>Order dispatch and live tracking backend for food delivery</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D24-339933?logo=nodedotjs&logoColor=white" alt="Node 24 or later" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript, strict mode" />
  <img src="https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white" alt="Fastify 5" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL 16" />
  <img src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white" alt="Redis 7" />
</p>

<p align="center">
  <a href="https://app-production-6af9b421.up.railway.app"><strong>Live service</strong></a> ·
  <a href="https://app-production-6af9b421.up.railway.app/docs">API docs</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/api.md">API reference</a> ·
  <a href="ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/design/tomato-live.md">Design document</a> ·
  <a href="docs/testing.md">Testing</a>
</p>

<p align="center">
  <img src="docs/imgs/demo.png" alt="The live tracking page following an order: status timeline, falling ETA, rider on the map and the live event log" width="80%" />
</p>

<hr/>

<details>
<summary><strong>Table of contents</strong></summary>

- [What Tomato Live does](#what-tomato-live-does)
- [Feature status](#feature-status)
- [Quickstart](#quickstart)
- [Test logins](#test-logins)
- [What it guarantees](#what-it-guarantees)
- [Architecture overview](#architecture-overview)
- [API at a glance](#api-at-a-glance)
- [Repository structure](#repository-structure)
- [Documentation](#documentation)
- [Testing](#testing)
- [AI usage log](#ai-usage-log)
- [Deployment](#deployment)

</details>

## What Tomato Live does

Tomato Live takes a food order from placement to the customer's door. A customer places and pays for an order, the restaurant prepares it, a background worker finds the best nearby rider, and everyone involved watches the delivery move in real time.

| Capability | What you get | Reference |
|---|---|---|
| **Accounts and roles** | Customers, restaurants, riders and admins sign in with JWTs; every route checks the role and who owns the object. | [Auth](docs/api.md#auth) |
| **Orders** | A strict state machine (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED`, or `CANCELLED`) and order creation that is safe to retry with an `Idempotency-Key`. | [Orders](docs/api.md#orders) |
| **Payments** | A signed webhook (HMAC-SHA256) accepts the order only after payment succeeds; a repeated event has no second effect. | [Payment webhook](docs/api.md#payment-webhook) |
| **Rider locations** | High-frequency location pings kept in a Redis geo index; a rider who goes silent is taken offline. | [Riders](docs/api.md#riders) |
| **Dispatch** | A queue-driven worker offers each ready order to the best nearby rider, one rider at a time, and moves on when an offer expires. | [Riders](docs/api.md#riders) |
| **Live tracking** | A server-sent event stream per order with status, rider position and a live ETA. | [Live tracking](docs/api.md#live-tracking-sse) |
| **AI support** | "Where is my order?" and "Why is it late?" answered from real order data through tool calls; delay reasons classified for operations. | [Support](docs/api.md#support) |
| **Batching and surge** | A rider can carry two orders going the same way; when demand outruns riders, search widens and batching is preferred. | [Surge](docs/api.md#surge) |
| **Rate limiting** | Per-user and per-address request budgets backed by Redis. | [Rate limiting](docs/api.md#rate-limiting) |

## Feature status

| Feature | Status |
|---|---|
| Accounts, roles and permissions | Done |
| Order lifecycle and safe retries with `Idempotency-Key` | Done |
| Rider locations and offline detection | Done |
| Dispatch with offer expiry and reassignment | Done |
| Live tracking and ETA | Done; the ETA uses straight-line distance and a fixed speed, not road routing |
| Signed payment webhook | Done; the paid amount is stored, not compared with the order total |
| AI support and delay reasons | Done; answers are in English, questions can be in any language |
| Dispatch race tests and load simulator | Done |
| Bonus: rate limiting and two-order batching | Done |
| Bonus: surge-aware dispatch | Done; no automated test of its effect yet |

## Quickstart

### Use the live service

| Open | To |
|---|---|
| [Live tracking](https://app-production-6af9b421.up.railway.app) | Follow one order from placement to delivery, with the rider moving on a map and the ETA counting down. |
| [API docs](https://app-production-6af9b421.up.railway.app/docs) | Browse and call every route. |
| [Service health](https://app-production-6af9b421.up.railway.app/health) | See whether the service and its databases are up. |

Every API call goes to the same address. Create an account and use the returned `token` as a bearer token:

```sh
curl -X POST https://app-production-6af9b421.up.railway.app/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"role":"customer","name":"Asha","email":"you@example.com","password":"choose-a-strong-one"}'
```

The [end-to-end example](docs/api.md#end-to-end-example) takes an order through every step with `curl`.

### Run your own

You need Node 24 or later and Docker.

```sh
cp .env.example .env     # set JWT_SECRET (32+ characters), WEBHOOK_SECRET and ANTHROPIC_API_KEY
npm ci
npm run infra            # starts Postgres and Redis in Docker
npm run dev              # starts the server on the PORT set in .env
```

<details>
<summary><strong>What these commands do</strong></summary>

- `npm run infra` starts `postgres:16` on host port 54329 and `redis:7` on host port 63799.
- `npm run dev` loads `.env`, applies the database migrations and starts the API and the background worker in one process, with reload on change.
- The tracking page's "Run demo" button also needs `EVAL_HOOKS_ENABLED=true` and `MOCK_PAYMENTS_ENABLED=true` in `.env`.
- Nothing has a built-in default: `.env.example` lists every setting and a missing one stops the server at boot.

More in [Development](docs/development.md) and [Configuration](docs/configuration.md).

</details>

## Test logins

These accounts exist on the live service. Sign in with `POST /api/auth/login`; the password for all three is `tomato-demo-2026`.

| Role | Email |
|---|---|
| Customer | `customer@tomato.demo` |
| Restaurant | `restaurant@tomato.demo` |
| Rider | `rider@tomato.demo` |

They are public on purpose and hold no real data. The admin account is not published, because an admin can change any order.

## What it guarantees

- **An order never has two riders, and a rider is never over capacity.** Both rules are database constraints, so they hold however many workers race.
- **A retried order is not placed twice.** The same `Idempotency-Key` returns the original order.
- **A payment takes effect once.** The webhook signature is verified on the raw bytes before anything else, and each event id is processed a single time.
- **No job is lost between the database and the queue.** Every job and notification is written in the same transaction as the change that caused it, then published.
- **A missed message does not leave things stuck.** Sweepers re-offer waiting orders and expire overdue offers; a tracking stream re-checks the database on every refresh.
- **The support assistant cannot invent a status.** The model only chooses which lookups to run; every sentence of the answer is written by the server from the lookup results.

## Architecture overview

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

- **Postgres** is the source of truth for orders, offers and payments.
- **Redis** holds rider positions, carries notifications to open tracking streams, and backs the job queue and the rate limiter.
- **One codebase, two roles.** `ROLE=api` serves HTTP, `ROLE=worker` runs dispatch and the sweepers, and `ROLE=all` runs both in one process.

The parts, the code layout and the conventions are described in [Architecture](ARCHITECTURE.md), with the data model and trade-offs. The full reasoning, scale estimates and failure modes are in the [design document](docs/design/tomato-live.md).

## API at a glance

| Method | Path | Who may call it |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | anyone |
| GET | `/api/auth/me` | any signed-in user |
| POST | `/api/orders` | customer (header `Idempotency-Key`) |
| GET | `/api/orders/:id` | a party to the order, or admin |
| POST | `/api/orders/:id/status` | a party to the order, or admin (per transition) |
| GET | `/api/orders/:id/track` | a party to the order, or admin (server-sent events) |
| POST | `/api/payments/webhook` | the payment provider (header `X-Signature`) |
| POST | `/api/riders/:id/location` | that rider, or admin |
| GET | `/api/riders/:id`, `/api/riders/:id/route`, `/api/riders/:id/offers` | that rider, or admin |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider, or admin |
| GET | `/api/surge` | any signed-in user |
| POST | `/api/support/ask` | customer, admin |
| GET | `/api/admin/delays`, `/api/admin/stats` | admin |
| POST | `/api/eval/actors` | anyone, only when `EVAL_HOOKS_ENABLED=true`: creates riders, restaurants and customers in bulk |
| GET | `/health`, `/docs` | anyone |

Request and response bodies, error codes and the event stream format are in the [API reference](docs/api.md).

## Repository structure

| Path | Contents |
|---|---|
| [`src/router`](src/router) | The HTTP application: `routes` (one file per resource), `core` (business rules and transactions), `services` (authentication, authorization, error envelope), `configs` (settings), `workflows` (background jobs and sweepers). |
| [`src/api_models`](src/api_models) | Request and response contracts. |
| [`src/domain_models`](src/domain_models) | Business types and their conversions to and from storage. |
| [`src/drizzle_models`](src/drizzle_models) | Table definitions (`schema`) and every database query (`query`). |
| [`src/storage_impl`](src/storage_impl) | The storage interface the business rules call. |
| [`src/redis_interface`](src/redis_interface) | Typed Redis commands. |
| [`src/scheduler`](src/scheduler), [`src/drainer`](src/drainer) | The job queue, and the relay that moves outbox rows to the queue and to pub/sub. |
| [`src/common_enums`](src/common_enums), [`src/common_types`](src/common_types), [`src/common_utils`](src/common_utils), [`src/masking`](src/masking) | Shared value sets, shapes, helpers (geo, ids, timers) and the `Secret` wrapper for credentials. |
| [`migrations`](migrations) | SQL generated from the table definitions; applied at boot. |
| [`public`](public) | The live tracking page. |
| [`scripts`](scripts) | The load simulator. |
| [`test`](test) | Integration tests that run against real Postgres and Redis. |
| [`docs`](docs) | Reference and design documentation. |

## Documentation

| Document | What it covers |
|---|---|
| [API reference](docs/api.md) | Every route, request and response, error codes, the event stream and the design choices behind them. |
| [Architecture](ARCHITECTURE.md) | How the parts fit together, the data model, the trade-offs, the module map and the code conventions. |
| [Design document](docs/design/tomato-live.md) | Requirements, scale estimates, data model, trade-offs and failure modes. |
| [Configuration](docs/configuration.md) | Every environment variable and what it controls. |
| [Development](docs/development.md) | Local setup, npm scripts and schema changes. |
| [Testing](docs/testing.md) | What each test file proves, and the load simulator. |
| [Security](docs/security.md) | The security rules the implementation holds and where each is enforced. |
| [Deployment](docs/deployment.md) | The container image and the steps to deploy. |

## Testing

```sh
npm run format:check     # `npm run format` fixes what it reports
npm run typecheck
npm test                 # needs `npm run infra`
```

The tests are integration tests: they run against the real Postgres and Redis from `npm run infra`, with no mocks of either. They cover the state machine, idempotent creation, webhook signatures and replays, dispatch under racing workers, live tracking, the support assistant and rate limiting. [Testing](docs/testing.md) lists what each file proves.

A [load simulator](docs/testing.md#simulator) covers the whole system. Run against the live service on 23 December 2026 with 300 orders and 100 riders over two minutes, it found every order assigned, no order given to two riders, no rider over capacity and no HTTP errors.

## AI usage log

I designed the approach and used Claude as my coding agent to build it. Claude wrote most of the code, tests and docs. I chose the architecture, approved the plan, reviewed the work and sent back what wasn't right.

### Design choices I made

My main rule was to **catch mistakes as early as possible: at compile time first, at startup next, and at runtime only when there is no other way.**

- **Everything has its own layer.** API models, domain models and database models are separate, and so are routes, business rules, storage, Redis and authentication. A table change never leaks into the API.
- **Mistakes fail at compile time.** Passing a rider id where an order id is expected, adding an order status without handling it, forgetting a required column, or calling business logic with the wrong role does not build.
- **Bad settings fail at startup.** There are no hidden defaults: a missing setting stops the server instead of letting it guess.
- **The database guards what the compiler can't.** Postgres constraints prevent double assignment when two riders accept at the same moment. I compared this with Redis locks and kept Postgres, because the rule holds even if the code has a bug.
- **The AI never writes to the customer.** It only picks which data to look up. The server writes the answer, so it can't invent a status.

### What I sent back to be fixed

- Live tracking stayed out of date after a missed notification.
- The load test could pass even when dispatch was broken.
- Support turned away questions like "Mera khana kahan hai?"
- Support answers were too slow, so we moved to a faster model.

### How I know it works

- **Under load:** on the live server, 100 riders competed for 300 orders in two minutes. Every order got exactly one rider, no rider went over capacity, and no request failed.
- **Under races:** tests fire the risky moments at the same time: two orders for a rider's last free slot, an accept as the offer expires, an accept as the order is cancelled. Each ends in a single, consistent result.
- **Under failure:** tests cover repeated payments, missed notifications, riders who go silent and the AI being down.

96 automated tests run on every push, against a real Postgres and Redis rather than mocks.

## Deployment

Live at **https://app-production-6af9b421.up.railway.app** ([API docs](https://app-production-6af9b421.up.railway.app/docs)), on Railway with its own Postgres and Redis. The `Dockerfile` is multi-stage and runs as a non-root user; the steps and the variables to set are in [Deployment](docs/deployment.md).
