# Local load test (Spec §23, D-061)

A small Node script that puts app-like traffic on a **separate local copy** of the API and
measures what comes back. It uses only Node built-ins (`fetch`, `perf_hooks`,
`child_process`) and packages the backend already has (`pg`, `@prisma/adapter-pg`, the
compiled app code). Nothing is downloaded; k6 is not used.

```sh
pnpm db:up            # Postgres, Redis and storage in docker compose
pnpm load             # 100, 300 and 600 simulated users, 90 s each (after a 20 s ramp)
pnpm load --users 1000 --duration 120
pnpm load --users 600 --catch-up-ms 0     # the D-061 read catch-up throttle off
```

Results print as Markdown tables and are saved as JSON (with the API copy's log) in
`node_modules/.cache/tonx-load/results/`. The measured numbers from 2026-12-11 are in
[results-2026-12-11.md](results-2026-12-11.md).

## What it does, for each load level

1. **Compiles** `src/` with the project's `tsc` and `tsconfig.build.json` into
   `node_modules/.cache/tonx-load/dist` (skip with `--no-build`). The dev API runs from
   `./dist` under `nest start --watch`, so that folder is never touched.
2. **Resets the e2e database** by calling the e2e global setup
   (`test/setup/test-database.ts`): migrations, empty tables, starting prices and settings,
   Redis database 1 emptied. It refuses any database whose name does not end in `_test`
   (skip with `--no-reset`).
3. **Starts a second API process** (`node dist/main.js`) on port 3100 with the e2e test
   environment from `test/setup/test-env.ts` (database `tonx_test`, Redis database 1, SMS,
   push and email on `log`). Its working folder is the cache folder, so the developer's
   `.env` is never read. The script refuses port 3000 and any port that already answers.
   At the end it stops that process by its own pid (SIGTERM, SIGKILL after 15 s); Ctrl-C does
   the same.
4. **Creates the users** the way the e2e tests do:
   - drivers and customers sign in through the real `POST /auth/{app}/code` and
     `/verify` routes; the code is read from the API copy's log, where the `log` SMS
     sender writes it (the e2e tests read the same text from memory);
   - drivers are approved with a truck of a truck type only this run uses, with Prisma,
     exactly as `driver()` in `test/dispatch/dispatch.e2e-spec.ts` does;
   - staff are created with Prisma as `createStaff()` in `test/setup/clients.ts` does (the
     app's own password hashing and secret encryption), then sign in through
     `/admin/auth/login` and `/admin/auth/totp`.
5. **Drives traffic** for a ramp (actors start at random times within it) and then a
   measuring window. Only requests that finish inside the window are counted.
6. **Prints**, per route: requests sent, 2xx and other statuses, p50/p95/p99/max latency and
   requests per second; scenario counts (bookings made, drivers found, offers accepted,
   GPS points accepted and refused); a database view sampled every 2 s from
   `pg_stat_activity` (connections, active, idle in transaction, waiting on a lock and which
   lock) and commits per second from `pg_stat_database`; the API process's CPU (from `ps`),
   Postgres and Redis container CPU (from `docker stats`), and the load generator's own CPU
   and event-loop delay; warnings and errors in the API copy's log, grouped. Network errors are counted as
   `ERR:<code>` (for example `ERR:ECONNRESET`) and timeouts (30 s) as `TIMEOUT`.

## The simulated people

Cadences come from the apps' code, with the D-061 rules (no screen faster than every 3 s,
each screen's interval spread by up to 10%). `--live down` (default) is the live channel lost
for everyone, so every screen polls at its fast pace; `--live up` uses the slow pace.

| Who                   | What (live down)                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Driver (40% of users) | goes online, then `POST /drivers/me/location` every 5 s (`--position-every`) with one point moving at 6–10 m/s along a gently turning path within 8 km of central Accra (never a jump); `GET /drivers/me/offer` every 3 s while free; `GET /drivers/me/status` and `GET /drivers/me/trip` every 5 s. An offer is accepted (60%, after 1–4 s), skipped (20%) or left to run out (20%). |
| Customer (60%)        | `GET /trips?scope=active` every 15 s. When chosen to book: `POST /quotes`, `POST /bookings`, `GET /bookings/:id/status` every 3 s until a driver is found or none is, then `GET /trips/:id` every 3 s for 20–40 s, then `POST /trips/:id/cancel` (frees the driver).                                                                                                                  |
| Staff (3)             | `GET /admin/bookings?period=today` every 30 s and `GET /admin/live/trucks` every 5 s.                                                                                                                                                                                                                                                                                                 |
| Probe                 | `GET /health` once a second (never touches the database: shows event-loop delay).                                                                                                                                                                                                                                                                                                     |

Bookings arrive at random (Poisson) at `users / 10` a minute unless `--bookings-per-min` is
given, each by a customer with no booking going.

## Options

| Option                     | Default       | Meaning                                                                                 |
| -------------------------- | ------------- | --------------------------------------------------------------------------------------- |
| `--users`                  | `100,300,600` | Load levels, comma-separated; each runs on a fresh database and API copy                |
| `--duration`               | `90`          | Measuring window, seconds                                                               |
| `--ramp`                   | `20`          | Seconds over which actors start (not measured)                                          |
| `--live`                   | `down`        | `down` (fast polling) or `up` (slow polling; no sockets opened)                         |
| `--catch-up-ms`            | `5000`        | `READ_CATCH_UP_MS` for the API copy (the e2e env sets 0)                                |
| `--pool`                   | `10`          | `DB_POOL_MAX` for the API copy                                                          |
| `--bookings-per-min`       | users / 10    | Booking rate                                                                            |
| `--position-every`         | `5`           | Seconds between a driver's positions                                                    |
| `--driver-share`           | `0.4`         | Share of users who are drivers                                                          |
| `--staff`                  | `3`           | Staff with the bookings page and live map open                                          |
| `--accept`, `--skip`       | `0.6`, `0.2`  | Chance a driver accepts or skips an offer                                               |
| `--port`                   | `3100`        | Port of the API copy (3000 is refused)                                                  |
| `--label`                  | `run`         | Prefix of the saved result files                                                        |
| `--no-build`, `--no-reset` |               | Reuse the last build; keep the database as it is                                        |
| `--profile`                |               | Run the API copy under Node's `--cpu-prof`; the `.cpuprofile` is saved with the results |

## Rate limits

None were changed. The test environment trusts `X-Forwarded-For` from localhost
(`TRUST_PROXY=loopback`), and every simulated phone sends its own private address, so the
per-address sign-in limits apply per person as they would in real life. The per-user limits
(40 positions a minute, 20 bookings an hour, 120 quotes in 10 minutes) are not reached by
this traffic.

## What it does not do

- It says nothing about a server. The app, Postgres, Redis and the load generator share one
  laptop's CPUs; Postgres and Redis run inside Docker Desktop's VM. Use it to compare before
  and after on the same machine, not as a capacity figure.
- One API copy only (`APP_ROLE=all`, API and workers together). No load balancer, no
  PgBouncer, no second copy, so the cross-copy live fan-out (D-061 bottleneck 3) is not
  exercised.
- No Socket.IO connections. `--live up` lowers the polling but leaves out the sockets' own
  cost and the NOTIFY fan-out to them.
- Positions every 5 s for every online driver is the trip pace; the driver app sends about
  once a minute (or every 200 m) when not on a trip, so position load here is heavier than
  the apps'.
- Trips stop at "driver on the way": no arriving, loading PINs, photos, cash, ratings,
  complaints, chat, uploads or payments. Customers browsing (quotes without booking, places
  search, nearby trucks) are not simulated.
- Latency is measured like the apps poll: the next request waits for the previous answer.
  When the API slows down, fewer requests are sent, so throughput drops instead of a queue
  growing in front of the API (no open-loop arrival rate).
- Access tokens last 15 minutes and are not refreshed: keep a level under about 12 minutes.
