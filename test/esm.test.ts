import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { clearWrapperDirCache, getWrapperDir, importModule, isCjsInEsmError } from '../src/esm';
import logger from '../src/logger';
import { parsePackageProvider } from '../src/providers/packageParser';
import { TestCaseSchema } from '../src/types/index';
import { setupTempFiles } from './util/tempFiles';

const files = setupTempFiles("promptfoo-O'Brien-");
const { write } = files;
afterEach(() => vi.restoreAllMocks());

it('locates each installed language wrapper', () => {
  clearWrapperDirCache();
  for (const [language, extension] of [
    ['python', 'py'],
    ['golang', 'go'],
    ['ruby', 'rb'],
  ] as const) {
    expect(fs.existsSync(path.join(getWrapperDir(language), 'wrapper.' + extension))).toBe(true);
  }
});

it.each([
  ['import-only', { '.': { import: './entry.mjs' } }],
  ['default', { '.': { default: './entry.mjs' } }],
  ['shorthand', { '.': './entry.mjs' }],
  ['string', './entry.mjs'],
  ['main', undefined],
] as const)('loads a scoped package provider via its %s entry', async (name, exports) => {
  const pkg = '@fixture/' + name;
  const root = 'node_modules/' + pkg + '/';
  write(root + 'package.json', JSON.stringify({ name: pkg, main: './legacy.cjs', exports }));
  write(root + 'entry.mjs', "export class Provider { id() { return 'esm'; } }");
  write(root + 'legacy.cjs', "exports.Provider = class { id() { return 'cjs'; } }");

  const provider = await parsePackageProvider('package:' + pkg + ':Provider', files.directory, {});
  expect(provider.id()).toBe(name === 'main' ? 'cjs' : 'esm');
});

it('reports the missing package and the directory searched for the provider', async () => {
  await expect(
    parsePackageProvider('package:@fixture/missing:Provider', files.directory, {}),
  ).rejects.toThrow(
    "Package not found: @fixture/missing. Make sure it's installed in " + files.directory,
  );
});

const extensions = ['cjs', 'cts', 'js', 'mjs', 'mts', 'ts'];
it.each(extensions)(
  'resolves a .%s entry with a case-mismatched extension and selects its named export',
  async (ext) => {
    const source = ['cjs', 'js'].includes(ext)
      ? 'module.exports={default:{value:()=>42},value:()=>0}'
      : 'export default {value:()=>42}; export const value=()=>0';
    write('provider.' + ext, source);
    const upper = path.join(files.directory, 'provider.' + ext.toUpperCase());
    expect((await importModule(upper, 'value'))()).toBe(42);
  },
);

it('keeps the requested file when both extension spellings exist', async () => {
  const lower = write('case.js', 'module.exports="lower"');
  const upper = write('case.JS', 'module.exports="upper"');
  // The same write replaces lower on case-insensitive volumes.
  try {
    expect(await importModule(upper)).toBe('upper');
  } catch (error) {
    expect(error).toMatchObject({ code: 'ERR_UNKNOWN_FILE_EXTENSION' });
  }
  if (fs.readFileSync(lower, 'utf8').includes('lower')) {
    expect(await importModule(lower)).toBe('lower');
  }
});

