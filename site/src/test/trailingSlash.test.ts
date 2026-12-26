import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';
import siteConfig from '../../docusaurus.config';

const root = path.resolve(__dirname, '../..');
const config = 'docusaurus.config.ts';
const asset =
  /\.(?:png|jpe?g|gif|svg|webp|ico|pdf|zip|mp4|mp3|css|js|json|xml|txt|ya?ml|csv|woff2?|ttf|otf|map)$/i;

// Markdown links and Docusaurus <Link to> are normalized at render time.
// Literal hrefs (including banner HTML), redirects and config routes can incur a 308.
const href = /\bhref\s*=\s*\{?\s*(['"`])(\/(?!\/)[^'"`\s]*)\1/g;
const redirect = /<Redirect\b[^>]*?\bto\s*=\s*\{?\s*(['"`])(\/(?!\/)[^'"`\s]*)\1/g;
const configRoute = /\b(?:to|href):\s*(['"`])(\/(?!\/)[^'"`\s]*)\1/g;

it('uses canonical trailing slashes on internal page links', () => {
  const files = globSync('{blog,docs,src}/**/*.{md,mdx,ts,tsx,js,jsx}', {
    cwd: root,
    exclude: ['**/*.test.{ts,tsx,js,jsx}', '**/{node_modules,build,coverage}/**'],
  });
  expect(files.length).toBeGreaterThan(0);
  const violations: string[] = [];
  for (const file of [...files, config]) {
    const text = readFileSync(path.join(root, file), 'utf8');
    const patterns = file === config ? [href, redirect, configRoute] : [href, redirect];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const [pathname] = match[2].split(/[?#]/);
        if (!pathname.endsWith('/') && !asset.test(pathname)) {
          const line = text.slice(0, match.index).split('\n').length;
          violations.push(`${file}:${line} ${match[0]}`);
        }
      }
    }
  }
  expect(violations, 'Add a trailing slash or use a Docusaurus <Link to>').toEqual([]);
});

// Also check routes built from helpers, which need not appear as literals in the source.
it('uses canonical internal destinations in the loaded site config', () => {
  function checkRoutes(value: unknown) {
    if (!value || typeof value !== 'object') {
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if ((key === 'to' || key === 'href') && typeof item === 'string' && /^\/(?!\/)/.test(item)) {
        const [pathname] = item.split(/[?#]/);
        if (!asset.test(pathname)) {
          expect(pathname).toMatch(/\/$/);
        }
      } else {
        checkRoutes(item);
      }
    }
  }
  checkRoutes(siteConfig);
});
