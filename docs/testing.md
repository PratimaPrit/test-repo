# Testing

The automated tests and the load simulator.

## Tests

```sh
npm run infra        # tests use the real Postgres (54329) and Redis (63799, db 1)
npm run typecheck
npm test
```

13 files, 96 tests. All but `masking.test.ts` are integration tests: vitest runs them one file at a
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
| `test/dispatch-race.test.ts` | 25 racing dispatches give one pending offer; 10 parallel accepts assign once; accept after expiry is 409 and releases the slot; an accept racing the expiry (offline sweep or TTL) settles one way only; an accept racing a cancel leaves the rider holding nothing; a rider with one free slot gets only one of two orders dispatched at once; nearest idle rider first; batching; expiry re-offers to another rider; an online rider behind 31 just-offline ones is still found; 10 riders and 30 orders never double-assign or exceed capacity. |
| `test/tracking.test.ts` | Stream order `snapshot`, `status`, `assignment`, falling `location` ETAs, end on `DELIVERED`; no frame is a named event; a ping right after a pickup is measured against the new status; non-party is 404; per-user stream cap; a fresh ETA frame keeps arriving during preparation; an order changed with no notification is caught up on the next refresh, in order, and the stream ends when it is finished; after the rider goes silent the stream drops the last position and matches a fresh read; a rider's stream ends when their offer is gone, with nothing about the next rider sent. |
| `test/support.test.ts` | Rules path: the answer is the status template with the real status; settings refuse to load without a model key; off-topic questions get only the scope note and the status; slow kitchen classified as `RESTAURANT_PREP_SLOW`; another customer's order is 404; no-orders case; question length cap; a cancelled order gets no lateness sentence and a delivered one gets it in the past. Delay report: a delayed order older than more on-time orders than `limit` is still reported; the summary counts every delayed order while the list stops at `limit`; the window is read in pages without skipping or repeating an order. |
| `test/support-llm.test.ts` | LLM path against a stub Messages API: a refused key or unknown model is a 503 naming the setting, on every request; the model's lookups give `source: "llm"` with a server-written answer; nothing the model writes (a false status, an invented time or reason, its instructions, a long story) is ever returned; lateness is explained only from the delay lookup; routing that never looked the order up is not accepted; a question the model runs no lookup for is out of scope and its reply is not returned; a dish name or Hindi question with no order words is answered when the model recognises it; the model cannot read another customer's order; one deadline covers the whole conversation, then the rules answer; three API failures open the breaker. |
| `test/rate-limit.test.ts` | 429 in the standard envelope over budget; one budget per user; made-up tokens share the address budget; the health check exempt. |
| `test/eval.test.ts` | Exact response shape and usable tokens; a body missing any of the five fields is 400; every issued id carries its kind as prefix; generated ids are unique and well-formed; `X-Eval-Token` enforced when configured; route absent when the flag is off. |
| `test/masking.test.ts` | A `Secret` gives its value only through `expose()`; loaded settings never show a credential when printed, serialized or logged. |
| `test/schema.test.ts` | No column defaults; a forgotten column is a NOT NULL violation; no native enum types; exactly two CHECK constraints; partial-index predicates name only known enum values; capacity CHECK holds below the application; enum values and ranges rejected at the HTTP boundary. |

## Simulator

Drives a running server over HTTP: creates actors through `/api/eval/actors`,
places orders at a uniform rate, pays each with a locally signed webhook, marks
them `READY`, and runs riders that ping every 5 s, poll offers every second,
accept, pick up and deliver. The server needs `EVAL_HOOKS_ENABLED=true`.

Every flag is required; a missing one stops the run with exit code 2 before anything is sent. The grading-scale run:

```sh
npm run simulate -- --base http://localhost:8080 --secret "$WEBHOOK_SECRET" \
  --orders 300 --riders 100 --restaurants 10 --customers 50 --duration 120 \
  --lat 12.9716 --lng 77.5946 --accept-rate 0.9 --min-delivered 0.9
```

Set `WEBHOOK_SECRET` in your shell to the server's value first; the simulator does not read `.env` for it.

| Flag | Value above | Meaning |
|---|---|---|
| `--base` | `http://localhost:8080` | server base URL |
| `--secret` | the server's `WEBHOOK_SECRET` | webhook signing secret |
| `--orders` | `300` | orders to create (at least 1) |
| `--riders` | `100` | riders |
| `--restaurants` | `10` | restaurants |
| `--customers` | `50` | customers |
| `--duration` | `120` | seconds over which orders are created; the run ends when all are delivered or at `duration + 90` s |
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

