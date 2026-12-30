import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { playwright } from '@vitest/browser-playwright';
import { transformWithOxc } from 'vite';
import { defineConfig } from 'vitest/config';
import siteConfig from './docusaurus.config';

const require = createRequire(import.meta.url);
const footerLink = fileURLToPath(new URL('./src/test/footerLinkStub.tsx', import.meta.url));

declare module 'vitest/browser' {
  interface BrowserCommands {
    tap(selector: string): Promise<void>;
  }
}

export default defineConfig({
  define: {
    __FOOTER_CONFIG__: JSON.stringify(siteConfig.themeConfig!.footer),
    __MERMAID_SITE_CONFIG__: JSON.stringify(siteConfig.themeConfig!.mermaid),
    __DOCUSAURUS_MERMAID_LAYOUT_ELK_ENABLED__: 'false',
  },
  resolve: {
    alias: {
      '@site': fileURLToPath(new URL('.', import.meta.url)),
      '@docusaurus/Link': fileURLToPath(
        new URL('./src/test/docusaurusLinkStub.tsx', import.meta.url),
      ),
      '@theme/Logo': footerLink,
      '@theme/Footer/LinkItem': footerLink,
      '@docusaurus/ErrorBoundary': require.resolve(
        '@docusaurus/core/lib/client/exports/ErrorBoundary.js',
      ),
      '@docusaurus/ExecutionEnvironment': require.resolve(
        '@docusaurus/core/lib/client/exports/ExecutionEnvironment.js',
      ),
      '@theme/Error': fileURLToPath(
        new URL('./src/test/docusaurusBrowserRuntime.tsx', import.meta.url),
      ),
      '@docusaurus/theme-common': fileURLToPath(
        new URL('./src/test/docusaurusBrowserRuntime.tsx', import.meta.url),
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
