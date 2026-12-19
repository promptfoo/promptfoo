import { configDefaults, defineConfig } from 'vitest/config';
import { commonTestConfig } from './scripts/commonTestConfig.mjs';
import OpenCodeLauncherReporter from './scripts/opencodeLauncherReporter';

export default defineConfig({
  test: {
    ...commonTestConfig(),
    // Preserve standard output and annotations while locating incomplete Windows launcher suites.
    reporters: [
      ...configDefaults.reporters,
      ...((process.platform === 'win32' && process.env.CI) ||
      process.env.OPENCODE_LAUNCHER_CHILD === '1'
        ? [new OpenCodeLauncherReporter()]
        : []),
      ...(process.env.PROMPTFOO_TEST_REPORT ? (['json'] as const) : []),
    ],
    outputFile: process.env.PROMPTFOO_TEST_REPORT
      ? { json: process.env.PROMPTFOO_TEST_REPORT }
      : undefined,
    exclude: ['**/*.integration.test.ts', '**/node_modules/**', 'test/smoke/**'],
    globals: false,
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],

    // Keep successful backend unit-test runs focused on failures. Set
    // PROMPTFOO_TEST_SHOW_OUTPUT=true when debugging stdout/stderr from tests.
    silent: process.env.PROMPTFOO_TEST_SHOW_OUTPUT !== 'true',
    execArgv: [
      '--max-old-space-size=3072', // 3GB per worker - generous but bounded
    ],

    // Timeouts to prevent stuck tests from hanging forever
    testTimeout: 30_000, // 30s per test
    hookTimeout: 30_000, // 30s for beforeAll/afterAll hooks
    teardownTimeout: 10_000, // 10s for cleanup

    // Fail fast on first error in CI, continue locally for full picture
    bail: process.env.CI ? 1 : 0,

    // Coverage configuration
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: [
        'src/**/*.d.ts',
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/__mocks__/**',
        'src/app/**', // Frontend workspace has its own coverage
        'src/entrypoint.ts',
        'src/main.ts',
        'src/migrate.ts',
      ],
    },
  },
});
