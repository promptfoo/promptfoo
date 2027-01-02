import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { playwright } from '@vitest/browser-playwright';
import { transformWithOxc } from 'vite';
import { defineConfig } from 'vitest/config';
import siteConfig from './docusaurus.config';
import { routerPath } from './src/test/storeRouter';

const require = createRequire(import.meta.url);

declare module 'vitest/browser' {
  interface BrowserCommands {
    tap(selector: string): Promise<void>;
  }
}

export default defineConfig({
  define: {
    __MERMAID_SITE_CONFIG__: JSON.stringify(siteConfig.themeConfig!.mermaid),
    __DOCUSAURUS_MERMAID_LAYOUT_ELK_ENABLED__: 'false',
  },
  resolve: {
    alias: {
      // Use the same router for hooks and their provider without bundling the Node helper.
      '@docusaurus/router': routerPath,
      '@site/src/test/storeRouter': routerPath,
      '@docusaurus/ErrorBoundary': require.resolve(
        '@docusaurus/core/lib/client/exports/ErrorBoundary.js',
      ),
      '@docusaurus/ExecutionEnvironment': require.resolve(
        '@docusaurus/core/lib/client/exports/ExecutionEnvironment.js',
      ),
      '@docusaurus/Link': fileURLToPath(
        new URL('./src/test/docusaurusLinkStub.tsx', import.meta.url),
      ),
      '@theme/Error': fileURLToPath(
        new URL('./src/test/mermaidBrowserRuntime.tsx', import.meta.url),
      ),
      '@docusaurus/theme-common': fileURLToPath(
        new URL('./src/test/mermaidBrowserRuntime.tsx', import.meta.url),
      ),
    },
  },
  optimizeDeps: {
    include: ['react/jsx-runtime'],
    exclude: [
      '@docusaurus/theme-mermaid',
      '@docusaurus/ErrorBoundary',
      '@docusaurus/ExecutionEnvironment',
    ],
  },
  plugins: [
    {
      name: 'docusaurus-browser-jsx',
      enforce: 'pre',
      transform(code, id) {
        // Published Docusaurus components contain JSX in .js files.
        if (/node_modules\/@docusaurus\/(?:theme-mermaid|core)\/.*\.js(?:\?|$)/.test(id)) {
          return transformWithOxc(code, id, { lang: 'jsx', jsx: { runtime: 'automatic' } });
        }
      },
    },
  ],
  test: {
    include: ['src/**/*.browser.tsx'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({ contextOptions: { hasTouch: true } }),
      instances: [{ browser: 'chromium' }],
      commands: {
        tap: ({ iframe }, selector: string) => iframe.locator(selector).tap(),
      },
    },
  },
});
