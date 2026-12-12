import type pg from 'pg';

/** A role name we put into SQL ourselves: lower case, digits and underscores only. */
const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Gives the API's own database user what it needs and nothing more (D-042, D-104). Run by
 * the owner (the user that runs migrations) after every `prisma migrate deploy`, since new
 * tables need their rights too. Safe to run again.
 *
 * - Every table: read, add, change and delete rows.
 * - `audit_events`: read, add, and delete only what the database's own guard allows (older
 *   than 90 days, for the deletion job); never change.
 * - `_prisma_migrations`: nothing. PostGIS (schema `extensions`): use its types and
 *   functions, read its table.
 * - It owns nothing, so it cannot change or drop tables, switch off the audit guard or
 *   create anything (PostgreSQL 15+ gives no CREATE on `public` by default).
 */
export async function grantAppUser(db: pg.Client, role: string): Promise<void> {
  if (!ROLE.test(role)) throw new Error(`Not a usable role name: "${role}"`);
  const found = await db.query<{ super: boolean }>(
    'SELECT rolsuper AS super FROM pg_roles WHERE rolname = $1',
    [role],
  );
  if (!found.rowCount)
    throw new Error(
      `Role "${role}" does not exist. Create it first (with a password, from your database console or psql): CREATE ROLE ${role} LOGIN PASSWORD '…';`,
    );
  if (found.rows[0].super) throw new Error(`Role "${role}" is a superuser: use an ordinary role`);
  const { rows } = await db.query<{ me: string; db: string }>(
    'SELECT current_user AS me, current_database() AS db',
  );
  if (rows[0].me === role) throw new Error('Run this as the owner, not as the app user');
  const r = db.escapeIdentifier(role);
  // PostGIS lives in its own schema (the first migration): its types and functions are used,
  // its one table only read.
  const postgis = await db.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'extensions'`);
  await db.query('BEGIN');
  try {
    for (const sql of [
      `GRANT CONNECT ON DATABASE ${db.escapeIdentifier(rows[0].db)} TO ${r}`,
      `GRANT USAGE ON SCHEMA public TO ${r}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${r}`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${r}`,
      `REVOKE ALL ON TABLE public._prisma_migrations FROM ${r}`,
      `REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.audit_events FROM ${r}`,
      ...(postgis.rowCount
        ? [
            `GRANT USAGE ON SCHEMA extensions TO ${r}`,
            `GRANT SELECT ON ALL TABLES IN SCHEMA extensions TO ${r}`,
          ]
        : []),
    ])
      await db.query(sql);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  }
}

/**
 * Whether the API's database user has more rights than it should: a superuser, or the owner
 * of the audit log (who could switch its guard off). Production refuses to start on either.
 */
export async function tooPowerful(
  rowsOf: (sql: string) => Promise<{ super: boolean; owns: boolean }[]>,
): Promise<'superuser' | 'owner' | null> {
  const [me] = await rowsOf(`
    SELECT r.rolsuper AS super,
      EXISTS (SELECT 1 FROM pg_class c WHERE c.relname = 'audit_events'
        AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owns
    FROM pg_roles r WHERE r.rolname = current_user`);
  if (me?.super) return 'superuser';
  if (me?.owns) return 'owner';
  return null;
}
