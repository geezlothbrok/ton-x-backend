#!/usr/bin/env node
/**
 * Local load test for the TON X API (Spec §23, D-061). No packages beyond the backend's own.
 * Starts a separate API copy on its own port against the e2e database, signs simulated
 * drivers, customers and staff in, drives traffic like the apps do, and prints per-route
 * counts, statuses, latency percentiles and throughput, with a database-side view.
 *
 *   pnpm load -- --users 100,300,600 --duration 90
 *
 * See scripts/load/README.md for every option and for what this does not measure.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import pg from 'pg';
import { ApiCopy, build, CACHE, portAnswers, ROOT } from './api.mjs';
import { createUsers } from './setup.mjs';
import { routeTable, Recorder } from './stats.mjs';
import { bookingLoop, Customer, Driver, Run, Staff } from './traffic.mjs';

const exec = promisify(execFile);
/** The API copy running now, so Ctrl-C can stop it (by its own pid). */
let currentApi = null;

const { values: opt } = parseArgs({
  allowNegative: true,
  options: {
    users: { type: 'string', default: '100,300,600' },
    duration: { type: 'string', default: '90' },
    ramp: { type: 'string', default: '20' },
    port: { type: 'string', default: '3100' },
    'catch-up-ms': { type: 'string', default: '5000' },
    pool: { type: 'string', default: '10' },
    live: { type: 'string', default: 'down' },
    'bookings-per-min': { type: 'string' },
    'position-every': { type: 'string', default: '5' },
    'driver-share': { type: 'string', default: '0.4' },
    staff: { type: 'string', default: '3' },
    accept: { type: 'string', default: '0.6' },
    skip: { type: 'string', default: '0.2' },
    label: { type: 'string', default: 'run' },
    build: { type: 'boolean', default: true },
    profile: { type: 'boolean', default: false },
    reset: { type: 'boolean', default: true },
  },
});

const num = (name) => {
  const v = Number(opt[name]);
  if (!Number.isFinite(v) || v < 0) throw new Error(`--${name} must be a number`);
  return v;
};
const port = num('port');
const levels = opt.users.split(',').map(Number);
if (port === 3000 || port < 1024) throw new Error('Refusing port 3000 (dev API) or < 1024');
if (!['down', 'up'].includes(opt.live)) throw new Error('--live is down or up');
if (levels.some((n) => !Number.isInteger(n) || n < 5))
  throw new Error('--users: whole numbers ≥ 5');

// The e2e helpers are TypeScript importing "./x.js": let Node's type stripping load them.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (err?.code === 'ERR_MODULE_NOT_FOUND' && /^\.\.?\/.*\.js$/.test(specifier))
        return next(`${specifier.slice(0, -3)}.ts`, context);
      throw err;
    }
  },
});
const testFile = (p) => pathToFileURL(join(ROOT, 'test', 'setup', p)).href;
const { TEST_ENV } = await import(testFile('test-env.ts'));

// Safety: only ever the e2e database and Redis database 1, never the dev ones.
if (!/_test$/.test(new URL(TEST_ENV.DATABASE_URL).pathname))
  throw new Error('Refusing: DATABASE_URL is not a *_test database');
if (new URL(TEST_ENV.REDIS_URL).pathname !== '/1')
  throw new Error('Refusing: REDIS_URL is not Redis database 1');
if (await portAnswers(port)) throw new Error(`Something already answers on port ${port}`);

process.chdir(ROOT);
const outDir = join(CACHE, 'results');
mkdirSync(outDir, { recursive: true });

const machine = {
  cpus: os.cpus().length,
  cpuModel: os.cpus()[0]?.model,
  memoryGb: Math.round(os.totalmem() / 2 ** 30),
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  node: process.version,
  docker: await exec('docker', ['info', '--format', '{{.NCPU}} CPUs, {{.MemTotal}} bytes'])
    .then((r) => r.stdout.trim())
    .catch(() => 'unknown'),
};
console.log('Machine:', JSON.stringify(machine));

if (opt.build) {
  console.log('Compiling src/ into', join(CACHE, 'dist'), '...');
  build();
}

