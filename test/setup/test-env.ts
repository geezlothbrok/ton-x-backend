/**
 * Environment for the e2e tests. They run against their own database, tonx_test, on the
 * same local Postgres, so tests can create and delete rows without touching dev data.
 */
export const TEST_ENV = {
  NODE_ENV: 'test',
  APP_VERSION: '9.9.9-test',
  CORS_ORIGINS: 'http://localhost:5173',
  SWAGGER_ENABLED: 'true',
  // The API connects as its own restricted user, as in production (D-104); setup, migrations
  // and tests that check the schema directly use the owner.
  DATABASE_URL: 'postgresql://tonx_app_test:tonx_app_test_only@localhost:5432/tonx_test',
  MIGRATE_DATABASE_URL: 'postgresql://tonx:tonx_local_dev@localhost:5432/tonx_test',
  APP_DB_USER: 'tonx_app_test',
  REDIS_URL: 'redis://localhost:6380/1',
  // Test-only values; never used anywhere else.
  AUTH_ACCESS_SECRET: 'test-access-secret-0123456789abcdefghijklmnop',
  AUTH_HASH_SECRET: 'test-hash-secret-0123456789abcdefghijklmnopqr',
  AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  // Made-up Google client IDs: tokens are signed by the tests' own key (test/setup/google.ts).
  GOOGLE_CLIENT_IDS:
    'test-web-client.apps.googleusercontent.com,test-ios-client.apps.googleusercontent.com',
  // Test-only token for GET /metrics (D-115).
  METRICS_TOKEN: 'test-metrics-token-0123456789abcdefghij',
  SMS_PROVIDER: 'log',
  EMAIL_PROVIDER: 'log',
  // Pushes never leave the machine in tests, even when the dev .env sends real ones.
  PUSH_PROVIDER: 'log',
  FCM_SERVICE_ACCOUNT_FILE: '',
  // Distances and place search never reach Google in tests, even when the dev .env has a key.
  MAPS_PROVIDER: 'estimate',
  GOOGLE_MAPS_API_KEY: '',
  ADMIN_APP_URL: 'http://localhost:5173',
  COOKIE_SECURE: 'false',
  // Lets each test file use its own X-Forwarded-For address, so rate limits stay per file.
  TRUST_PROXY: 'loopback',
  // Local SeaweedFS from docker-compose, in its own bucket so tests never touch dev files.
  STORAGE_ENDPOINT: 'http://127.0.0.1:8333',
  STORAGE_BUCKET: 'tonx-test',
  STORAGE_ACCESS_KEY: 'tonx_local',
  STORAGE_SECRET_KEY: 'tonx_local_dev_storage',
  STORAGE_CREATE_BUCKET: 'true',
  // Tests change rows and read straight away; they catch up on every read.
  READ_CATCH_UP_MS: '0',
  // Reminders would land in other files' drivers; the tests call the sweeps themselves.
  REMINDERS: 'off',
  REQUEST_LOG: 'off',
  RETENTION: 'off',
} as const;
