import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Rolldown } from 'tsdown';
import { expect, it } from 'vitest';
import webpack from 'webpack';

function isBareImport(id: string): boolean {
  return !path.isAbsolute(id) && /^[a-z@]/i.test(id);
}

async function buildLibrary(source: string): Promise<string> {
  const library = await Rolldown.rolldown({
    input: fileURLToPath(new URL(source, import.meta.url)),
    external: isBareImport,
  });
  try {
    const { output } = await library.generate({ format: 'esm' });
    return output[0].code;
  } finally {
    await library.close();
  }
}

it.each([
  ['../src/evaluatorHelpers.ts', 'pdf-parse'],
  ['../src/assertions/sql.ts', 'node-sql-parser'],
])('bundles %s without installing the optional %s parser', async (source, parser) => {
  const code = await buildLibrary(source);

  const consumer = await Rolldown.rolldown({
    input: 'virtual:consumer',
    external: (id) => id !== 'virtual:consumer' && id !== parser,
    plugins: [
      {
        name: 'consumer-without-optional-parser',
        resolveId(id) {
          if (id === parser) {
            throw new Error(`${parser} is not installed in this consumer`);
          }
          return id === 'virtual:consumer' ? id : null;
        },
        load(id) {
          return id === 'virtual:consumer' ? code : null;
        },
      },
    ],
  });
  try {
    const { output } = await consumer.generate({ format: 'esm' });
    expect(output[0].code.length).toBeGreaterThan(0);
  } finally {
    await consumer.close();
  }
});

it('loads the installed SQL parser after consumer Webpack bundling', async () => {
  const code = await buildLibrary('../src/util/parserPackages.ts');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-webpack-'));
  let deployed: string | undefined;
  try {
    const entry = path.join(directory, 'library.mjs');
    fs.writeFileSync(entry, code);
    await new Promise<void>((resolve, reject) => {
      webpack(
        {
          mode: 'development',
          context: directory,
          entry,
          target: 'node',
          externals: [
            ({ request }, callback) => {
              if (request === 'node-sql-parser') {
                callback(new Error('node-sql-parser is unavailable at build time'));
              } else if (request && isBareImport(request)) {
                callback(null, `commonjs ${request}`);
              } else {
                callback();
              }
            },
          ],
          devtool: false,
          output: { path: directory, filename: 'consumer.cjs', library: { type: 'commonjs2' } },
        },
        (error, stats) => {
          if (error) {
            reject(error);
          } else if (!stats || stats.hasErrors()) {
            reject(new Error(stats?.toString({ all: false, errors: true }) ?? 'No Webpack stats'));
          } else {
            resolve();
          }
        },
      );
    });
    // Deploy alongside the installed peer and remove the original build path.
    deployed = fs.mkdtempSync(path.join(root, 'node_modules', '.promptfoo-webpack-'));
    const target = path.join(deployed, 'consumer.cjs');
    fs.copyFileSync(path.join(directory, 'consumer.cjs'), target);
    fs.rmSync(directory, { recursive: true });

    const { importParser } = createRequire(import.meta.url)(
      target,
    ) as typeof import('../src/util/parserPackages');
    expect(await importParser('node-sql-parser')).toHaveProperty(
      'default.Parser',
      expect.any(Function),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    if (deployed) {
      fs.rmSync(deployed, { recursive: true, force: true });
    }
  }
});
