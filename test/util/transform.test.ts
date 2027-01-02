import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import {
  getTransformErrorMessage,
  getTransformLabel,
  TransformInputType,
  transform,
} from '../../src/util/transform';
import { createTempDir, removeTempDir } from './utils';

const context = { prompt: { id: 'prompt' }, vars: { name: 'Ada' }, metadata: { count: 3 } };

it('binds output for expressions and vars for statement bodies', async () => {
  expect(await transform('output + context.vars.name', 'Hi ', context)).toBe('Hi Ada');
  expect(
    await transform(
      'const count = context.metadata.count;\nreturn { name: vars.name, count };',
      { name: 'Bo' },
      context,
      true,
      TransformInputType.VARS,
    ),
  ).toEqual({ name: 'Bo', count: 3 });
});

it('provides the legacy require shim alongside process properties in inline code', async () => {
  const code = 'process.mainModule.require("node:path").basename(output) + process.platform';
  expect(await transform(code, 'a/file', context)).toBe('file' + process.platform);
});

it('runs supplied functions with their closure and exactly the two public arguments', async () => {
  const marker = Symbol();
  const result = await transform(async (...args) => ({ marker, args }), 'response', context);
  expect(result).toEqual({ marker, args: ['response', context] });
});

it.each([null, undefined])(
  'rejects resolved %s by default, allows it for optional transforms',
  async (value) => {
    const fn = async () => value;
    await expect(transform(fn, '', context)).rejects.toThrow(/did not return a value/);
    expect(await transform(fn, '', context, false)).toBe(value);
  },
);

it('validates the resolved value of a thenable and allows zero', async () => {
  const empty = Object.defineProperty({}, 'then', {
    value: (resolve: (value: null) => void) => resolve(null),
  });
  await expect(transform(() => empty, '', context)).rejects.toThrow(/did not return a value/);
  expect(await transform(() => 0, '', context)).toBe(0);
});

it('reports the function name and original error without exposing function source', async () => {
  const error = new Error('missing field');
  async function extract() {
    throw error;
  }
  const result = await transform(extract, '', context).catch((caught) => caught);
  expect(result.message).toBe('Transform failed ([inline function]: extract): missing field');
  expect(result.cause).toBe(error);
  expect(getTransformErrorMessage(result)).toBe('missing field');
});

it('passes through non-Error rejections and unwraps only Error causes', async () => {
  await expect(transform(() => Promise.reject(42), '', context)).rejects.toBe(42);
  expect(getTransformErrorMessage(42)).toBe('42');
  expect(getTransformErrorMessage(Object.assign(new Error('outer'), { cause: 'inner' }))).toBe(
    'outer',
  );
});

it('identifies anonymous functions without serializing their source', () => {
  expect(getTransformLabel(() => 'private')).toBe('[inline function]');
  expect(getTransformLabel(undefined)).toBe('[inline transform]');
});

it('keeps at most 80 characters of an inline expression after whitespace normalization', () => {
  const prefix = 'a'.repeat(78);
  expect(getTransformLabel('  ' + prefix + '\n   b ')).toBe('[inline transform]: ' + prefix + ' b');
  expect(getTransformLabel(prefix + ' bc')).toBe('[inline transform]: ' + prefix + ' …');
});

it('reports syntax errors during inline compilation', async () => {
  await expect(transform('output[', '', context)).rejects.toThrow(SyntaxError);
});

describe('file transforms', () => {
  let directory: string;
  beforeEach(() => {
    directory = createTempDir();
  });
  afterEach(() => removeTempDir(directory));
  function file(name: string, source: string) {
    const target = path.join(directory, name);
    writeFileSync(target, source);
    return 'file://' + target;
  }

  it('loads a relative CommonJS function with spaces in its path and supplies the process shim', async () => {
    file(
      'my transform.cjs',
      'module.exports = (out, ctx, proc) => proc.mainModule.require("node:path").basename(out) + ctx.prompt.id',
    );
    const result = await cliState.withBasePath(directory, () =>
      transform('file://my transform.cjs', 'a/hello', context),
    );
    expect(result).toBe('helloprompt');
  });

  it('loads an absolute ESM default and a named export independent of the active base', async () => {
    const defaultPath = file('default.mjs', 'export default value => value.toUpperCase()');
    const named = file(
      'named.mjs',
      'export const add = (vars,ctx) => vars.value + ctx.metadata.count',
    );
    await cliState.withBasePath(path.join(directory, 'other'), async () => {
      expect(await transform(defaultPath, 'hello', context)).toBe('HELLO');
      expect(
        await transform(named + ':add', { value: 2 }, context, true, TransformInputType.VARS),
      ).toBe(5);
    });
  });

  it('keeps a colon in a path without an export selector', async () => {
    file('transform.cjs', 'module.exports = value => value.toUpperCase()');
    const value = await cliState.withBasePath(directory, () =>
      transform('file://group:one/../transform.cjs', 'hello', context),
    );
    expect(value).toBe('HELLO');
  });

  it('rejects an inherited function when resolving a named transform', async () => {
    const ref = file('module.cjs', 'module.exports = { value:1 }');
    await expect(transform(ref + ':constructor', '', context)).rejects.toThrow(
      /must export.*constructor/,
    );
  });

  it('redacts the file path in the runtime failure label', async () => {
    const ref = file('private.cjs', 'module.exports = () => { throw Error("bad value"); }');
    const failure = await transform(ref, '', context).catch((error) => error);
    expect(failure.message).toBe('Transform failed ([file transform]): bad value');
  });

  it('rejects unsupported file formats before execution', async () => {
    await expect(transform('file://transform.txt', '', context)).rejects.toThrow(
      /unsupported.*transform.txt/i,
    );
  });

  it('passes both arguments to default and named Python functions', async () => {
    const ref = file(
      'transform.py',
      'def get_transform(output, context):\n    return output + context["vars"]["name"]\n\ndef count(values, context):\n    return values["count"] + context["metadata"]["count"]\n',
    );
    expect(await transform(ref, 'Hello ', context)).toBe('Hello Ada');
    expect(await transform(ref + ':count', { count: 4 }, context)).toBe(7);
  });
});

it('loads a named transform from a canonical Windows URL', async () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  const load = vi.spyOn(esm, 'importModule').mockResolvedValue({ convert: () => 'converted' });
  try {
    expect(await transform('file:///C:/path/transform.js:convert', 'hello', context)).toBe(
      'converted',
    );
    expect(load).toHaveBeenCalledWith('C:/path/transform.js');
  } finally {
    load.mockRestore();
    platform.mockRestore();
  }
});