it('loads transitive TypeScript imports without deleting unrelated temp files', ({ task }) => {
  write('packaged/package.json', '{"type":"module"}');
  const entries = ['plain #100%', 'packaged'].map((name) => {
    write(name + '/helper.ts', `export const answer = (n:number) => '${name} ' + n`);
    return write(
      name + '/entry.ts',
      "import { answer } from './helper'; export const run = () => answer(42)",
    );
  });
  // Remove the loader used for our source before importing user code.
  const script = `
    import { register } from 'tsx/esm/api';
    const unregister = register();
    const { importModule } = await import('./src/esm.ts');
    await unregister();
    const load = file => importModule(file, 'run').then(run => run(), err => err.message);
    console.log(JSON.stringify(await Promise.all(process.argv.slice(1).map(load))));
  `;
  // Keep the caller's heap limit without preloading its TypeScript loaders.
  const heapLimit = [
    ...(process.env.NODE_OPTIONS ?? '').matchAll(
      /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s+)([1-9]\d*)(?=\s|$)/g,
    ),
  ].at(-1)?.[1];
  const tempDir = files.directory;
  const unrelatedFile = write('tsx/unrelated.txt', 'keep');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, ...entries], {
    timeout: task.timeout,
    killSignal: 'SIGKILL',
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      NODE_OPTIONS: heapLimit ? `--max-old-space-size=${heapLimit}` : '',
      TSX_DISABLE_CACHE: '',
      TMPDIR: tempDir,
      TMP: tempDir,
      TEMP: tempDir,
    },
    encoding: 'utf8',
  });
  expect(JSON.parse(out.trim().split('\n').pop()!)).toEqual(['plain #100% 42', 'packaged 42']);
  expect(fs.readFileSync(unrelatedFile, 'utf8')).toBe('keep');
});

it('loads a function exported directly from a CommonJS file', async () => {
  const file = write('function.cjs', 'module.exports=(value)=>value+1');
  expect((await importModule(file))(41)).toBe(42);
});

// Vite delegates JS files beneath node_modules to Node, where a .js in this package is ESM.
const native = 'node_modules/project/';
it('validates vars loaded through the CJS fallback', async () => {
  write(native + 'package.json', '{"type":"module"}');
  const file = write(native + 'cases.js', 'module.exports = [{ vars: { input: "hello" } }];');
  const [test] = await importModule(file);
  expect(Object.getPrototypeOf(test.vars)).not.toBe(Object.prototype);
  expect(TestCaseSchema.parse(test).vars).toEqual({ input: 'hello' });
});

it('loads CommonJS files starting with each legacy global in an ESM package', async () => {
  write(native + 'package.json', '{"type":"module"}');
  write(native + 'value.cjs', 'module.exports = 42');
  for (const name of ['require', 'module', 'exports', '__dirname', '__filename']) {
    const file = write(
      native + name + '.js',
      `void ${name}; exports.answer = () => require('./value.cjs');`,
    );
    expect((await importModule(file, 'answer'))()).toBe(42);
  }
});

it('preserves an initializer TypeError and runs the initializer once', async () => {
  write(native + 'package.json', '{"type":"module"}');
  const attempts = write('attempts', '');
  const file = write(
    native + 'invalid.js',
    `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(attempts)}, 'x'); null.setting;`,
  );
  await expect(importModule(file)).rejects.toMatchObject({ name: 'TypeError' });
  expect(fs.readFileSync(attempts, 'utf8')).toBe('x');
});

it('reports the ESM failure and the missing dependency in the CommonJS fallback', async () => {
  write(native + 'package.json', '{"type":"module"}');
  const file = write(native + 'broken.js', "require('./absent.cjs')");
  const esmError = expect.stringContaining('require is not defined');
  const cjsError = expect.stringContaining('absent.cjs');
  const read = importModule(file);
  await expect(read).rejects.toMatchObject({
    cause: { esmError: { message: esmError }, cjsError: { message: cjsError } },
  });
  await expect(read).rejects.toThrow('require is not defined');
  await expect(read).rejects.toThrow('absent.cjs');
});

it('recognizes the legacy require-of-ESM diagnostic', () => {
  expect(isCjsInEsmError('Error [ERR_REQUIRE_ESM]: require() of ES Module not supported')).toBe(
    true,
  );
});

it('treats absent entries as quiet discovery misses including quoted paths', async () => {
  const log = vi.spyOn(logger, 'error');
  const debug = vi.spyOn(logger, 'debug');
  for (const ext of extensions) {
    const file = path.join(files.directory, 'missing.' + ext);
    await expect(importModule(file)).rejects.toMatchObject({ code: 'ENOENT', path: file });
  }
  expect(log).not.toHaveBeenCalled();
  expect(debug.mock.calls.flat().join()).not.toMatch(
    /ERR_MODULE_NOT_FOUND|Cannot find module|\n\s+at /,
  );
});
