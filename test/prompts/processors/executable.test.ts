import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cacheModule from '../../../src/cache';
import cliState from '../../../src/cliState';
import { readPrompts } from '../../../src/prompts';
import { getConfiguredPythonPath, validatePythonPath } from '../../../src/python/pythonUtils';
import { createMockProvider } from '../../factories/provider';
import { createTempDir, removeTempDir } from '../../util/utils';

let directory: string;
const config = { temperature: 0 };
const vars = { name: 'Zoë said "hello"' };
const provider = createMockProvider({ id: 'model', label: 'Display', config: { private: true } });
const context = { provider, vars };
const expectedContext = { provider: { id: 'model', label: 'Display' }, vars, config };
beforeEach(() => {
  directory = createTempDir();
});
afterEach(() => {
  removeTempDir(directory);
  vi.unstubAllEnvs();
});
function write(file: string, source: string) {
  writeFileSync(path.join(directory, file), source);
}
const load = (input: Parameters<typeof readPrompts>[0]) => readPrompts(input, directory, '');

describe('JavaScript prompts', () => {
  it('invokes the named export in each matching module with only the prompt context', async () => {
    write('one.cjs', 'exports.create = context => ({source:"first", context})');
    write('two.cjs', 'exports.create = context => ({source:"second", context})');
    const prompts = await load([{ id: 'file://*.cjs:create', config }]);
    prompts.sort((a, b) => a.label.localeCompare(b.label));
    expect(prompts.map(({ label, config }) => ({ label, config }))).toEqual([
      { label: 'one.cjs:create', config },
      { label: 'two.cjs:create', config },
    ]);
    expect(await Promise.all(prompts.map((p) => p.function!(context)))).toEqual([
      { source: 'first', context: expectedContext },
      { source: 'second', context: expectedContext },
    ]);
  });

  it('loads a default export with an authored label and empty config', async () => {
    write('prompt.mjs', 'export default ctx => ctx');
    const [prompt] = await load([{ id: 'prompt.mjs', label: 'Custom' }]);
    expect(prompt.label).toBe('Custom');
    expect(await prompt.function!(context)).toEqual({ ...expectedContext, config: {} });
    const invokeWithoutProvider = async () => prompt.function!({ vars });
    await expect(invokeWithoutProvider()).rejects.toThrow(/provider/i);
  });

  it('recognizes a bare filename with a function suffix and keeps its source for display', async () => {
    write('prompt.js', 'exports.create = () => "authored text"');
    const [prompt] = await load('prompt.js:create');
    expect(prompt.raw).toContain('authored text');
    expect(prompt.label).toBe('prompt.js:create');
    expect(await prompt.function!(context)).toBe('authored text');
  });

  it('surfaces a broken prompt module during loading', async () => {
    write('broken.cjs', 'throw Error("missing dependency")');
    await expect(load('broken.cjs')).rejects.toThrow(/missing dependency/);
  });
});

describe('Python prompts', () => {
  it('preserves a named function through glob expansion and passes structured context to Python', async () => {
    const source = 'def create(context):\n    return context\n';
    write('prompt.py', source);
    const [prompt] = await load([{ id: 'file://*.py:create', config }]);
    expect(prompt).toMatchObject({ raw: source, label: 'prompt.py:create', config });
    expect(await prompt.function!(context)).toEqual(expectedContext);
  });

  it('executes a legacy script with one JSON argument and preserves multiline stdout', async () => {
    vi.stubEnv('PYTHONIOENCODING', 'utf-8');
    const source = 'import sys\nprint("context")\nprint(sys.argv[1])';
    write('legacy.py', source);
    const [generated] = await load('legacy.py');
    expect(generated.label).toBe('legacy.py: ' + source);
    const configured = getConfiguredPythonPath();
    const python = await validatePythonPath(configured ?? 'python', Boolean(configured));
    const [prompt] = await load([{ id: 'legacy.py', label: 'Legacy', config }]);
    expect(prompt).toMatchObject({ label: 'Legacy', config });
    const output = await cliState.withEnv({ PROMPTFOO_PYTHON: python }, () =>
      prompt.function!(context),
    );
    const [header, body] = output.split('\n');
    expect(header).toBe('context');
    expect(JSON.parse(body)).toEqual(expectedContext);
  });
});

