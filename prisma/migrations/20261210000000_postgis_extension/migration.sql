-- PostGIS lives in its own schema so Prisma never sees its tables (spatial_ref_sys) as drift.
CREATE SCHEMA IF NOT EXISTS extensions;

-- Stop with a clear message if PostGIS was already installed somewhere else (for example by an
-- old local Docker volume): IF NOT EXISTS below would otherwise skip it silently.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'postgis' AND n.nspname <> 'extensions'
  ) THEN
    RAISE EXCEPTION 'PostGIS is installed outside the "extensions" schema. On a local database with no data, run: DROP EXTENSION postgis; then migrate again.';
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;

-- New connections can use geography and ST_* functions without the schema prefix.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path TO public, extensions', current_database());
END $$;
