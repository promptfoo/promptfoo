import fs from 'node:fs';
import path from 'node:path';

import { createCache } from 'cache-manager';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/cache', async (original) => ({
  ...(await original<typeof import('../../src/cache')>()),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));
let dir: string;
let file: string;
let script: string;
const prompt = '你好 "$HOME" ; prompt';
const write = (source: string) => fs.writeFileSync(file, source);
function enableCache() {
  const cache = createCache();
  vi.mocked(getCache).mockReturnValue(cache);
  vi.mocked(isCacheEnabled).mockReturnValue(true);
  return cache;
}
beforeEach(() => {
  dir = createTempDir('exec-provider-');
  file = path.join(dir, 'script space.cjs');
  script = 'node "' + file + '"';
});
afterEach(() => {
  vi.resetAllMocks();
  removeTempDir(dir);
});

it('loads exec: and sends quoted arguments, prompt, provider config and row data to a child that waits for stdin EOF', async () => {
  write(`
  const guard = setTimeout(() => { console.error('no stdin EOF'); process.exit(1); }, 1200);
  process.stdin.resume();
  process.stdin.on('end', () => {
    clearTimeout(guard);
    const [first,second,prompt,options,context]=process.argv.slice(2);
    console.log(JSON.stringify({first,second,prompt,config:JSON.parse(options).config,vars:JSON.parse(context).vars,cwd:process.cwd()}));
  });
 `);
  const target = await loadApiProvider(`exec:${script} "has 'spaces'" 'another arg'`, {
    basePath: dir,
    options: { config: { model: 'selected' } },
  });
  const vars = { user: 'alice' };
  const res = await target.callApi(prompt, { vars, prompt: { raw: 'source', label: 'row' } });
  expect(JSON.parse(res.output)).toMatchObject({
    first: "has 'spaces'",
    second: 'another arg',
    prompt,
    config: { model: 'selected' },
    vars,
    cwd: fs.realpathSync(dir),
  });
});

it('uses scoped environment values without mutating the host', async () => {
  write('console.log(process.env.PROMPTFOO_REVIEW_ENV_PROBE)');
  const restore = mockProcessEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'host' });
  try {
    const target = new ScriptCompletionProvider(script);
    const run = (value: string) =>
      cliState.withEnvFileOverrides({ PROMPTFOO_REVIEW_ENV_PROBE: value }, () =>
        target.callApi('hello'),
      );
    expect(await Promise.all([run('one'), run('two')])).toEqual([
      { output: 'one' },
      { output: 'two' },
    ]);
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
  } finally {
    restore();
  }
});

it('returns UTF-8 stdout without ANSI escapes, only treating stderr as fatal when stdout is empty', async () => {
  const target = new ScriptCompletionProvider(script);
  write("console.error('警告'); console.log('\\x1b[31m你好\\x1b[0m')");
  expect(await target.callApi(prompt)).toEqual({ output: '你好' });
  write("console.error('\\x1b[31m警告\\x1b[0m')");
  await expect(target.callApi(prompt)).rejects.toThrow(/^警告$/);
  write("console.log('partial');process.exitCode=2");
  await expect(target.callApi(prompt)).rejects.toMatchObject({ code: 2 });
});

it('reuses identical calls and invalidates cache after either script or file argument changes', async () => {
  enableCache();
  const data = path.join(dir, 'input.txt');
  fs.writeFileSync(data, 'one');
  const source = "console.log(require('fs').readFileSync(process.argv[2],'utf8'))";
  write(source);
  const target = new ScriptCompletionProvider(script + ' "' + data + '"');
  expect(target.id()).toBe('exec:' + script + ' "' + data + '"');
  expect(await target.callApi(prompt)).toEqual({ output: 'one' });
  expect(await target.callApi(prompt)).toEqual({ output: 'one', cached: true });
  fs.writeFileSync(data, 'two');
  expect(await target.callApi(prompt)).toEqual({ output: 'two' });
  write(source + ";console.log('changed')");
  expect(await target.callApi(prompt)).toEqual({ output: 'two\nchanged' });
});

it('skips caching a command with no hashable file', async () => {
  const set = vi.spyOn(enableCache(), 'set');
  const target = new ScriptCompletionProvider('node -e "console.log(process.pid)"');
  const first = await target.callApi(prompt);
  expect(first.output).toMatch(/^\d+$/);
  expect(set).not.toHaveBeenCalled();
});

it('waits for executable script cache writes and propagates failures', async () => {
  write("console.log('ok')");
  const provider = new ScriptCompletionProvider(script);
  const cache = enableCache();
  const writing = createDeferred<void>();
  const finish = createDeferred<void>();
  vi.spyOn(cache, 'set')
    .mockImplementationOnce(async (_key, value) => {
      writing.resolve();
      await finish.promise;
      return value;
    })
    .mockRejectedValueOnce(new Error('cache write failed'));
  let settled = false;
  const call = provider.callApi('slow').finally(() => {
    settled = true;
  });
  await writing.promise;
  await new Promise((resolve) => setImmediate(resolve));
  try {
    expect(settled).toBe(false);
  } finally {
    finish.resolve();
  }
  await expect(call).resolves.toMatchObject({ output: 'ok' });
  await expect(provider.callApi('fail')).rejects.toThrow('cache write failed');
});

it.each([false, true])('preserves reused caller context (frozen: %s)', async (frozen) => {
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  const originalProvider = { id: () => 'original', callApi: vi.fn() };
  Object.assign(originalProvider, { self: originalProvider });
  const context = {
    prompt: { raw: 'hello', label: 'greeting' },
    vars: { name: 'Ada' },
    evaluationId: 'context-eval',
    getCache: vi.fn(),
    logger: winstonLogger,
    filters: { upper: (value: string) => value.toUpperCase() },
    originalProvider,
    test: { metadata: {} },
  };
  Object.assign(context.test.metadata, { context });
  const original = { ...context };
  if (frozen) {
    Object.freeze(context);
  }
  for (const turn of ['first turn', 'second turn']) {
    const result = await target.callApi(turn, context);
    expect(JSON.parse(result.output)).toEqual({
      prompt: context.prompt,
      vars: context.vars,
      evaluationId: context.evaluationId,
      test: { metadata: {} },
    });
    expect(Object.keys(context)).toEqual(Object.keys(original));
    for (const key of Object.keys(original) as (keyof typeof original)[]) {
      expect(context[key]).toBe(original[key]);
    }
  }
});

it('does not replay a cached result instead of a custom context projection', async () => {
  const set = vi.spyOn(enableCache(), 'set');
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  for (const projection of [false, true]) {
    const context = { prompt: { raw: '', label: '' }, vars: {}, toJSON: () => projection };
    expect(await target.callApi('same prompt', context)).toEqual({ output: String(projection) });
  }
  expect(set).not.toHaveBeenCalled();
});
