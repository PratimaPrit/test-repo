# API reference

The full HTTP contract. The same contract is served as OpenAPI at `/docs` by a running server.

## Request conventions

- JSON request and response bodies; request body limit 100 KB (webhook 64 KB). A larger body is 413 `PAYLOAD_TOO_LARGE`; a body with an unsupported content type is 415 `UNSUPPORTED_MEDIA_TYPE`.
- Unknown body fields are ignored. Closed value sets (`role`, `status`) are validated at this boundary.
- Auth: `Authorization: Bearer <token>` header only. Tokens are never accepted from a query string. Tokens are HS256 JWTs valid for 24 h with claims `{sub, role, iss: "tomato-live", aud: "tomato-api"}`.
- Roles: `customer`, `restaurant`, `rider`, `admin`. An admin is created only from `ADMIN_EMAIL`/`ADMIN_PASSWORD` at boot.
- Authentication runs before the body is parsed or validated, so a request without valid credentials is always answered 401, whatever its body. The rate limiter runs first, so rejected requests still count against the caller's budget. The webhook verifies its signature on the raw bytes before parsing.
- Ids are prefixed strings that say what they name: `customer_…`, `restaurant_…`, `rider_…`, `admin_…`, `order_…`, `offer_…`, `batch_…`, `evt_…` (mock payment events) and `req_…` (request ids), each followed by 20 random letters and digits, for example `order_p3Ke9TaX6vNw0JrB5hUo`. Treat them as opaque and case-sensitive.
- An id sent to the API is checked for shape only: 1..64 characters from letters, digits, `_` and `-`. Any such id that matches nothing is 404, not 400, whether it is one of ours, a UUID or a plain word; other characters or a longer value are 400 `VALIDATION_ERROR`.
- An inbound `x-request-id` matching `^[\w-]{1,64}$` is reused, otherwise one is generated; it is echoed in the response header and in every error.
- Timestamps are ISO 8601 UTC. `total` is a JSON number.

## Error envelope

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

## Route summary

| Method | Path | Auth |
|---|---|---|
| GET | `/health` | none |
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

## Health

- `GET /health` → 200 `{"status": "ok"}` when Postgres and Redis both answer within 1 s, else 503 `SERVICE_UNAVAILABLE` in the error envelope.

It is exempt from auth and rate limiting.

## Auth

`POST /api/auth/register`. The body is one of three variants, selected by `role`:

```json
{"role": "customer", "name": "Asha", "email": "asha@example.com", "password": "at-least-10-chars", "lat": 12.97, "lng": 77.59}
{"role": "restaurant", "name": "Dosa Corner", "email": "dosa@example.com", "password": "at-least-10-chars", "lat": 12.97, "lng": 77.59}
{"role": "rider", "name": "Ravi", "email": "ravi@example.com", "password": "at-least-10-chars", "capacity": 2}
```

- Common fields: `name` 1..80 chars, `email` 3..254 chars containing `@` (stored lower-cased), `password` 10..128 chars.
- `customer`: `lat`/`lng` optional (the saved dropoff). `restaurant`: `lat`/`lng` required (the pickup point). `rider`: `capacity` required, 1..10; a rider has no stored location.
- There is no `admin` variant, so `role: "admin"` (or any other value) is 400.
- 201 `{"token": "...", "user": {"id", "role", "name", "email"}}`.
- Errors: 400 `VALIDATION_ERROR`, 409 `EMAIL_TAKEN`. Limited to 10 requests per minute per IP.

`POST /api/auth/login` `{"email", "password"}` → 200 `{"token", "user"}`.
Errors: 400 `VALIDATION_ERROR`, 401 `INVALID_CREDENTIALS` (same response for unknown email and wrong password). 10 requests per minute per IP.

`GET /api/auth/me` → 200 `{"user": {"id", "role", "name", "email"}}`. Errors: 401 `UNAUTHENTICATED` (also when the account no longer exists).

## Orders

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

- `items` optional, max 100; each `{name?: string ≤ 120, quantity?: int 1..100, price?: number 0..100000}`. `total` optional, number 0..1000000000.
- Nothing is filled in. Items are stored exactly as sent, and the order's `items` is `null` when none were sent.
- `total` = sum of `price × quantity` when there is at least one item and every item has both; otherwise the body `total`. Neither → 400 `VALIDATION_ERROR`.
- Pickup is the restaurant's stored location. Without `dropoff` the customer's saved location is used; neither present → 400.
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

## Live tracking (SSE)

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

## Payment webhook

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
- An event id seen before has no second effect. With `WEBHOOK_DUPLICATE_STATUS=200` it is acknowledged: 200 `{"received": true, "duplicate": true}`. With `WEBHOOK_DUPLICATE_STATUS=409` it is refused: 409 `DUPLICATE_EVENT` in the standard error envelope.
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

## Riders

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

