/**
 * Gives the API's database user its rights (D-104). Run after every migration, as the owner:
 *
 *   MIGRATE_DATABASE_URL=postgresql://owner@host/tonx APP_DB_USER=tonx_app pnpm db:grants
 *
 * (both can also be in `.env`). The app user must exist already; its password is set where
 * it is created (database console or psql) and only goes into the API's DATABASE_URL.
 */
import { existsSync } from 'node:fs';
import pg from 'pg';
import { grantAppUser } from '../database/app-user.js';

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const url = process.env.MIGRATE_DATABASE_URL;
  const role = process.env.APP_DB_USER ?? '';
  if (!url) throw new Error('Set MIGRATE_DATABASE_URL to the owner (migrations) connection');
  if (!role) throw new Error('Set APP_DB_USER to the API’s database user');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await grantAppUser(db, role);
    console.log(`Rights given to "${role}".`);
  } finally {
    await db.end();
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
