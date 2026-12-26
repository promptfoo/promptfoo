import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import * as esm from '../../../src/esm';
import { runPython } from '../../../src/python/pythonUtils';
import {
  functionCache,
  loadCallbackFromFileUrl,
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

  it.runIf(process.platform !== 'win32')(
    'imports a literal callback module whose filename looks like a Ruby selector',
    async () => {
      files.write('checks.rb:Helpers.mjs', 'export default (value) => value === "ok";');
      const check = await loadCallbackFromFileUrl('file://checks.rb:Helpers.mjs', {
        basePath: files.directory,
      });
      expect(check('ok')).toBe(true);
      expect(check('no')).toBe(false);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'skips a directory when resolving a callback with a colon in the export name',
    async () => {
      files.write('checks.mjs', 'const check = () => true; export { check as "grade:v2" };');
      fs.mkdirSync(path.join(files.directory, 'checks.mjs:grade:v2'));

      const check = await loadCallbackFromFileUrl('file://checks.mjs:grade:v2', {
        basePath: files.directory,
      });
      expect(check()).toBe(true);
    },
  );

  it('rejects escaping callback references before probing the filesystem', async () => {
    const existsSync = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const statSync = vi.spyOn(fs, 'statSync');
    await expect(
      loadCallbackFromFileUrl('file:////attacker/share/check.js:run:v2', {
        basePath: files.directory,
      }),
    ).rejects.toThrow(/Path traversal rejected/);
    expect(existsSync).not.toHaveBeenCalled();
    expect(statSync).not.toHaveBeenCalled();
  });
});

