import { randomInt } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { TEST_ENV } from './test-env.js';

/**
 * A Prisma client on the test database as its owner, for tests that check the schema
 * directly or need rights the API's own user does not have (D-104).
 */
export function testPrisma(): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: TEST_ENV.MIGRATE_DATABASE_URL }),
  });
}

/**
 * A random Ghana mobile number (+2332 and 8 digits: 100 million choices), so test files
 * running side by side do not pick the same one. Each run starts from empty tables.
 */
export function uniquePhone(): string {
  return `+2332${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
}
