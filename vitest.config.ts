import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/test/devnet/**'],
        },
      },
      {
        test: {
          name: 'devnet',
          environment: 'node',
          include: ['packages/*/test/devnet/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**'],
          testTimeout: 240_000,
          hookTimeout: 240_000,
          retry: 1,
          // Public RPC endpoints rate limit aggressively. Devnet tests run one
          // file and one test at a time so a whole suite is not thrown by 429s.
          fileParallelism: false,
          maxConcurrency: 1,
          sequence: { concurrent: false },
        },
      },
    ],
  },
});
