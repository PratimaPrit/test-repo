# Development

Running the server on your machine, the npm scripts, and how schema changes are made.

Requirements: Node 24, Docker.

```sh
cp .env.example .env     # set JWT_SECRET (>= 32 chars), WEBHOOK_SECRET and ANTHROPIC_API_KEY
npm ci
npm run infra            # postgres:16 on host port 54329, redis:7 on host port 63799
npm run dev              # tsx watch src/server.ts; loads .env when present
```

`.env.example` holds every setting the server needs, with `PORT=8080`; change it in `.env` if that port is occupied.
The server has no built-in defaults, so a key removed from `.env` stops it at boot ([Configuration](configuration.md)).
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
| `npm run format` | `prettier --write .` (rules in `.prettierrc.json`) |
| `npm run format:check` | `prettier --check .`; CI fails on unformatted code |
| `npm test` | `vitest run` |
| `npm run simulate` | `tsx --env-file-if-exists=.env scripts/simulate.ts` |
| `npm run infra` | `docker compose up -d postgres redis` |
| `npm run db:generate -- <name>` | `drizzle-kit generate --name <name>` |

