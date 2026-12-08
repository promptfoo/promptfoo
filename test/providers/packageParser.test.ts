import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { isPackagePath, loadFromPackage } from '../../src/providers/packageParser';
import { removeTempDir } from '../util/utils';

let basePath: string;
let entry: string;

beforeAll(async () => {
  basePath = await mkdtemp(path.join(await realpath(tmpdir()), 'promptfoo-package-provider-'));
  const directory = path.join(basePath, 'node_modules', '@fixture', 'providers');
  entry = path.join(directory, 'providers.mjs');
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: '@fixture/providers',
      main: './broken.mjs',
      exports: {
        '.': { import: './providers.mjs' },
        './dual': { import: './providers.mjs', require: './broken.mjs' },
        './require-only': { require: './providers.mjs' },
        './broken': { default: './broken.mjs' },
      },
    }),
  );
  await writeFile(
    entry,
    `
    class Provider {
      constructor({ config }) { this.prefix = config.prefix; }
      id() { return 'fixture'; }
      async callApi(text) { return { output: this.prefix + text }; }
    }
    export const nested = { Provider };
  `,
  );
  await writeFile(path.join(directory, 'broken.mjs'), 'throw new Error("bad initialization");');
  const flags = path.join(basePath, 'node_modules', 'legacy-flags');
  await mkdir(flags);
  await writeFile(path.join(flags, 'package.json'), '{"main":"./flags.cjs"}');
  await writeFile(path.join(flags, 'flags.cjs'), 'exports.enabled = false;');
});

afterAll(() => removeTempDir(basePath));

it('recognizes a package reference at the start of a string', () => {
  expect(isPackagePath('package:@fixture/providers:enabled')).toBe(true);
  expect(isPackagePath('output === "package:name:field"')).toBe(false);
  expect(isPackagePath(null)).toBe(false);
});

it.each(['', '/dual', '/require-only'])(
  'runs a nested constructor from @fixture/providers%s under the suite base path',
  async (subpath) => {
    const provider = await loadApiProvider(`package:@fixture/providers${subpath}:nested.Provider`, {
      basePath,
      options: { config: { prefix: 'configured ' } },
    });
    await expect(provider.callApi('input')).resolves.toMatchObject({ output: 'configured input' });
  },
);

it('loads a false export via CommonJS main and diagnoses it when requested as a provider', async () => {
  const ref = 'package:legacy-flags:enabled';
  await expect(loadFromPackage(ref, basePath)).resolves.toBe(false);
  await expect(loadApiProvider(ref, { basePath })).rejects.toThrow(
    ref + ' must export a provider constructor. Received: boolean',
  );
});

it.each([
  [
    'package:@fixture/providers',
    /Invalid package format: package:@fixture\/providers.*Expected format/,
  ],
  ['package::Provider', /Invalid package format: package::Provider/],
  [
    'package:@fixture/providers/broken:Provider',
    /Failed to import module: @fixture\/providers\/broken.*bad initialization/,
  ],
])('diagnoses %s', async (ref, error) => {
  await expect(loadApiProvider(String(ref), { basePath })).rejects.toThrow(error);
});

it('identifies the missing installation or the missing export in an installed package', async () => {
  await expect(loadApiProvider('package:@fixture/missing:Provider', { basePath })).rejects.toThrow(
    "Package not found: @fixture/missing. Make sure it's installed in " + basePath,
  );
  await expect(
    loadApiProvider('package:@fixture/providers:nested.Missing', { basePath }),
  ).rejects.toThrow('Could not find entity: nested.Missing in module: ' + entry);
});
