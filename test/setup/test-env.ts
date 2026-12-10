/**
 * Environment for the e2e tests. They run against their own database, tonx_test, on the
 * same local Postgres, so tests can create and delete rows without touching dev data.
 */
export const TEST_ENV = {
  NODE_ENV: 'test',
  APP_VERSION: '9.9.9-test',
  CORS_ORIGINS: 'http://localhost:5173',
  SWAGGER_ENABLED: 'true',
  DATABASE_URL: 'postgresql://tonx:tonx_local_dev@localhost:5432/tonx_test',
  REDIS_URL: 'redis://localhost:6380/1',
} as const;
