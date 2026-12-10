import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Redis } from 'ioredis';
import pg from 'pg';
import { TEST_ENV } from './test-env.js';

/**
 * Vitest global setup for the e2e tests: makes sure the test database exists and has every
 * migration applied, using the same `prisma migrate deploy` that production runs.
 */
export default async function setup(): Promise<void> {
  const url = new URL(TEST_ENV.DATABASE_URL);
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
    env: { ...process.env, DATABASE_URL: TEST_ENV.DATABASE_URL },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  // Start every run with empty tables (allowed only in a *_test database; see above).
  const db = new pg.Client({ connectionString: TEST_ENV.DATABASE_URL });
  await db.connect();
  try {
    await db.query(
      'TRUNCATE users, staff, phone_codes, audit_events, vehicles RESTART IDENTITY CASCADE',
    );
    // Truck types made by tests are named "Test …"; the 15 from the migration stay.
    await db.query(`DELETE FROM truck_types WHERE name LIKE 'Test %'`);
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
