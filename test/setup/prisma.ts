import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { TEST_ENV } from './test-env.js';

/** A Prisma client on the test database, for tests that check the schema directly. */
export function testPrisma(): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_ENV.DATABASE_URL }) });
}

let n = 0;
/** A phone number no other test uses: +23320 + 7 digits from the time and a counter. */
export function uniquePhone(): string {
  n += 1;
  const digits = String((Date.now() % 100_000) * 100 + (n % 100)).padStart(7, '0');
  return `+23320${digits}`;
}
