import { defineConfig } from 'vitest/config';
import { TEST_ENV } from './test/setup/test-env.js';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Creates tonx_test if needed and applies all migrations before any test runs.
    globalSetup: ['./test/setup/test-database.ts'],
    // Set before any module is imported: ConfigModule.forRoot() validates the environment
    // at import time, so values assigned inside beforeAll() would arrive too late.
    env: { ...TEST_ENV },
  },
});
