import { configDefaults, defineConfig } from 'vitest/config';
import { TEST_ENV } from './test/setup/test-env.js';

/**
 * Files that change values every other file depends on (Settings: the discount limit, the
 * search distances, the fee day; Pricing: our fee and the prices every quote checks) or
 * count everything in the database (Reports), or read the texts and emails an outbox sent
 * (any running copy of the app may send them: caller texts, Team invites). They run
 * after all the other files, one at a time, so nothing else sees their changes.
 */
const ALONE = ['test/alone/**/*.e2e-spec.ts'];
/** Agent worktrees live under .claude/worktrees: their copies of the tests are not ours. */
const WORKTREES = ['.claude/**'];

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    // Creates tonx_test if needed and applies all migrations before any test runs.
    globalSetup: ['./test/setup/test-database.ts'],
    // Set before any module is imported: ConfigModule.forRoot() validates the environment
    // at import time, so values assigned inside beforeAll() would arrive too late.
    env: { ...TEST_ENV },
    // Each file starts the whole API and signs people in (password hashing included); with
    // ~35 files at once on a busy machine, Vitest's 5 s per test and 10 s per hook were too
    // tight and failed tests that pass on a rerun. These are ceilings, not waits: a test
    // still finishes as soon as it is done, and every assertion is unchanged.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'e2e',
          include: ['**/*.e2e-spec.ts'],
          exclude: [...configDefaults.exclude, ...WORKTREES, ...ALONE],
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e-alone',
          include: ALONE,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