describe('parseFileUrl', () => {
  const parseRubyFileUrl = (
    fileUrl: string,
    fileExists: (filePath: string) => boolean = () => false,
  ) => parseFileUrl(fileUrl, fileExists, { allowRubySelector: true });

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

  it('does not split a .rb: selector unless the caller opts in', () => {
    expect(parseFileUrl('file:///path/to/auth.rb:Hooks.mjs')).toEqual({
      filePath: '/path/to/auth.rb:Hooks.mjs',
    });
  });

  it('parses Ruby method suffixes and keeps namespaced Ruby methods intact', () => {
    expect(parseRubyFileUrl('file:///path/to/assert.rb:check')).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: 'check',
    });
    expect(parseRubyFileUrl('file:///path/to/assert.rb:Validators::Format.check_length')).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: 'Validators::Format.check_length',
    });
  });

  it('keeps a data glob after a .rb: prefix and Ruby predicate names', () => {
    expect(parseRubyFileUrl('file:///path/to/report.rb:*.json')).toEqual({
      filePath: '/path/to/report.rb:*.json',
    });
    expect(parseRubyFileUrl('file:///path/to/assert.rb:valid?')).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: 'valid?',
    });
  });

  it('accepts Ruby operator methods with brackets', () => {
    expect(parseRubyFileUrl('file:///path/to/checks.rb:Checks.[]')).toEqual({
      filePath: '/path/to/checks.rb',
      functionName: 'Checks.[]',
    });
    expect(parseRubyFileUrl('file:///path/to/checks.rb:Checks.[]=')).toEqual({
      filePath: '/path/to/checks.rb',
      functionName: 'Checks.[]=',
    });
  });

  it('accepts Ruby multiplication operator methods', () => {
    expect(parseRubyFileUrl('file:///path/to/checks.rb:Checks.*')).toEqual({
      filePath: '/path/to/checks.rb',
      functionName: 'Checks.*',
    });
    expect(parseRubyFileUrl('file:///path/to/checks.rb:Checks.**')).toEqual({
      filePath: '/path/to/checks.rb',
      functionName: 'Checks.**',
    });
  });

  it('accepts Ruby division operator methods', () => {
    expect(parseRubyFileUrl('file:///path/to/checks.rb:Checks./')).toEqual({
      filePath: '/path/to/checks.rb',
      functionName: 'Checks./',
    });
  });

  it('keeps .rb: data filenames intact even when Ruby selectors are allowed', () => {
    expect(parseRubyFileUrl('file:///path/to/report.rb:2026-05-27.json')).toEqual({
      filePath: '/path/to/report.rb:2026-05-27.json',
    });
  });

  it('keeps bare .rb: wildcard globs intact', () => {
    expect(parseRubyFileUrl('file:///path/to/report.rb:*')).toEqual({
      filePath: '/path/to/report.rb:*',
    });
    expect(parseRubyFileUrl('file:///path/to/report.rb:**')).toEqual({
      filePath: '/path/to/report.rb:**',
    });
  });

  it.each([
    ['Checks.+@', 'Checks.+@'],
    ['Checks.-@', 'Checks.-@'],
    ['Checks.~@', 'Checks.~@'],
    ['Checks.value=', 'Checks.value='],
    ['value=', 'value='],
    ['+', '+'],
    ['==', '=='],
    ['<=>', '<=>'],
    ['%', '%'],
    ['/', '/'],
    ['`', '`'],
    ['Checks.`', 'Checks.`'],
    ['!=', '!='],
    ['::A::B.method', '::A::B.method'],
    ['检查', '检查'],
    ['Checks.检查?', 'Checks.检查?'],
    ['Checks.valide\u0301', 'Checks.valide\u0301'],
    ['Valid\u0301ators::Format.check_length', 'Valid\u0301ators::Format.check_length'],
    ['Checks.\u2705', 'Checks.\u2705'],
    ['Checks.grade\u2705', 'Checks.grade\u2705'],
    ['\u2705', '\u2705'],
    ['\u01c5.check', '\u01c5.check'],
    ['\u216b.check', '\u216b.check'],
  ])('accepts Ruby selector %s', (selector) => {
    expect(parseRubyFileUrl(`file:///path/to/assert.rb:${selector}`)).toEqual({
      filePath: '/path/to/assert.rb',
      functionName: selector,
    });
  });

  it('keeps colons in data filenames and directory names', () => {
    expect(parseFileUrl('file:///path/to/data:part.json')).toEqual({
      filePath: '/path/to/data:part.json',
    });
    expect(parseFileUrl('file://data.js:2026-05-27T12:00:00.json')).toEqual({
      filePath: 'data.js:2026-05-27T12:00:00.json',
    });
    expect(parseFileUrl('file://project.js:old/hooks.js:handler')).toEqual({
      filePath: 'project.js:old/hooks.js',
      functionName: 'handler',
    });
    expect(parseRubyFileUrl('file://dir:name/assert.rb:Validators::Format.check')).toEqual({
      filePath: 'dir:name/assert.rb',
      functionName: 'Validators::Format.check',
    });
  });

  it('does not treat a Ruby-like directory suffix as a function name', () => {
    expect(parseRubyFileUrl('file://project.rb:Old::Checks/payload.json')).toEqual({
      filePath: 'project.rb:Old::Checks/payload.json',
    });
    expect(parseRubyFileUrl('file://project.rb:Old/payload.json')).toEqual({
      filePath: 'project.rb:Old/payload.json',
    });
  });

  it('resolves a literal colon-containing script before an export selector', () => {
    const files = new Set(['checks:prod.js']);
    const exists = (candidate: string) => files.has(candidate);
    expect(parseFileUrl('file://checks:prod.js', exists)).toEqual({ filePath: 'checks:prod.js' });
    expect(parseFileUrl('file://checks:prod.js:grade', exists)).toEqual({
      filePath: 'checks:prod.js',
      functionName: 'grade',
    });
    expect(parseFileUrl('file://checks:prod.js:grade')).toEqual({
      filePath: 'checks:prod.js',
      functionName: 'grade',
    });
  });

  it('prefers an existing literal file over splitting a single colon', () => {
    const filename = 'data.js:2026-05-27.json';
    expect(parseFileUrl(`file://${filename}`, (candidate) => candidate === filename)).toEqual({
      filePath: filename,
    });
  });

  it('prefers an existing colon-named Python or Ruby script over a shorter JS prefix', () => {
    const files = new Set(['settings.mjs', 'settings.mjs:prod.py']);
    const exists = (candidate: string) => files.has(candidate);
    expect(parseFileUrl('file://settings.mjs:prod.py:get_config', exists)).toEqual({
      filePath: 'settings.mjs:prod.py',
      functionName: 'get_config',
    });
    files.delete('settings.mjs:prod.py');
    expect(parseFileUrl('file://settings.mjs:prod.py:get_config', exists)).toEqual({
      filePath: 'settings.mjs',
      functionName: 'prod.py:get_config',
    });
    files.add('settings.mjs:prod.rb');
    expect(parseRubyFileUrl('file://settings.mjs:prod.rb:check', exists)).toEqual({
      filePath: 'settings.mjs:prod.rb',
      functionName: 'check',
    });
  });

  it('prefers an existing literal callback module over Ruby selector splitting', () => {
    const filename = 'checks.rb:Helpers.mjs';
    expect(parseRubyFileUrl(`file://${filename}`, (candidate) => candidate === filename)).toEqual({
      filePath: filename,
    });
  });

  it.each(['grade:v2/prod', 'grade/prod:v2'])(
    'finds the script before slash exports %s',
    (name) => {
      const reference = `file://checks.MJS:${name}`;
      expect(parseFileUrl(reference)).toEqual({ filePath: `checks.MJS:${name}` });
      expect(parseFileUrl(reference, (candidate) => candidate === 'checks.mjs')).toEqual({
        filePath: 'checks.MJS',
        functionName: name,
      });
    },
  );

  it('resolves an ambiguous export name against the longest existing script path', () => {
    const files = new Set(['checks.mjs']);
    const exists = (candidate: string) => files.has(candidate);
    const ref = 'file://checks.mjs:grade.js:v2';
    expect(parseFileUrl(ref, exists)).toEqual({
      filePath: 'checks.mjs',
      functionName: 'grade.js:v2',
    });
    files.add('checks.mjs:grade.js');
    expect(parseFileUrl(ref, exists)).toEqual({
      filePath: 'checks.mjs:grade.js',
      functionName: 'v2',
    });
    files.add('checks.mjs:grade.js:v2');
    expect(parseFileUrl(ref, exists)).toEqual({ filePath: 'checks.mjs:grade.js:v2' });
  });

  it('requires a file URL', () => {
    expect(() => parseFileUrl('/path/to/file.js')).toThrow('URL must start with file://');
  });
});