/** Database-side view: connections of tonx_test by state, lock waits, commits a second. */
class DbSampler {
  constructor(url) {
    this.db = new pg.Client({ connectionString: url });
    this.samples = [];
    this.lockKinds = {};
  }
  async open() {
    await this.db.connect();
  }
  async commits() {
    const r = await this.db.query(
      'SELECT xact_commit::float8 AS c, xact_rollback::float8 AS r FROM pg_stat_database WHERE datname = current_database()',
    );
    return r.rows[0];
  }
  async sample() {
    const r = await this.db.query(`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE state = 'active')::int AS active,
        count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_tx,
        count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_wait,
        coalesce(string_agg(wait_event, ',') FILTER (WHERE wait_event_type = 'Lock'), '') AS kinds
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()`);
    const s = r.rows[0];
    for (const k of s.kinds.split(',').filter(Boolean))
      this.lockKinds[k] = (this.lockKinds[k] ?? 0) + 1;
    this.samples.push(s);
  }
  summary() {
    const avg = (k) => this.samples.reduce((a, s) => a + s[k], 0) / (this.samples.length || 1);
    const max = (k) => Math.max(0, ...this.samples.map((s) => s[k]));
    const out = { samples: this.samples.length, lockWaitKinds: this.lockKinds };
    for (const k of ['total', 'active', 'idle_tx', 'lock_wait'])
      out[k] = { avg: Number(avg(k).toFixed(2)), max: max(k) };
    // Share of samples where every pool connection was busy running a statement.
    out.poolAllBusyShare = Number(
      (
        this.samples.filter((s) => s.active >= num('pool')).length / (this.samples.length || 1)
      ).toFixed(2),
    );
    return out;
  }
  async close() {
    await this.db.end();
  }
}

/** docker stats for Postgres and Redis (each call takes ~1–2 s; averaged over the window). */
async function dockerCpu(samples, until) {
  while (performance.now() < until) {
    try {
      const { stdout } = await exec('docker', [
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}}\t{{.CPUPerc}}',
      ]);
      for (const line of stdout.trim().split('\n')) {
        const [name, cpu] = line.split('\t');
        if (!/postgres|redis/.test(name)) continue;
        (samples[name] ??= []).push(Number.parseFloat(cpu));
      }
    } catch {
      return;
    }
  }
}

