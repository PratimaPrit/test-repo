# Configuration

Every setting is an environment variable, parsed once at boot (`src/router/configs/settings.ts`). An invalid or missing required value stops the server before it listens.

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

