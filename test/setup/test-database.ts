import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Redis } from 'ioredis';
import pg from 'pg';
import { grantAppUser } from '../../src/database/app-user.js';
import { TEST_ENV } from './test-env.js';

/**
 * Vitest global setup for the e2e tests: makes sure the test database exists and has every
 * migration applied, using the same `prisma migrate deploy` that production runs.
 */
export default async function setup(): Promise<void> {
  const url = new URL(TEST_ENV.MIGRATE_DATABASE_URL);
  const name = url.pathname.slice(1);
  // Safety net: never run test setup against a database that isn't clearly a test one.
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    throw new Error(`Refusing to prepare "${name}": test database names must end in _test`);
  }

  const maintenance = new URL(url);
  maintenance.pathname = '/postgres';
  const client = new pg.Client({ connectionString: maintenance.toString() });
  await client.connect();
  try {
    const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    // CREATE DATABASE can't take a bind parameter; the name was checked by the regex above.
    if (found.rowCount === 0) await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }

  execFileSync(resolve('node_modules/.bin/prisma'), ['migrate', 'deploy'], {
    env: {
      ...process.env,
      DATABASE_URL: TEST_ENV.MIGRATE_DATABASE_URL,
      MIGRATE_DATABASE_URL: TEST_ENV.MIGRATE_DATABASE_URL,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const PRICING_DEFAULTS_SQL = `
    INSERT INTO pricing_rules (id, fee_basis_points, free_loading_min, waiting_per_min_p,
      helper_each_p, late_cancel_p, busy_max_hundredths, updated_at, updated_by_id)
    VALUES (1, 1500, 30, 100, 5000, 4000, 150, now(), NULL)
    ON CONFLICT (id) DO UPDATE SET fee_basis_points = 1500, free_loading_min = 30,
      waiting_per_min_p = 100, helper_each_p = 5000, late_cancel_p = 4000,
      busy_max_hundredths = 150, updated_at = now(), updated_by_id = NULL;
    INSERT INTO truck_prices (truck_type_id, base_p, per_km_p)
    SELECT t.id, p.base * 100, p.per_km * 100 FROM truck_types t
    JOIN (VALUES ('abossey okai macho', 70, 8), ('mini truck', 50, 6), ('kia bongo', 80, 9),
      ('kia mighty', 120, 12), ('rhino', 220, 17), ('covered truck', 240, 18),
      ('freezer truck', 320, 22), ('food and livestock truck', 230, 18),
      ('tipper truck', 260, 20), ('flatbed tow truck', 200, 14), ('hook tow truck', 160, 12),
      ('low bed', 900, 38), ('20ft container truck', 600, 28), ('40ft container truck', 850, 35),
      ('flat body trailer', 780, 33)) AS p(name_key, base, per_km) ON p.name_key = t.name_key
    ON CONFLICT (truck_type_id) DO UPDATE SET base_p = EXCLUDED.base_p, per_km_p = EXCLUDED.per_km_p;`;

  // The API's own restricted user, as in production (D-104): made once, given its rights
  // after the migrations on every run (new tables need them too).
  const appUrl = new URL(TEST_ENV.DATABASE_URL);
  const owner = new pg.Client({ connectionString: TEST_ENV.MIGRATE_DATABASE_URL });
  await owner.connect();
  try {
    const role = TEST_ENV.APP_DB_USER;
    const password = decodeURIComponent(appUrl.password);
    const exists = await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    // The role and password are test-only values (test-env.ts); CREATE ROLE takes no bind
    // parameters, and both are fixed strings checked by grantAppUser's name rule.
    await owner.query(
      `${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE ${owner.escapeIdentifier(role)} LOGIN PASSWORD ${owner.escapeLiteral(password)}`,
    );
    await grantAppUser(owner, role);
  } finally {
    await owner.end();
  }

  // Start every run with empty tables (allowed only in a *_test database; see above).
  const db = new pg.Client({ connectionString: TEST_ENV.MIGRATE_DATABASE_URL });
  await db.connect();
  try {
    await db.query(
      'TRUNCATE users, staff, phone_codes, audit_events, vehicles RESTART IDENTITY CASCADE',
    );
    // Truck types made by tests are named "Test …"; the 15 from the migration stay.
    await db.query(`DELETE FROM truck_types WHERE name LIKE 'Test %'`);
    // The truncate above empties pricing_rules too (it points at staff), so the starting
    // prices from the pricing migration are put back, and changed truck prices reset.
    await db.query(PRICING_DEFAULTS_SQL);
    // Settings and road rules have no link to staff, so the truncate keeps them: put the
    // starting settings back and remove the rules tests added (named "Test …").
    await db.query(`
      UPDATE app_settings SET regions_off = '{}', first_search_km = 10, accept_seconds = 20,
        widest_search_km = 25, fees_due_day = 1, max_discount_p = 50000, support_phone = NULL,
        updated_at = now(), updated_by_id = NULL, updated_by_name = NULL WHERE id = 1;
      DELETE FROM road_rules WHERE title LIKE 'Test %';`);
  } finally {
    await db.end();
  }

  // Start every run with empty rate limits and locks, on the test Redis database only.
  const redisUrl = new URL(TEST_ENV.REDIS_URL);
  if (redisUrl.pathname !== '/1') {
    throw new Error(`Refusing to empty Redis ${TEST_ENV.REDIS_URL}: tests use database 1`);
  }
  const redis = new Redis(TEST_ENV.REDIS_URL);
  try {
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }
}
