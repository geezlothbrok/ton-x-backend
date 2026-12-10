-- Runs once, when the database volume is first created.
-- The migrations own the PostGIS setup (prisma/migrations/*_postgis_extension), and this
-- matches it so a fresh volume looks the same: PostGIS in its own "extensions" schema.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;
