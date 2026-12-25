import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { winstonLogger } from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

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
  const cache = new Map<string, string>();
  vi.mocked(getCache).mockResolvedValue(cache as never);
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

it('separates cache entries by vars', async () => {
  const cache = enableCache();
  write('console.log(JSON.parse(process.argv[4]).vars.role)');
  const target = new ScriptCompletionProvider(script);
  const promptContext = { raw: 'same prompt', label: 'same' };

  expect(
    await target.callApi('same prompt', { prompt: promptContext, vars: { role: 'guest' } }),
  ).toEqual({ output: 'guest' });
  expect(
    await target.callApi('same prompt', { prompt: promptContext, vars: { role: 'intern' } }),
  ).toEqual({ output: 'intern' });
  expect(
    await target.callApi('same prompt', { prompt: promptContext, vars: { role: 'guest' } }),
  ).toEqual({ output: 'guest', cached: true });
  expect(cache.size).toBe(2);
});

it('canonicalizes nested vars before building the cache key', async () => {
  const cache = enableCache();
  write(
    'const { vars } = JSON.parse(process.argv[4]); console.log(`${vars.role}:${vars.profile.region}`)',
  );
  const target = new ScriptCompletionProvider(script);
  const promptContext = { raw: 'same prompt', label: 'same' };

  expect(
    await target.callApi('same prompt', {
      prompt: promptContext,
      vars: { role: 'guest', profile: { region: 'us', tier: 'free' } },
    }),
  ).toEqual({ output: 'guest:us' });
  expect(
    await target.callApi('same prompt', {
      prompt: promptContext,
      vars: { profile: { tier: 'free', region: 'us' }, role: 'guest' },
    }),
  ).toEqual({ output: 'guest:us', cached: true });
  expect(cache.size).toBe(1);
  expect([...cache.keys()][0]).not.toContain('guest');
});

it('ignores evaluator runtime vars when building the cache key', async () => {
  const cache = enableCache();
  write('console.log(JSON.parse(process.argv[4]).vars.role)');
  const target = new ScriptCompletionProvider(script);
  const promptContext = { raw: 'same prompt', label: 'same' };

  expect(
    await target.callApi('same prompt', {
      prompt: promptContext,
      vars: {
        role: 'guest',
        __evalId: 'eval-1',
        __evalStepId: 'test-0-prompt-0-repeat-0',
        __repeatIndex: 0,
      },
    }),
  ).toEqual({ output: 'guest' });
  expect(
    await target.callApi('same prompt', {
      prompt: promptContext,
      vars: {
        role: 'guest',
        __evalId: 'eval-2',
        __evalStepId: 'test-3-prompt-0-repeat-1',
        __repeatIndex: 1,
      },
    }),
  ).toEqual({ output: 'guest', cached: true });
  expect(cache.size).toBe(1);
});

it.each([
  ['secret-named field', { apiKey: 'not-a-real-secret' }],
  ['nested secret-named field', { profile: { password: 'hunter2' } }],
  ['prefixed credential env name', { env: { APP_ENCRYPTIONKEY: 'opaque' } }],
  ['prefixed private key env name', { env: { GCP_PRIVATEKEY: 'opaque' } }],
  ['secret-looking value', { reference: 'sk-123456789012345678901234567890' }],
  ['credential header', { headers: { Authorization: 'Bearer opaque' } }],
  ['credential header tuple', { headers: [['Authorization', 'Basic dTpwYXNz']] }],
  ['JSON-encoded secret field', { requestBody: '{"apiKey":"opaque"}' }],
  ['URL userinfo', { endpoint: 'https://user:pass@example.test/run' }],
  ['URL secret query parameter', { endpoint: 'https://api.example.test/run?api_key=opaque' }],
  ['URL secret fragment', { endpoint: 'https://api.example.test/run#access_token=opaque' }],
])('skips caching calls with a %s', async (_label, vars) => {
  const cache = enableCache();
  write('console.log("ran")');
  const target = new ScriptCompletionProvider(script);
  const promptContext = { raw: 'same prompt', label: 'same' };

  expect(await target.callApi('same prompt', { prompt: promptContext, vars })).toEqual({
    output: 'ran',
  });
  expect(await target.callApi('same prompt', { prompt: promptContext, vars })).toEqual({
    output: 'ran',
  });
  expect(cache.size).toBe(0);
});

it('still caches calls with credential-free header tuples and URL vars', async () => {
  const cache = enableCache();
  write('console.log("ran")');
  const target = new ScriptCompletionProvider(script);
  const promptContext = { raw: 'same prompt', label: 'same' };
  const vars = {
    endpoint: 'https://api.example.test/v1/run?limit=10',
    headers: [['Content-Type', 'application/json']],
  };

  expect(await target.callApi('same prompt', { prompt: promptContext, vars })).toEqual({
    output: 'ran',
  });
  expect(await target.callApi('same prompt', { prompt: promptContext, vars })).toEqual({
    output: 'ran',
    cached: true,
  });
  expect(cache.size).toBe(1);
});

it('skips caching a command with no hashable file', async () => {
  const cache = enableCache();
  const target = new ScriptCompletionProvider('node -e "console.log(process.pid)"');
  const first = await target.callApi(prompt);
  expect(first.output).toMatch(/^\d+$/);
  expect(cache.size).toBe(0);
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
  const cache = enableCache();
  write('console.log(process.argv.at(-1))');
  const target = new ScriptCompletionProvider(script);
  for (const projection of [false, true]) {
    const context = { prompt: { raw: '', label: '' }, vars: {}, toJSON: () => projection };
    expect(await target.callApi('same prompt', context)).toEqual({ output: String(projection) });
  }
  expect(cache.size).toBe(0);
});
