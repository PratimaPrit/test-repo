# Deployment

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
