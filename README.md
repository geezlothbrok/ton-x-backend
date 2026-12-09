# TON X — Backend API

The API for TON X, a truck-booking and logistics platform for Ghana. It serves the customer app, the driver app and the admin dashboard in [ton-x-frontend](https://github.com/geezlothbrok/ton-x-frontend).

Built as a NestJS modular monolith: one deployable service, with one module per business area.

> **Status: Phase 1 (project foundation) complete.** The server, configuration, security middleware, API docs, health endpoint and local database are in place. Business modules (auth, bookings, dispatch, trips, payments, …) start in Phase 3.

**Stack:** Node 24 · NestJS 12 (ESM) · TypeScript 6 (strict) · PostgreSQL 17 + PostGIS 3 · Redis 8 · Vitest · ESLint · Prettier · Docker

## Requirements

- Node.js 24 or newer and pnpm 11 (`corepack enable`)
- Docker (for PostgreSQL and Redis)

## Getting started

```bash
cp .env.example .env     # local settings — never commit .env
pnpm install
pnpm db:up               # PostgreSQL + PostGIS on 127.0.0.1:5432, Redis on 127.0.0.1:6380
pnpm start:dev           # API on http://localhost:3000, reloads on change
```

| URL                                    | What                                                 |
| -------------------------------------- | ---------------------------------------------------- |
| http://localhost:3000/api/v1/health    | Health check                                         |
| http://localhost:3000/api/v1/docs      | Swagger UI (disabled in production)                  |
| http://localhost:3000/api/v1/docs-json | OpenAPI spec, used to generate the frontend's client |

Redis uses host port **6380** rather than 6379, so it does not clash with a Redis server already installed on the machine.

## Configuration

All settings come from environment variables and are validated with zod at startup. The API refuses to start if any are missing or invalid. [`.env.example`](.env.example) lists every variable.

| Variable          | Purpose                                                 |
| ----------------- | ------------------------------------------------------- |
| `NODE_ENV`        | `development`, `test` or `production`                   |
| `PORT`            | HTTP port (default `3000`)                              |
| `CORS_ORIGINS`    | Comma-separated browser origins allowed to call the API |
| `SWAGGER_ENABLED` | Serve API docs (defaults to on outside production)      |
| `DATABASE_URL`    | PostgreSQL connection string                            |
| `REDIS_URL`       | Redis connection string                                 |

The database password in `docker-compose.yml` is for local development only. Production credentials come from the hosting platform's secret store.

## Scripts

| Command                          | Does                                                   |
| -------------------------------- | ------------------------------------------------------ |
| `pnpm start:dev`                 | Run the API with reload on change                      |
| `pnpm build` / `pnpm start:prod` | Compile to `dist/` / run the compiled API              |
| `pnpm test`                      | Unit tests (`src/**/*.spec.ts`)                        |
| `pnpm test:e2e`                  | HTTP tests against the full app (`test/*.e2e-spec.ts`) |
| `pnpm lint` / `pnpm typecheck`   | ESLint (type-aware) / TypeScript                       |
| `pnpm format:check`              | Prettier check (`pnpm format` to fix)                  |
| `pnpm db:up` / `pnpm db:down`    | Start / stop local PostgreSQL and Redis                |

## Structure

```
src/
  main.ts          starts the server
  app.setup.ts     HTTP setup shared with the e2e tests: /api prefix, URI versioning (v1),
                   helmet security headers, CORS allow-list, Swagger
  app.module.ts    root module
  config/          environment schema and validation
  health/          health endpoint
test/              end-to-end tests
docker/postgres/   PostgreSQL 17 + PostGIS image (runs natively on Apple Silicon)
Dockerfile         production image (multi-stage, runs as a non-root user)
```

## Conventions

- **ESM:** relative imports end in `.js`.
- **Versioned routes:** every controller declares `version: '1'`, so routes are served under `/api/v1/...`.
- **Config:** read through `ConfigService`, never `process.env` directly (except in `src/config/env.ts`).
- **Secrets:** only from the environment. Nothing secret is committed.