describe('executable prompts', () => {
  async function runNode(source: string) {
    write('prompt file.cjs', source);
    const [prompt] = await readPrompts([
      {
        id: 'exec:node "prompt file.cjs" "user argument"',
        config: { ...config, basePath: directory },
      },
    ]);
    return prompt.function!(context);
  }

  it('runs a quoted argument list in the configured directory and appends context as JSON', async () => {
    const output = await runNode(
      'console.error("progress"); console.log(JSON.stringify([process.argv[2], JSON.parse(process.argv[3])]))',
    );
    expect(JSON.parse(output)).toEqual([
      'user argument',
      { ...expectedContext, config: { ...config, basePath: directory } },
    ]);
  });

  it.each([
    ['stderr alone', 'console.error("no prompt")', /no prompt/],
    ['nonzero exit with stdout', 'console.log("partial"); process.exitCode=2', /command failed/i],
  ])('rejects %s', async (_case, source, message) => {
    await expect(runNode(source)).rejects.toThrow(message);
  });

  it('passes scoped env-file values to overlapping executable prompts', async () => {
    const key = 'PROMPTFOO_EXEC_TEST';
    vi.stubEnv(key, 'host');
    write('env.cjs', 'console.log(process.env.PROMPTFOO_EXEC_TEST)');
    const [prompt] = await readPrompts([
      { id: 'exec:node env.cjs', config: { basePath: directory } },
    ]);
    const values = await Promise.all(
      ['first', 'second'].map((value) =>
        cliState.withEnvFileOverrides({ [key]: value }, () => prompt.function!(context)),
      ),
    );
    expect(values).toEqual(['first', 'second']);
    expect(process.env[key]).toBe('host');
  });

  it('passes shell-style quoted arguments to the script as single arguments', async () => {
    // The last argument is always the JSON context
    write('args.cjs', 'console.log(JSON.stringify(process.argv.slice(2, -1)))');
    const [prompt] = await readPrompts([
      {
        id: `exec:node args.cjs --name="John Smith" "" --x='a b' --empty=""`,
        config: { basePath: directory },
      },
    ]);
    expect(JSON.parse(await prompt.function!(context))).toEqual([
      '--name=John Smith',
      '',
      '--x=a b',
      '--empty=',
    ]);
  });

  it('keys the cache by parser version so output cached for the old argv is not reused', async () => {
    const file = path.join(directory, 'cached.cjs');
    writeFileSync(file, 'console.log("fresh output")');
    const keys: string[] = [];
    const cache = {
      get: vi.fn(async (key: string) => {
        keys.push(key);
        return key.startsWith('exec-prompt:argv-v2:') ? undefined : 'stale output';
      }),
      set: vi.fn(),
    };
    const getCache = vi.spyOn(cacheModule, 'getCache').mockReturnValue(cache as never);
    try {
      const [prompt] = await readPrompts([`exec:"${process.execPath}" "${file}"`], directory);
      const output = await cacheModule.withCacheEnabled(true, () => prompt.function!(context));
      expect(output).toBe('fresh output');
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(/^exec-prompt:argv-v2:/);
    } finally {
      getCache.mockRestore();
    }
  });

  it('uses the display path for an unreadable executable and for a small binary', async () => {
    write('binary.exe', '\0binary');
    const prompts = await load(['missing.sh', { id: 'binary.exe', label: 'Binary' }]);
    expect(prompts.map(({ raw, label }) => ({ raw, label }))).toEqual([
      { raw: 'missing.sh', label: 'missing.sh' },
      { raw: 'binary.exe', label: 'Binary' },
    ]);
  });

  it.runIf(process.platform !== 'win32')(
    'recognizes an extensionless executable and invalidates its cache when the script changes',
    async () => {
      const file = path.join(directory, 'prompt');
      const source = '#!/bin/sh\necho first';
      writeFileSync(file, source, { mode: 0o755 });
      const [prompt] = await load('file://prompt');
      expect(prompt).toMatchObject({ raw: source, label: 'prompt' });
      await cacheModule.withCacheEnabled(true, async () => {
        expect(await prompt.function!(context)).toBe('first');
        writeFileSync(file, '#!/bin/sh\necho second');
        expect(await prompt.function!(context)).toBe('second');
      });
    },
  );
});

it.each(['', '"'])('keeps a checkout-independent label with %j quotes and arguments', async (q) => {
  const executable = path.join(directory, 'task.cjs');
  write('task.cjs', 'console.log(process.argv[2])');
  const [prompt] = await load([`exec:${q}${executable}${q} "two words"`]);
  expect(prompt.label).toBe(`${q}task.cjs${q} "two words"`);
});

it('relativizes a joined executable path without rewriting matching arguments', async () => {
  const file = path.join(directory, 'task.cjs');
  const original = `"${directory}"${path.sep}task.cjs "${file}"`;
  const [prompt] = await load([`exec:${original}`]);
  expect(prompt.label).toBe(`task.cjs "${file}"`);
  expect((await readPrompts(`exec:${original}`))[0].label).toBe(original);
});

it('preserves quoted URLs and path segments in arguments to a relative command', async () => {
  write('args.cjs', 'console.log(JSON.stringify(process.argv.slice(2, -1)))');
  const [prompt] = await readPrompts([
    { id: 'exec:node args.cjs "https://example.com" "a/../b"', config: { basePath: directory } },
  ]);
  expect(JSON.parse(await prompt.function!(context))).toEqual(['https://example.com', 'a/../b']);
});

it('serializes prompt variables once per invocation', async () => {
  write('project.cjs', 'console.log(JSON.parse(process.argv.at(-1)).vars.n)');
  const [prompt] = await readPrompts([
    `exec:"${process.execPath}" "${path.join(directory, 'project.cjs')}"`,
  ]);
  const toJSON = vi.fn(() => 42);
  await cacheModule.withCacheEnabled(true, async () => {
    expect(await prompt.function!({ provider, vars: { n: { toJSON } } })).toBe('42');
  });
  expect(toJSON).toHaveBeenCalledTimes(1);
});

it('does not search PATH for an explicitly local executable', async () => {
  const local = `.${path.sep}${path.basename(process.execPath)}`;
  const [prompt] = await readPrompts([
    { id: `exec:"${local}" --version`, config: { basePath: directory } },
  ]);
  await expect(prompt.function!(context)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(prompt.label).toBe(`"${local}" --version`);
});

it.runIf(process.platform === 'win32')(
  'uses the configuration drive for rooted executables',
  async () => {
    const [prompt] = await readPrompts('exec:"\\prompt tool.exe" "two words"', 'D:\\config');
    expect(prompt.label).toBe('"D:\\prompt tool.exe" "two words"');
  },
);
