// @vitest-environment node
import { fileURLToPath } from 'node:url';

import { build, normalizePath } from 'vite';
import { expect, it } from 'vitest';
import { vendorCodeSplittingGroups } from './vite.shared';

it('selects the browser implementations only for their corresponding backend modules', async () => {
  const src = (file: string) =>
    normalizePath(fileURLToPath(new URL(`../${file}`, import.meta.url)));
  const resolved: (string | undefined)[] = [];
  await build({
    root: src('app'),
    logLevel: 'silent',
    build: { write: false, lib: { entry: src('util/createHash.browser.ts'), formats: ['es'] } },
    plugins: [
      {
        name: 'probe',
        async buildStart() {
          for (const [source, importer] of [
            ['./logger', 'remoteScoring.ts'],
            ['./createHash', 'util/database.ts'],
            ['./logger', 'util/database.ts'],
          ]) {
            resolved.push((await this.resolve(source, src(importer)))?.id);
          }
        },
      },
    ],
  });
  expect(resolved).toEqual([
    src('logger.browser.ts'),
    src('util/createHash.browser.ts'),
    undefined,
  ]);
});

it('groups heavy dependencies while leaving Prism with its consumers', () => {
  const group = (pkg: string) =>
    vendorCodeSplittingGroups.find(({ test }) => test.test(`/node_modules/${pkg}/index.js`))?.name;
  for (const [left, right] of [
    ['react', 'react-dom'],
    ['recharts', 'chart.js'],
    ['react-markdown', 'remark-gfm'],
    ['js-yaml', 'diff'],
  ]) {
    expect(group(left)).toBeDefined();
    expect(group(right)).toBe(group(left));
  }
  expect(group('prismjs')).toBeUndefined();
});
