# Deployment

Deployment URL: _not deployed yet_

Nothing is deployed and the repository is local only. `Dockerfile` is a
multi-stage `node:24-slim` image that runs as user `node` with
`CMD ["node","dist/server.js"]`; `railway.json` selects the Dockerfile builder
and uses `/health` as the health check. `.github/workflows/ci.yml` runs
the format check, typecheck, build, tests and `npm audit` against Postgres and Redis services.

Railway steps:

1. `npm i -g @railway/cli`, then `railway login` (interactive).
2. `railway init --name tomato-live`.
3. Add a Postgres and a Redis service to the project (CLI or dashboard; confirm the subcommand with `railway --help`).
4. Set variables on the app service. The server has no built-in defaults, so every key in `.env.example` must be
   set; a missing one stops the deploy at boot with a message naming it. Copy `.env.example` and change these:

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

   Leave `PORT` out: Railway provides it. The rest keep their `.env.example` values:
   `HOST`, `WEBHOOK_TOLERANCE_S`, `WEBHOOK_DUPLICATE_STATUS`, `ANTHROPIC_MODEL`, `LLM_TIMEOUT_MS`, `ROLE`,
   `OFFER_TTL_MS`, `RIDER_OFFLINE_AFTER_MS`, `DISPATCH_RADIUS_M`, `DISPATCH_MAX_RADIUS_M`, `DISPATCH_SWEEP_MS`,
   `DISPATCH_CONCURRENCY`, `TRACK_STREAMS_PER_USER`, `TRACK_REFRESH_MS`, `RATE_LIMIT_ENABLED`, `RATE_LIMIT_MAX`,
   `PG_POOL_MAX`, `LOG_LEVEL`.

5. `railway up`.
6. Generate a public domain for the app service (CLI or dashboard) and record it above.
7. Verify: `curl https://<domain>/health` returns 200, then
   the simulator exits 0 against it:
   `npm run simulate -- --base https://<domain> --secret whsec_aiopen_r2_test --orders 50 --riders 20 --restaurants 10 --customers 50 --duration 60 --lat 12.9716 --lng 77.5946 --accept-rate 0.9 --min-delivered 0.9`.

`EVAL_HOOKS_ENABLED` and `MOCK_PAYMENTS_ENABLED` are on in this deployment
because the grader and the demo page need them; leave them off in any
deployment that holds real data. To split API and worker, run two services from
the same image with `ROLE=api` and `ROLE=worker`.
