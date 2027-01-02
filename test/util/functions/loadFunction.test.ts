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
  parsePromptScriptPath,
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

describe.skipIf(process.platform === 'win32')('loadCallbackFromFileUrl', () => {
  const files = setupTempFiles();
  const filename = 'callbacks.cjs:backup:live.cjs';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads a complete callback filename containing colons with an explicit base path', async () => {
    files.write(filename, "module.exports = () => 'explicit';");
    const callback = await loadCallbackFromFileUrl(`file://${filename}`, {
      basePath: files.directory,
    });
    expect(callback()).toBe('explicit');
  });

  it('disambiguates a callback filename using cliState.basePath', async () => {
    files.write(filename, "module.exports = () => 'state';");
    await cliState.withBasePath(files.directory, async () => {
      const callback = await loadCallbackFromFileUrl(`file://${filename}`);
      expect(callback()).toBe('state');
    });
  });

  it('disambiguates a callback filename using the process cwd fallback', async () => {
    files.write(filename, "module.exports = () => 'cwd';");
    vi.spyOn(process, 'cwd').mockReturnValue(files.directory);
    await cliState.withBasePath(undefined, async () => {
      const callback = await loadCallbackFromFileUrl(`file://${filename}`);
      expect(callback()).toBe('cwd');
    });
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

it.each(['file://./path/to/file.PY:function_name', 'file://C:/path/to/file.Py:function_name'])(
  'should parse mixed-case Python file URLs with function names: %s',
  (fileUrl) => {
    expect(parseFileUrl(fileUrl)).toEqual({
      filePath: fileUrl.slice('file://'.length, -':function_name'.length),
      functionName: 'function_name',
    });
  },
);

it.each([
  ['file://./path/to/file.PY:评分', '评分'],
  ['file://./path/to/file.PY:检查.评分', '检查.评分'],
  ['file://./path/to/file.PY:Class.py', 'Class.py'],
])('should preserve compatible Python selectors: %s', (fileUrl, functionName) => {
  expect(parseFileUrl(fileUrl)).toEqual({
    filePath: './path/to/file.PY',
    functionName,
  });
});

it('should preserve a Python path with a colon after a .py directory component', () => {
  expect(parseFileUrl('file://dir.py:segment/script.PY')).toEqual({
    filePath: 'dir.py:segment/script.PY',
  });
});

it.each([
  'file://note.txt?handler=script.PY:fn',
  'file://note.txt?handler=script.PY',
  'file://note.txt#handler.PY',
  'file://dir.PY:segment/readme.txt',
  'file://script.PY:fn:extra',
])('should not parse invalid Python function references: %s', (fileUrl) => {
  expect(parseFileUrl(fileUrl)).toEqual({
    filePath: fileUrl.slice('file://'.length),
  });
});

it('should preserve non-executable Ruby-looking paths', () => {
  expect(parseFileUrl('file://fixtures.rb:old/readme.txt')).toEqual({
    filePath: 'fixtures.rb:old/readme.txt',
  });
  expect(parseFileUrl('file://config.rb:backup.json')).toEqual({
    filePath: 'config.rb:backup.json',
  });
});

it('should preserve a Ruby operator method selector without treating data paths as selectors', () => {
  expect(parsePromptScriptPath('grader.rb:Validator./')).toEqual({
    filePath: 'grader.rb',
    functionName: 'Validator./',
  });
  expect(parsePromptScriptPath('fixtures.rb:old/readme.txt')).toEqual({
    filePath: 'fixtures.rb:old/readme.txt',
  });
});

it('should preserve a JavaScript selector whose export ends in .py', () => {
  expect(parseFileUrl('file://script.js:Class.py')).toEqual({
    filePath: 'script.js',
    functionName: 'Class.py',
  });
});
it.each([
  ['file://grader.cjs:check:detail', 'grader.cjs', 'check:detail'],
  ['file://C:/graders/grader.cjs:check:detail', 'C:/graders/grader.cjs', 'check:detail'],
  [
    'file://path:with:colons/grader.cjs:check:detail',
    'path:with:colons/grader.cjs',
    'check:detail',
  ],
  ['file://grader.cjs:ns:a:b', 'grader.cjs', 'ns:a:b'],
  ['file://grader.cjs:other.js', 'grader.cjs', 'other.js'],
  ['file://grader.cjs:score.js', 'grader.cjs', 'score.js'],
  ['file://grader.cjs:validators/score', 'grader.cjs', 'validators/score'],
  ['file://grader.cjs:check.py:detail', 'grader.cjs', 'check.py:detail'],
  ['file://grader.cjs:check.rb:detail', 'grader.cjs', 'check.rb:detail'],
  ['file://grader.cjs:copy.cjs:grade', 'grader.cjs:copy.cjs', 'grade'],
  ['file://grader.cjs:copy.cjs:check:detail', 'grader.cjs:copy.cjs', 'check:detail'],
])('should preserve JavaScript file and export boundaries: %s', (fileUrl, filePath, fn) => {
  expect(parseFileUrl(fileUrl)).toEqual({ filePath, functionName: fn });
});

it('should use the existing JavaScript file to disambiguate an export-looking filename', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) => path.basename(String(filePath)) === 'grader.cjs');
  try {
    expect(parseFileUrl('file://grader.cjs:check.js:detail', { basePath: '/configs' })).toEqual({
      filePath: 'grader.cjs',
      functionName: 'check.js:detail',
    });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should prefer an existing Python filename containing a JavaScript marker', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) => path.basename(String(filePath)) === 'config.cjs:backup.py');
  try {
    expect(
      parseFileUrl('file://config.cjs:backup.py:get_config', { basePath: '/configs' }),
    ).toEqual({
      filePath: 'config.cjs:backup.py',
      functionName: 'get_config',
    });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should preserve a complete existing data-file path before the JavaScript fallback', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation(
      (filePath) => path.basename(String(filePath)) === 'config.cjs:backup:settings.json',
    );
  try {
    expect(
      parseFileUrl('file://config.cjs:backup:settings.json', { basePath: '/configs' }),
    ).toEqual({ filePath: 'config.cjs:backup:settings.json' });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should prefer a complete existing data file over an existing JavaScript prefix', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) =>
      ['config.cjs', 'config.cjs:backup:settings.json'].includes(path.basename(String(filePath))),
    );
  try {
    expect(
      parseFileUrl('file://config.cjs:backup:settings.json', { basePath: '/configs' }),
    ).toEqual({ filePath: 'config.cjs:backup:settings.json' });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should prefer a complete existing JavaScript file over a missing fallback', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation(
      (filePath) => path.basename(String(filePath)) === 'config.cjs:backup:settings.cjs',
    );
  try {
    expect(parseFileUrl('file://config.cjs:backup:settings.cjs', { basePath: '/configs' })).toEqual(
      { filePath: 'config.cjs:backup:settings.cjs' },
    );
  } finally {
    existsSpy.mockRestore();
  }
});

