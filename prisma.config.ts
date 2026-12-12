import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env by itself. Load it for local work; values already set in
// the shell (tests, CI, the hosting platform) win, because loadEnvFile never overwrites them.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Optional on purpose: `prisma generate` (run on install and in the Docker build) needs no
  // database. Migrate commands fail with a clear message when it is missing. Migrations run
  // as the owner (MIGRATE_DATABASE_URL) when the API has its own restricted user (D-104).
  datasource: { url: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL },
});
