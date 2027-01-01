import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { register } from 'tsx/cjs/api';
import { tsImport } from 'tsx/esm/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const name = '@huggingface/transformers';
let directory: string;
let tsconfig: string;
let unregister: () => void;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transformers-sdk-'));
  tsconfig = path.join(directory, 'tsconfig.json');
  fs.mkdirSync(path.join(directory, 'dist'));
  // Both the CommonJS version check and ESM import must see this test's SDK.
  const paths = { [name]: [path.join(directory, 'dist/index.mjs')] };
  fs.writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { paths } }));
  vi.stubEnv('TSX_TSCONFIG_PATH', tsconfig);
  unregister = register();
});

afterEach(() => {
  unregister();
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function load(version: string | null, source: string) {
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version }));
  fs.writeFileSync(path.join(directory, 'dist/index.mjs'), source);
  // Import outside Vitest's module factory so Node's actual error reaches the loader.
  const { loadTransformers }: typeof import('../../src/providers/transformersAvailability') =
    await tsImport('../../src/providers/transformersAvailability.ts', {
      parentURL: import.meta.url,
      tsconfig,
    });
  return loadTransformers();
}

it('loads a compatible SDK at the lower version boundary', async () => {
  const sdk = await load('4.0.0', 'export function pipeline() {}');
  expect(sdk.pipeline).toBeTypeOf('function');
});

it.each(['3.8.1', '5.0.0', 'not-a-version', null])(
  'rejects unsupported version %s before importing it',
  async (version) => {
    await expect(load(version, 'throw new Error("Imported unsupported SDK")')).rejects.toThrow(
      'found ' + (version ?? 'unknown'),
    );
  },
);

it('reports the missing transitive runtime', async () => {
  await expect(load('4.3.0', 'import "./missing-runtime.mjs"')).rejects.toMatchObject({
    code: 'ERR_MODULE_NOT_FOUND',
    message: expect.stringContaining('missing-runtime.mjs'),
  });
});

it('preserves errors from malformed nested metadata', async () => {
  fs.writeFileSync(path.join(directory, 'dist/package.json'), '{');
  await expect(load('4.0.0', 'export function pipeline() {}')).rejects.toThrow(SyntaxError);
});

it('preserves native initialization errors', async () => {
  await expect(load('4.3.0', 'throw new Error("native runtime unavailable")')).rejects.toThrow(
    'native runtime unavailable',
  );
});

it('offers the local and global co-install commands for a missing SDK entry', async () => {
  const source = `
    import { createRequire } from 'node:module';
    createRequire(import.meta.url).resolve('${name}/missing-entry', { paths: [] });
  `;
  await expect(load('4.3.0', source)).rejects.toThrow(
    /npm install promptfoo @huggingface\/transformers@\^4\.0\.0.*npm install -g promptfoo @huggingface\/transformers@\^4\.0\.0/,
  );
});
