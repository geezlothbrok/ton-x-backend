import pg from 'pg';
import { grantAppUser, tooPowerful } from '../../src/database/app-user.js';
import { TEST_ENV } from '../setup/test-env.js';

/**
 * The API's own database user (D-104): everything the app does works as it (the whole e2e
 * run connects as it); here, what it must never be able to do.
 */
describe('the API database user (e2e)', () => {
  const app = new pg.Client({ connectionString: TEST_ENV.DATABASE_URL });
  const owner = new pg.Client({ connectionString: TEST_ENV.MIGRATE_DATABASE_URL });
  const rowsOf = (c: pg.Client) => (sql: string) =>
    c.query<{ super: boolean; owns: boolean }>(sql).then((r) => r.rows);

  beforeAll(async () => {
    await app.connect();
    await owner.connect();
  });
  afterAll(async () => {
    await app.end();
    await owner.end();
  });

  it('reads and writes rows, and uses PostGIS', async () => {
    await expect(app.query('SELECT count(*) FROM users')).resolves.toBeDefined();
    const { rows } = await app.query<{ m: number }>(
      `SELECT round(ST_Distance('SRID=4326;POINT(-0.2 5.5)'::geography,
        'SRID=4326;POINT(-0.2 5.6)'::geography))::int AS m`,
    );
    expect(rows[0].m).toBeGreaterThan(11_000);
  });

  it('cannot change, empty or unguard the audit log, nor change the schema', async () => {
    const no = (sql: string, why: RegExp) => expect(app.query(sql)).rejects.toThrow(why);
    await no(`UPDATE audit_events SET action = 'x' WHERE false`, /permission denied/);
    await no('TRUNCATE audit_events', /permission denied/);
    await no('ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_change', /must be owner/);
    await no('DROP TRIGGER audit_events_no_change ON audit_events', /must be owner/);
    await no('DROP TABLE users', /must be owner/);
    await no('CREATE TABLE sneaky (id int)', /permission denied for schema public/);
    await no('SELECT * FROM _prisma_migrations', /permission denied/);
    await no(`DELETE FROM extensions.spatial_ref_sys WHERE false`, /permission denied/);
    // Deleting young audit records is refused by the guard for this user too: the
    // retention test checks it, as the e2e run connects as this user.
  });

  it('is not too powerful; the owner is, which production refuses', async () => {
    await expect(tooPowerful(rowsOf(app))).resolves.toBeNull();
    await expect(tooPowerful(rowsOf(owner))).resolves.not.toBeNull();
  });

  it('gives rights only to an ordinary role that exists, as the owner', async () => {
    await expect(grantAppUser(owner, 'bad name; DROP TABLE users')).rejects.toThrow(
      /Not a usable role name/,
    );
    await expect(grantAppUser(owner, 'tonx_nobody_here')).rejects.toThrow(/does not exist/);
    const { rows } = await owner.query<{ me: string }>('SELECT current_user AS me');
    await expect(grantAppUser(owner, rows[0].me)).rejects.toThrow(/superuser|owner/);
    await expect(grantAppUser(app, TEST_ENV.APP_DB_USER)).rejects.toThrow(/as the owner/);
  });
});
