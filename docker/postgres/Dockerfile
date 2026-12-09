# PostgreSQL 17 + PostGIS 3 for local development.
# Built from the official multi-arch postgres image (native on Apple Silicon and x86),
# installing PostGIS from the official Debian/PGDG packages already configured in that image.
FROM postgres:17-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-17-postgis-3 \
  && rm -rf /var/lib/apt/lists/*

# Enables the extension in the default database on first start.
COPY init/01-postgis.sql /docker-entrypoint-initdb.d/
