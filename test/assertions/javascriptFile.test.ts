import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveJavaScriptFileFunction } from '../../src/assertions/utils';
import { clearCjsModuleCache, importModule } from '../../src/esm';

describe('JavaScript file graders with the real module loader', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-grader-receiver-'));
    fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
  });

  afterEach(() => {
    clearCjsModuleCache();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    {
      file: 'promised.mjs',
      source: "export default Promise.resolve(output => output === 'hello');",
    },
    {
      file: 'thenable.cjs',
      source: "module.exports = { then(resolve) { resolve(output => output === 'hello'); } };",
    },
    {
      file: 'promised.cjs',
      source: `module.exports = Promise.resolve({
        expected: 'hello',
        default(output) { return output === this.expected; },
      });`,
    },
  ])('waits for an unnamed grader exported from $file', async ({ file, source }) => {
    const filePath = path.join(directory, file);
    fs.writeFileSync(filePath, source);

    const grade = await resolveJavaScriptFileFunction(filePath, undefined);

    expect(grade('hello')).toBe(true);
    expect(grade('other')).toBe(false);
  });

  it('propagates a grader initialization error', async () => {
    const filePath = path.join(directory, 'failed.mjs');
    fs.writeFileSync(filePath, "export default Promise.reject(new Error('grader init failed'));");

    await expect(resolveJavaScriptFileFunction(filePath, undefined)).rejects.toThrow(
      'grader init failed',
    );
  });

  it.each([
    { file: 'grader.cjs', name: 'default' },
    { file: 'grader.cjs', name: undefined },
    { file: 'grader.js', name: undefined },
    { file: 'inherited.cjs', name: 'default' },
  ])('selects a default getter once from $file (export: $name)', async ({ file, name }) => {
    const filePath = path.join(directory, file);
    fs.writeFileSync(
      filePath,
      `let reads = 0;
       const grader = {
         expected: 'hello',
         get default() {
           if (++reads > 1) throw new Error('grader already selected');
           return function(output) { return output === this.expected; };
         },
       };
       module.exports = ${file === 'inherited.cjs' ? 'Object.create(grader)' : 'grader'};`,
    );

    const grade = await resolveJavaScriptFileFunction(filePath, name);

    expect(grade('hello')).toBe(true);
    expect(grade('other')).toBe(false);
  });

  it.each([undefined, 'default'])(
    'rejects a missing default on its first read (%s)',
    async (name) => {
      const filePath = path.join(directory, 'missing.mjs');
      fs.writeFileSync(
        filePath,
        `let reads = 0;
       export default {
         get default() {
           if (++reads > 1) throw new Error('already read');
           return undefined;
         },
       };`,
      );

      await expect(resolveJavaScriptFileFunction(filePath, name)).rejects.toThrow('must export');
    },
  );

  it.each([
    {
      name: 'CommonJS named method',
      filename: 'grader.cjs',
      source: `module.exports = {
        expected: 'hello',
        grade(output) { return output === this.expected; },
      };`,
      functionName: 'grade',
    },
    {
      name: 'CommonJS named method alongside a default export',
      filename: 'grader.cjs',
      source: `module.exports = {
        expected: 'hello',
        default() { return false; },
        grade(output) { return output === this.expected; },
      };`,
      functionName: 'grade',
    },
    {
      name: 'ESM default-object named method',
      filename: 'grader.mjs',
      source: `export default {
        expected: 'hello',
        grade(output) { return output === this.expected; },
      };`,
      functionName: 'grade',
    },
    {
      name: 'transpiled default-object named method',
      filename: 'grader.cjs',
      source: `Object.defineProperty(exports, '__esModule', { value: true });
        exports.default = {
          expected: 'hello',
          grade(output) { return output === this.expected; },
        };`,
      functionName: 'grade',
    },
    {
      name: 'CommonJS unnamed default method',
      filename: 'grader.cjs',
      source: `module.exports = {
        expected: 'hello',
        default(output) { return output === this.expected; },
      };`,
      functionName: undefined,
    },
    {
      name: 'CommonJS fallback inside an ESM package',
      filename: 'grader.js',
      source: `module.exports = {
        expected: 'hello',
        grade(output) { return output === this.expected; },
      };`,
      functionName: 'grade',
    },
    {
      name: 'TypeScript default-object named method',
      filename: 'grader.ts',
      source: `export default {
        expected: 'hello',
        grade(output: string) { return output === this.expected; },
      };`,
      functionName: 'grade',
    },
  ])('preserves the receiver of a $name', async ({ filename, source, functionName }) => {
    const filePath = path.join(directory, filename);
    fs.writeFileSync(filePath, source);

    const grade = await resolveJavaScriptFileFunction(filePath, functionName);

    expect(await grade('hello', {})).toBe(true);
    expect(await grade('different', {})).toBe(false);
  });

  it.each([
    {
      filename: 'grader.mjs',
      source: `export default function(output) {
        return this === undefined && output === 'hello';
      }`,
    },
    {
      filename: 'grader.cjs',
      source: `'use strict';
        module.exports = function(output) {
          return this === undefined && output === 'hello';
        };`,
    },
  ])('keeps a standalone $filename function unbound', async ({ filename, source }) => {
    const filePath = path.join(directory, filename);
    fs.writeFileSync(filePath, source);

    const grade = await resolveJavaScriptFileFunction(filePath, undefined);

    expect(await grade('hello', {})).toBe(true);
  });

  it('keeps namespace exports, transpiled functions and self aliases unbound in Node', () => {
    // Vitest interop can unwrap compiler-generated objects. Exercise each real
    // module in one native Node process so the loader only needs to start once.
    fs.writeFileSync(
      path.join(directory, 'grader.mjs'),
      'export function grade() { return this === undefined; } export default grade;',
    );
    fs.writeFileSync(
      path.join(directory, 'barrel.mjs'),
      "export * as default from './grader.mjs';",
    );
    fs.writeFileSync(
      path.join(directory, 'dual.mjs'),
      'export function grade() { return this === undefined; } export default { grade };',
    );
    fs.writeFileSync(
      path.join(directory, 'method.cjs'),
      "exports.expected = 'hello'; exports.grade = function() { return this.expected === 'hello'; };",
    );
    const standalone = "'use strict'; function grade() { return this === undefined; }";
    const wrapper = "Object.defineProperty(exports, '__esModule', { value: true });";
    for (const ext of ['js', 'cjs']) {
      fs.writeFileSync(
        path.join(directory, `dual.${ext}`),
        `${standalone} ${wrapper} exports.grade = grade; exports.default = { grade };`,
      );
      for (const name of ['grade', 'default']) {
        fs.writeFileSync(
          path.join(directory, `${name}.${ext}`),
          `${standalone} ${wrapper} exports.${name} = grade;`,
        );
      }
      fs.writeFileSync(
        path.join(directory, `alias.${ext}`),
        `${standalone} module.exports = grade; module.exports.default = grade;`,
      );
    }

    const utilsUrl = pathToFileURL(path.resolve(__dirname, '../../src/assertions/utils.ts')).href;
    const runner = path.join(directory, 'check.mjs');
    fs.writeFileSync(
      runner,
      `import assert from 'node:assert/strict';
       import { resolveJavaScriptFileFunction } from ${JSON.stringify(utilsUrl)};
       async function check(file, names) {
         for (const name of names) {
           const grade = await resolveJavaScriptFileFunction(import.meta.dirname + '/' + file, name);
           assert.equal(grade(), true, file + ':' + name);
         }
       }
       await check('barrel.mjs', [undefined, 'default', 'grade']);
       await check('dual.mjs', ['grade']);
       await check('method.cjs', ['grade']);
       for (const ext of ['js', 'cjs']) {
         await check('dual.' + ext, ['grade']);
         await check('grade.' + ext, ['grade']);
         await check('default.' + ext, [undefined, 'default']);
         await check('alias.' + ext, [undefined, 'default']);
       }`,
    );
    execFileSync(process.execPath, ['--import', 'tsx', runner]);
  });

  it.each(['', 'export default () => false;\n'])(
    'keeps standalone named ESM exports unbound with default export %j',
    async (defaultExport) => {
      const filePath = path.join(directory, 'grader.mjs');
      fs.writeFileSync(
        filePath,
        `${defaultExport}export function grade(output) {
        return this === undefined && output === 'hello';
      }`,
      );

      const grade = await resolveJavaScriptFileFunction(filePath, 'grade');

      expect(await grade('hello', {})).toBe(true);
    },
  );

  it.each([
    {
      filename: 'grader.mjs',
      source: `export default {
        expected: 'hello',
        grade(output) { return output === this.expected; },
      };`,
      cacheCjsFallback: false,
    },
    ...[false, true].map((cacheCjsFallback) => ({
      filename: 'grader.js',
      source: `'use strict'; module.exports = {
        expected: 'hello',
        grade(output) { return output === this.expected; },
      };`,
      cacheCjsFallback,
    })),
  ])(
    'keeps binding opt-in for $filename (CJS cache: $cacheCjsFallback)',
    async ({ filename, source, cacheCjsFallback }) => {
      const filePath = path.join(directory, filename);
      fs.writeFileSync(filePath, source);

      const unbound = await importModule(filePath, 'grade', { cacheCjsFallback });
      expect(() => unbound('hello')).toThrow(TypeError);

      const bound = await importModule(filePath, 'grade', {
        cacheCjsFallback,
        bindToModule: true,
      });
      expect(bound('hello')).toBe(true);
    },
  );

  it.each([
    { functionName: 'missing', source: 'module.exports = { grade() { return true; } };' },
    { functionName: 'grade', source: 'module.exports = { grade: true };' },
  ])('rejects an export that is not a grader function', async ({ functionName, source }) => {
    const filePath = path.join(directory, 'grader.cjs');
    fs.writeFileSync(filePath, source);

    await expect(resolveJavaScriptFileFunction(filePath, functionName)).rejects.toThrow(
      `must export a function named "${functionName}"`,
    );
  });
});
