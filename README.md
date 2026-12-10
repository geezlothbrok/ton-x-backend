# TON X — Backend API

The API for TON X, a truck-booking and logistics platform for Ghana. It serves the customer app, the driver app and the admin dashboard in [ton-x-frontend](https://github.com/geezlothbrok/ton-x-frontend).

Built as a NestJS modular monolith: one deployable service, with one module per business area.

> **Status: Phase 3 (database and backend foundation) in progress.** Steps 1–4 are done: Prisma 7 with PostGIS, the Redis client, a readiness check, the tables for people, access and the audit log, sign-in for the apps and the admin dashboard, and user management (accounts, admin customers and team). Next: driver registration and vehicles.

**Stack:** Node 24 · NestJS 12 (ESM) · TypeScript 6 (strict) · PostgreSQL 17 + PostGIS 3 · Prisma 7 · Redis 8 · Vitest · ESLint · Prettier · Docker

## Requirements

- Node.js 24 or newer and pnpm 11 (`corepack enable`)
- Docker (for PostgreSQL and Redis)

## Getting started

```bash
cp .env.example .env     # local settings — never commit .env
pnpm install             # also generates the Prisma client
pnpm db:up               # PostgreSQL + PostGIS on 127.0.0.1:5432, Redis on 127.0.0.1:6380
pnpm db:migrate          # apply migrations to the local database
pnpm start:dev           # API on http://localhost:3000, reloads on change
```

Fill in the three sign-in secrets in `.env` first (see the commands in `.env.example`); the API refuses to start without them. Sign-in codes are written to the API's log (`SMS_PROVIDER=log`), never texted.

To create the first admin owner (only works while there are no staff):

```bash
read -s OWNER_PASSWORD && export OWNER_PASSWORD   # at least 12 characters, kept out of shell history
OWNER_EMAIL=you@company.com OWNER_NAME="Your Name" pnpm staff:create-owner
```

It prints an authenticator-app link once; add it to an authenticator app straight away.

| URL                                       | What                                                       |
| ----------------------------------------- | ---------------------------------------------------------- |
| http://localhost:3000/api/v1/health       | Liveness: the process is up                                |
| http://localhost:3000/api/v1/health/ready | Readiness: database, PostGIS and Redis answer (503 if not) |
| http://localhost:3000/api/v1/docs         | Swagger UI (disabled in production)                        |
| http://localhost:3000/api/v1/docs-json    | OpenAPI spec, used to generate the frontend's client       |

Redis uses host port **6380** rather than 6379, so it does not clash with a Redis server already installed on the machine.

## Configuration

All settings come from environment variables and are validated with zod at startup. The API refuses to start if any are missing or invalid. [`.env.example`](.env.example) lists every variable.

| Variable              | Purpose                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| `NODE_ENV`            | `development`, `test` or `production`                                          |
| `PORT`                | HTTP port (default `3000`)                                                     |
| `CORS_ORIGINS`        | Comma-separated browser origins allowed to call the API                        |
| `SWAGGER_ENABLED`     | Serve API docs (defaults to on outside production)                             |
| `DATABASE_URL`        | PostgreSQL connection string                                                   |
| `REDIS_URL`           | Redis connection string                                                        |
| `AUTH_ACCESS_SECRET`  | Signs the apps' 15-minute access tokens (32+ random characters)                |
| `AUTH_HASH_SECRET`    | Key for hashing sign-in codes and tokens (32+ random characters)               |
| `AUTH_ENCRYPTION_KEY` | 32 bytes, base64: encrypts staff authenticator secrets                         |
| `SMS_PROVIDER`        | `log` (development only: codes go to the log; refused in production)           |
| `EMAIL_PROVIDER`      | `log` (development only: emails go to the log; refused in production)          |
| `ADMIN_APP_URL`       | The admin dashboard's address, for links in staff emails                       |
| `TRUST_PROXY`         | Proxies to trust for the caller's address (`false`, a hop count, or addresses) |
| `COOKIE_SECURE`       | Staff cookie only over HTTPS (defaults to on in production)                    |

The database password in `docker-compose.yml` is for local development only. Production credentials come from the hosting platform's secret store.

## Scripts

| Command                          | Does                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pnpm start:dev`                 | Run the API with reload on change                                                                              |
| `pnpm build` / `pnpm start:prod` | Compile to `dist/` / run the compiled API                                                                      |
| `pnpm test`                      | Unit tests (`src/**/*.spec.ts`)                                                                                |
| `pnpm test:e2e`                  | HTTP tests against the full app (`test/*.e2e-spec.ts`), on their own `tonx_test` database (needs `pnpm db:up`) |
| `pnpm lint` / `pnpm typecheck`   | ESLint (type-aware) / TypeScript                                                                               |
| `pnpm format:check`              | Prettier check (`pnpm format` to fix)                                                                          |
| `pnpm db:up` / `pnpm db:down`    | Start / stop local PostgreSQL and Redis                                                                        |
| `pnpm db:migrate`                | Create and apply a migration after changing `prisma/schema.prisma`                                             |
| `pnpm db:deploy`                 | Apply committed migrations only (CI and production)                                                            |
| `pnpm db:generate`               | Regenerate the Prisma client                                                                                   |
| `pnpm db:studio`                 | Browse the local database                                                                                      |

## Structure

```
src/
  main.ts          starts the server
  app.setup.ts     HTTP setup shared with the e2e tests: /api prefix, URI versioning (v1),
                   helmet security headers, CORS allow-list, Swagger
  app.module.ts    root module
  config/          environment schema and validation
  database/        PrismaService (Prisma 7 + pg driver adapter)
  redis/           shared Redis client (@Inject(REDIS))
  auth/            customer and driver sign-in (phone code, tokens, @AppAuth guard)
  admin-auth/      staff sign-in (password, authenticator, cookie, @StaffAuth guard)
  customers/       the customer app's own account (profile, settings, places)
  drivers/         the driver app's own account (profile, settings)
  accounts/        deleting one side of an account
  admin-customers/ admin Customers pages
  team/            admin Team: invites, access, turning accounts off
  email/           email (development stand-in that only logs)
  audit/           AuditService: writes audit records inside the caller's transaction
  crypto/          random tokens, keyed hashes, encryption of stored secrets
  rate-limit/      Redis counters and locks
  sms/             text messages (development stand-in that only logs)
  access/          staff permission names and role templates, @RequirePermission
  common/          zod validation pipe, API error shape, request ids, cookies
  cli/             one-off commands (create the first owner)
  health/          liveness and readiness endpoints
  generated/       Prisma client (generated, not in git)
prisma/            schema.prisma and SQL migrations
prisma.config.ts   Prisma settings (reads DATABASE_URL)
test/              end-to-end tests; test/database checks the database rules;
                   test/setup makes the tonx_test database
docker/postgres/   PostgreSQL 17 + PostGIS image (runs natively on Apple Silicon)
Dockerfile         production image (multi-stage, runs as a non-root user)
```

## Conventions

- **ESM:** relative imports end in `.js`.
- **Versioned routes:** every controller declares `version: '1'`, so routes are served under `/api/v1/...`.
- **Config:** read through `ConfigService`, never `process.env` directly (except in `src/config/env.ts`).
- **Secrets:** only from the environment. Nothing secret is committed.
- **Database:** queries go through `PrismaService`. PostGIS lives in the `extensions` schema; location columns are `geography(Point, 4326)` and use `$queryRaw` with template values, never string building. Schema changes are committed as migrations. Rules Prisma cannot express (CHECK constraints, the audit log's triggers) are written by hand at the end of a migration; Prisma leaves them alone, so changing them needs a new hand-written migration.
- **Validation:** request bodies are zod schemas (`@Body(new ZodPipe(schema))`); the same schemas describe the bodies in the API docs (`apiSchema`).
- **Errors:** `{ code, ...details }` with a stable code the apps react to (`apiError`); never stack traces or internals.
- **Who is calling:** `@AppAuth('customer')` or `@RequirePermission('customers.view')` (staff) on a route, then `@CurrentApp()` / `@CurrentStaff()`. Queries for the apps are always scoped to the signed-in user's id.
- **Audit log:** append-only and hash-chained by the database itself. Never try to update or delete records; `audit_chain_breaks()` checks the chain.
