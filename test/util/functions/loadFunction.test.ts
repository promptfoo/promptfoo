import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import * as esm from '../../../src/esm';
import { runPython } from '../../../src/python/pythonUtils';
import {
  functionCache,
  loadFunction,
  parseFileUrl,
} from '../../../src/util/functions/loadFunction';
import { createTempDir, removeTempDir } from '../utils';

vi.mock('../../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('loadFunction', () => {
  let base: string;
  beforeEach(() => {
    base = createTempDir();
  });
  afterEach(() => {
    removeTempDir(base);
    for (const key of Object.keys(functionCache)) {
      delete functionCache[key];
    }
    vi.restoreAllMocks();
  });

  it('isolates cached files with the same relative path in different configs', async () => {
    const nested = path.join(base, 'other');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(base, 'score.mjs'), 'export default () => 1');
    fs.writeFileSync(path.join(nested, 'score.mjs'), 'export default () => 2');

    await cliState.withBasePath(base, async () => {
      const first = await loadFunction({ filePath: 'score.mjs' });
      const second = await loadFunction({ filePath: 'score.mjs', basePath: nested });
      expect([first(), second()]).toEqual([1, 2]);
    });
  });

  it('selects the requested export and isolates cached fallback names', async () => {
    const options = { filePath: 'score.mjs', basePath: base };
    fs.writeFileSync(
      path.join(base, options.filePath),
      'export const first = () => 1, second = () => 2',
    );
    const first = await loadFunction({ ...options, defaultFunctionName: 'first' });
    const second = await loadFunction({ ...options, defaultFunctionName: 'second' });
    const explicit = await loadFunction({
      ...options,
      defaultFunctionName: 'first',
      functionName: 'second',
    });
    expect([first(), second(), explicit()]).toEqual([1, 2, 2]);
    await expect(loadFunction({ ...options, functionName: 'absent' })).rejects.toThrow(
      /export a "absent" function/,
    );
  });

  it('reuses an imported function unless caching is disabled', async () => {
    const original = () => 1;
    const updated = () => 2;
    vi.spyOn(esm, 'importModule')
      .mockResolvedValueOnce({ default: { default: original } })
      .mockResolvedValue(updated);
    const options = { filePath: 'score.js', basePath: base };

    expect(await loadFunction(options)).toBe(original);
    expect(await loadFunction(options)).toBe(original);
    expect(await loadFunction({ ...options, useCache: false })).toBe(updated);
    expect(await loadFunction(options)).toBe(original);
  });

  it('keeps the Python function name and forwards positional arguments and output', async () => {
    const options = { filePath: 'score.py', basePath: base };
    vi.mocked(runPython).mockImplementation(async (file, name, args) => ({ file, name, args }));
    const fallback = await loadFunction(options);
    const configured = await loadFunction({ ...options, defaultFunctionName: 'score' });
    const explicit = await loadFunction({
      ...options,
      defaultFunctionName: 'score',
      functionName: 'check',
    });

    const file = path.join(base, 'score.py');
    await expect(fallback(1, 2)).resolves.toEqual({ file, name: 'func', args: [1, 2] });
    await expect(configured(3)).resolves.toEqual({ file, name: 'score', args: [3] });
    await expect(explicit(4)).resolves.toEqual({ file, name: 'check', args: [4] });
  });

  it('rejects unsupported files and preserves import failures', async () => {
    await expect(loadFunction({ filePath: 'score.txt' })).rejects.toThrow(
      /JavaScript .* or Python/,
    );
    const failure = new Error('module unavailable');
    vi.spyOn(esm, 'importModule').mockRejectedValueOnce(failure);
    await expect(loadFunction({ filePath: 'score.js' })).rejects.toBe(failure);
  });
});

describe('parseFileUrl', () => {
  it.each([
    ['/absolute.js', undefined],
    ['C:/path/to/file.js', 'handler'],
    ['./path/to/file.py', 'function_name'],
    ['callbacks/2026-05-27T12:00:00.js', undefined],
    ['foo:bar/cb.js', undefined],
    ['./file:default.js', undefined],
    ['./file:default.js', 'handler'],
    ['path:with:colons/hooks.js', 'handler'],
  ] as const)('preserves path %s and extracts export %s', (filePath, functionName) => {
    const suffix = functionName ? ':' + functionName : '';
    expect(parseFileUrl('file://' + filePath + suffix)).toEqual({ filePath, functionName });
  });

  it.each([
    ['win32', 'C:/path/to/file.js'],
    ['linux', '/C:/path/to/file.js'],
  ])('interprets the drive prefix on %s', (platform, filePath) => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      expect(parseFileUrl('file:///C:/path/to/file.js')).toEqual({ filePath });
      expect(parseFileUrl('file:///C:/path/to/file.js:lookup')).toEqual({
        filePath,
        functionName: 'lookup',
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('requires a file URL', () => {
    expect(() => parseFileUrl('/path/to/file.js')).toThrow('URL must start with file://');
  });
});
