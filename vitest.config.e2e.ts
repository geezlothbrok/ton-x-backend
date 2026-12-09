import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Set before any module is imported: ConfigModule.forRoot() validates the environment
    // at import time, so values assigned inside beforeAll() would arrive too late.
    env: {
      NODE_ENV: 'test',
      APP_VERSION: '9.9.9-test',
      CORS_ORIGINS: 'http://localhost:5173',
      SWAGGER_ENABLED: 'true',
      DATABASE_URL: 'postgresql://tonx:tonx_local_dev@localhost:5432/tonx',
      REDIS_URL: 'redis://localhost:6380',
    },
  },
});