async function runLevel(users) {
  const drivers = Math.round(users * num('driver-share'));
  const customers = users - drivers;
  const staffCount = num('staff');
  const bookingsPerMin = opt['bookings-per-min'] ? num('bookings-per-min') : users / 10;
  const env = {
    ...TEST_ENV,
    PORT: String(port),
    // The e2e environment turns the read catch-up throttle off (tests read straight after
    // a change); the load copy uses the production default unless told otherwise.
    READ_CATCH_UP_MS: String(num('catch-up-ms')),
    DB_POOL_MAX: String(num('pool')),
  };
  const label = `${opt.label}-${users}u-${opt.live}-catchup${env.READ_CATCH_UP_MS}-pool${env.DB_POOL_MAX}`;
  console.log(
    `\n=== ${label}: ${drivers} drivers, ${customers} customers, ${staffCount} staff ===`,
  );

  if (opt.reset) {
    // The e2e global setup: migrations, empty tables, starting prices and settings, Redis db 1 emptied.
    console.log('Resetting tonx_test with the e2e global setup...');
    const { default: resetTestDatabase } = await import(testFile('test-database.ts'));
    await resetTestDatabase();
  }

  const api = new ApiCopy({
    port,
    env,
    logFile: join(outDir, `${label}.api.log`),
    profileDir: opt.profile ? join(outDir, `${label}.cpuprofile.d`) : undefined,
  });
  currentApi = api;
  const db = new DbSampler(TEST_ENV.DATABASE_URL);
  let result;
  try {
    await api.start();
    console.log(`API copy pid ${api.pid} on port ${port}`);
    const t0 = Date.now();
    const people = await createUsers({ api, env, drivers, customers, staff: staffCount });
    console.log(
      `Set up in ${((Date.now() - t0) / 1000).toFixed(1)} s (phone sign-ins: ${people.signInSec.toFixed(1)} s for ${drivers + customers})`,
    );

    const rec = new Recorder();
    const run = new Run({
      base: api.base,
      rec,
      mode: opt.live,
      typeId: people.typeId,
      positionEverySec: num('position-every'),
      acceptP: num('accept'),
      skipP: num('skip'),
    });
    const rampMs = num('ramp') * 1000;
    const dActors = people.drivers.map((u) => new Driver(run, u));
    const cActors = people.customers.map((u) => new Customer(run, u));
    const sActors = people.staff.map((u) => new Staff(run, u));
    for (const a of [...dActors, ...cActors, ...sActors]) void a.start(Math.random() * rampMs);
    // Liveness probe once a second: never touches the database, so it shows event-loop delay.
    void run.loop(1000, () =>
      run.call({ ip: '10.255.255.1' }, 'GET', '/health', 'GET /health (probe)'),
    );
    void (async () => {
      await run.sleep(rampMs / 2);
      await bookingLoop(run, cActors, bookingsPerMin);
    })();

    await run.sleep(rampMs);
    await db.open();
    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    const before = {
      commits: await db.commits(),
      api: await api.usage(),
      cpu: process.cpuUsage(),
    };
    loopDelay.enable();
    rec.start();
    const windowMs = num('duration') * 1000;
    const end = performance.now() + windowMs;
    const docker = {};
    const dockerDone = dockerCpu(docker, end);
    while (performance.now() < end) {
      await db.sample().catch(() => undefined);
      await run.sleep(Math.max(0, Math.min(2000, end - performance.now())));
    }
    rec.stop();
    loopDelay.disable();
    const secs = rec.seconds;
    const after = {
      commits: await db.commits(),
      api: await api.usage(),
      cpu: process.cpuUsage(before.cpu),
    };
    run.stop();
    await dockerDone;

    const summary = rec.summary();
    const dbView = {
      ...db.summary(),
      commitsPerSec: Number(((after.commits.c - before.commits.c) / secs).toFixed(1)),
      rollbacksPerSec: Number(((after.commits.r - before.commits.r) / secs).toFixed(2)),
    };
    const avg = (xs) => (xs?.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
    const processes = {
      apiCpuCores:
        before.api && after.api
          ? Number(((after.api.cpuSec - before.api.cpuSec) / secs).toFixed(2))
          : null,
      apiRssMb: after.api ? Math.round(after.api.rssMb) : null,
      loadGenCpuCores: Number(((after.cpu.user + after.cpu.system) / 1e6 / secs).toFixed(2)),
      // The histogram includes its own 10 ms sampling interval; this is the delay beyond it.
      loadGenLoopDelayP99Ms: Number(Math.max(0, loopDelay.percentile(99) / 1e6 - 10).toFixed(1)),
      dockerCpuPercentAvg: Object.fromEntries(
        Object.entries(docker).map(([k, v]) => [k, Number(avg(v).toFixed(0))]),
      ),
    };
    result = {
      label,
      at: new Date().toISOString(),
      machine,
      config: {
        users,
        drivers,
        customers,
        staff: staffCount,
        live: opt.live,
        durationSec: num('duration'),
        rampSec: num('ramp'),
        bookingsPerMin,
        positionEverySec: num('position-every'),
        acceptP: num('accept'),
        skipP: num('skip'),
        READ_CATCH_UP_MS: env.READ_CATCH_UP_MS,
        DB_POOL_MAX: env.DB_POOL_MAX,
      },
      setupSec: { signIns: people.signInSec },
      summary,
      db: dbView,
      processes,
      apiLog: {
        warnings: api.warnings,
        errors: api.errors,
        kinds: Object.fromEntries([...api.problems].sort((a, b) => b[1] - a[1]).slice(0, 15)),
      },
    };
  } finally {
    await db.close().catch(() => undefined);
    await api.stop();
    console.log(`API copy pid ${api.pid} stopped`);
  }

  writeFileSync(join(outDir, `${label}.json`), JSON.stringify(result, null, 2));
  print(result);
  return result;
}

function print(r) {
  const s = r.summary;
  console.log(`\n## ${r.label}`);
  console.log(
    `Window ${s.seconds.toFixed(1)} s · ${r.config.drivers} drivers, ${r.config.customers} customers, ${r.config.staff} staff · ${r.config.bookingsPerMin}/min bookings · live ${r.config.live}\n`,
  );
  console.log(routeTable(s));
  console.log('\nScenario counts (measuring window):', JSON.stringify(s.countersWindow));
  console.log('Scenario counts (whole run):', JSON.stringify(s.countersRun));
  console.log('Database:', JSON.stringify(r.db));
  console.log('Processes:', JSON.stringify(r.processes));
  console.log('API log:', JSON.stringify(r.apiLog));
}

process.once('SIGINT', () => {
  console.error('Interrupted: stopping the API copy this script started.');
  void (currentApi?.stop() ?? Promise.resolve()).finally(() => process.exit(130));
});

for (const users of levels) await runLevel(users);
console.log(`\nResults saved in ${outDir}`);
