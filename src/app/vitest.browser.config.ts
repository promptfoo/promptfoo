import { playwright } from '@vitest/browser-playwright';
import appConfig from './vite.config.ts';

// Chromium retains a non-hovering pointer after CDP touch emulation is disabled.
const touchSuite = 'src/pages/media/Media.browser.tsx';

export default {
  ...appConfig,
  optimizeDeps: {
    ...appConfig.optimizeDeps,
    include: [
      ...(appConfig.optimizeDeps?.include ?? []),
      'react-dom/client',
      '@testing-library/react',
    ],
  },
  server: {
    ...appConfig.server,
    port: 0,
  },
  test: {
    globals: false,
    css: true,
    include: ['src/**/*.browser.{ts,tsx}'],
    testTimeout: process.env.CI ? 20_000 : 30_000,
    hookTimeout: process.env.CI ? 20_000 : 30_000,
    teardownTimeout: 10_000,
    sequence: {
      shuffle: true,
    },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [
        { browser: 'chromium', exclude: [touchSuite] },
        { browser: 'chromium', name: 'chromium (touch)', include: [touchSuite] },
      ],
      viewport: {
        width: 1280,
        height: 720,
      },
    },
  },
};