describe('parsePromptScriptPath globs', () => {
  const files = setupTempFiles();

  it('should preserve Python glob matches with a question mark before the selector', () => {
    files.write('prompt1.py', '');
    expect(parsePromptScriptPath('prompt?.py:create_prompt', files.directory)).toEqual({
      filePath: 'prompt?.py',
      functionName: 'create_prompt',
    });
  });
});

it('should apply file-aware parsing when the base path is empty', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) => path.basename(String(filePath)) === 'config.cjs:backup.py');
  try {
    expect(parseFileUrl('file://config.cjs:backup.py:get_config', { basePath: '' })).toEqual({
      filePath: 'config.cjs:backup.py',
      functionName: 'get_config',
    });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should preserve an existing literal Python prompt filename containing #', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) => path.basename(String(filePath)) === 'prompt#1.py');
  try {
    expect(parsePromptScriptPath('prompt#1.py:create_prompt', '/configs')).toEqual({
      filePath: 'prompt#1.py',
      functionName: 'create_prompt',
    });
    expect(parseFileUrl('file://prompt#1.py:create_prompt', { basePath: '/configs' })).toEqual({
      filePath: 'prompt#1.py',
      functionName: 'create_prompt',
    });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should prefer an existing Go script before a JavaScript fallback selector', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation((filePath) => path.basename(String(filePath)) === 'provider.cjs:backup.go');
  try {
    expect(parsePromptScriptPath('provider.cjs:backup.go:CallApi', '/configs')).toEqual({
      filePath: 'provider.cjs:backup.go',
      functionName: 'CallApi',
    });
  } finally {
    existsSpy.mockRestore();
  }
});

it('should prefer an existing complete Ruby file over a missing fallback selector', () => {
  const existsSpy = vi
    .spyOn(fs, 'existsSync')
    .mockImplementation(
      (filePath) => path.basename(String(filePath)) === 'provider.rb:backup:actual.rb',
    );
  try {
    expect(parsePromptScriptPath('provider.rb:backup:actual.rb', '/configs')).toEqual({
      filePath: 'provider.rb:backup:actual.rb',
    });
  } finally {
    existsSpy.mockRestore();
  }
});
