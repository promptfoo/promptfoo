import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import * as esm from '../../../src/esm';
import { runPython } from '../../../src/python/pythonUtils';
import {
  functionCache,
  loadFunction,
  parseFileUrl,
} from '../../../src/util/functions/loadFunction';
import { setupTempFiles } from '../tempFiles';

vi.mock('../../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('loadFunction', () => {
  const files = setupTempFiles();
  afterEach(() => {
    for (const key of Object.keys(functionCache)) {
      delete functionCache[key];
    }
    vi.restoreAllMocks();
  });

  it('isolates cached files with the same relative path in different configs', async () => {
    const nested = path.join(files.directory, 'other');
    files.write('score.mjs', 'export default () => 1');
    files.write('other/score.mjs', 'export default () => 2');

    await cliState.withBasePath(files.directory, async () => {
      const first = await loadFunction({ filePath: 'score.mjs' });
      const second = await loadFunction({ filePath: 'score.mjs', basePath: nested });
      expect([first(), second()]).toEqual([1, 2]);
    });
  });

  it('selects the requested export and isolates cached fallback names', async () => {
    const options = { filePath: 'score.mjs', basePath: files.directory };
    files.write(options.filePath, 'export const first = () => 1, second = () => 2');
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
    const options = { filePath: 'score.js', basePath: files.directory };

    expect(await loadFunction(options)).toBe(original);
    expect(await loadFunction(options)).toBe(original);
    expect(await loadFunction({ ...options, useCache: false })).toBe(updated);
    expect(await loadFunction(options)).toBe(original);
  });

  it('keeps the Python function name and forwards positional arguments and output', async () => {
    const options = { filePath: 'score.py', basePath: files.directory };
    vi.mocked(runPython).mockImplementation(async (file, name, args) => ({ file, name, args }));
    const fallback = await loadFunction(options);
    const configured = await loadFunction({ ...options, defaultFunctionName: 'score' });
    const explicit = await loadFunction({
      ...options,
      defaultFunctionName: 'score',
      functionName: 'check',
    });

    const file = path.join(files.directory, 'score.py');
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

  it('should parse a Ruby file URL with function name', () => {
    const result = parseFileUrl('file:///path/to/assert.rb:check');
    expect(result).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: 'check',
    });
  });

  it('should keep namespaced Ruby method names intact', () => {
    const result = parseFileUrl('file:///path/to/assert.rb:Validators::Format.check_length');
    expect(result).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: 'Validators::Format.check_length',
    });
  });

  it('should keep a colon in a non-script file name as part of the path', () => {
    const result = parseFileUrl('file:///path/to/data:part.json');
    expect(result).toEqual({
      filePath: '/path/to/data:part.json',
    });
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