## Surge

`GET /api/surge?lat=<lat>&lng=<lng>` (any authenticated role) → 200
`{"waiting_orders", "free_riders", "ratio", "level"}`. `ratio` = waiting orders ÷
`max(1, free riders)` within 3 km; `level` is `normal` (≤ 1), `busy` (≤ 1.5) or
`surge` (> 1.5). `lat` and `lng` are required (400 otherwise). Surge widens the
first dispatch radius and favours batching; it never changes `total`.

## Support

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
- `intent`: what the model's lookups say was asked: `why_late` when it ran the delay lookup, `where_is_my_order` when it ran only the status lookup. A question can be in any language and need not say "order" ("Is the biryani here?", "Mera khana kahan hai?"). When the model ran no usable lookups, the wording decides: `out_of_scope` when it has none of the usual order words (order, food, delivery, rider, late, where, when, status, …), `why_late` when it matches `/late|delay|long|slow|why/i`, else `where_is_my_order`.
- The assistant answers two questions, where the order is and why it is late, and every sentence of `answer` is written by the server from the lookup results using fixed templates. The model never writes any part of the reply: its job is to read the question and choose which lookups to run (`get_order_status`, and `get_delay_analysis` for a lateness question). Whatever text it produces is discarded, so an answer cannot state a status, a time or a reason the database does not hold, cannot go off-topic and cannot repeat the model's instructions.
- "Where is my order?" → `Status: <STATUS>. <one fixed sentence for that status>. Estimated arrival in about <n> min.` "Why is it late?" adds the delay analysis: `It is running about <n> min late. Reason: <reason>.` or `It is currently on time.` For a delivered order the same sentence is in the past (`It arrived about <n> min late. Reason: <reason>.` or `It arrived on time.`), and for a cancelled order nothing is added: it is neither late nor on time.
- For an `out_of_scope` question the answer is "I can only help with where your order is and why it is late." followed by the status sentence.
- `status`, `eta_seconds`, `delay` and the text of `answer` all come from the same database reads.
- `source`: `llm` when the model chose the lookups within `LLM_TIMEOUT_MS`, looked up the order in context, and ran the delay lookup for a lateness question; `intent` is then what the model's lookups say was asked. Otherwise `rules`: the server picks the lookups from the question's wording (model slow or failing, or its routing incomplete). The wording of `answer` is the same on both paths.
- `delay.reason_code`: `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_SLOW`, `HIGH_DEMAND`, `RIDER_UNRESPONSIVE`, `NO_RIDER_AVAILABLE`, `RIDER_PICKUP_DELAY`, `BATCHED_ROUTE`, `IN_TRANSIT_DELAY`, `CANCELLED`, `UNKNOWN`.
- Errors: 400 `VALIDATION_ERROR`, 404 `ORDER_NOT_FOUND` (not found or not owned), 429 `RATE_LIMITED`, 503 `SERVICE_UNAVAILABLE` when the model provider refuses the configured key or model (the message names which). That case is a server misconfiguration, so it is reported as an error and not covered up with a rules answer; a provider that is merely slow or failing still gets the rules answer.

## Admin

`GET /api/admin/delays?since_hours=24&limit=200` (admin) → 200
`{"summary": {"<reason_code>": <count>}, "orders": [{"order_id", "status", …delay fields}]}`
for orders in the window that are late or whose reason is not `ON_TIME`.
`since_hours` 1..720 and `limit` 1..1000, both required.
The whole window is examined: `summary` counts every delayed order in it, and
`orders` lists the newest `limit` of them. On-time orders never use up the limit.

`GET /api/admin/stats` (admin) → 200
`{"orders_by_status", "waiting_orders", "online_riders", "queue": {"waiting", "active", "delayed"}, "outbox_pending", "dispatch_latency_ms": {"p50", "p95"}, "sse_connections"}`.
Dispatch latency is `assigned_at − ready_at` over the last hour; `p50`/`p95` are
null when nothing was assigned in that hour.

## Test hooks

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

## Rate limiting

When `RATE_LIMIT_ENABLED`: `RATE_LIMIT_MAX` (1200) requests per minute per
principal (the user id of a valid token, else the client IP, so made-up tokens share one budget). Overrides:
register and login 10/min per IP, `/api/support/ask` 60/min, `/api/eval/actors`
30/min; the webhook and `/health` are exempt. Over the limit → 429
`RATE_LIMITED` in the standard envelope with `x-ratelimit-*` and `retry-after`
headers. The limiter fails open if Redis is unavailable.

## End-to-end example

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
- `claude-haiku-5-5` is the model in `.env.example`; if the API rejects it, set another in `ANTHROPIC_MODEL`. No code change.
- Enums are application-only (plain `text` columns, no membership CHECK), typed end to end and validated once at the HTTP boundary; there is no read-side check, so the database will store any string a manual write gives it.

