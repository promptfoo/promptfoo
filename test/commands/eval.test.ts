import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import chokidar from 'chokidar';
import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import yaml from 'yaml';
import { enableCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { doEval, EvalRunError, evalCommand } from '../../src/commands/eval';
import { getEnvString } from '../../src/envars';
import * as evaluator from '../../src/evaluator';
import * as accounts from '../../src/globalConfig/accounts';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { EchoProvider } from '../../src/providers/echo';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import * as suggestions from '../../src/suggestions';
import * as cloud from '../../src/util/cloud';
import * as configLoader from '../../src/util/config/load';
import { deleteAllEvals } from '../../src/util/database';
import { createDefaultPromptMetrics } from '../../src/util/eval/promptMetrics';
import * as readline from '../../src/util/readline';
import { __clearFeatureCache } from '../../src/util/server';
import { createEvaluateResult, createEvaluateSummaryV2 } from '../factories/eval';
import { createChatCompletion } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { createMockChatResponse } from '../providers/mockProviderResponses';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

import type { ApiProvider, UnifiedConfig } from '../../src/types/index';

vi.mock('../../src/telemetry');

type Flags = Parameters<typeof doEval>[0] & { resume?: string | boolean };
type Options = Parameters<typeof doEval>[3];
const cli = { eventSource: 'cli' } as const;
const base = { providers: ['echo'], prompts: ['hello'] };
let directory: string;

beforeAll(async () => {
  await runDbMigrations();
  // Install process-wide provider shutdown handlers before measuring per-eval signal listeners.
  await run({ write: false });
});

beforeEach(() => {
  directory = createTempDir();
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  onTestFinished(() => {
    process.exitCode = previousExitCode;
    removeTempDir(directory);
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  enableCache();
  cliState.resume = false;
  cliState.retryMode = false;
  cliState._retryErrorResultIds = undefined;
  await deleteAllEvals();
});

function file(name: string, content: string | object) {
  const filename = path.join(directory, name);
  mkdirSync(path.dirname(filename), { recursive: true });
  const serialize = name.endsWith('.yaml') ? yaml.stringify : JSON.stringify;
  writeFileSync(filename, typeof content === 'string' ? content : serialize(content));
  return filename;
}

function readJson(filename: string) {
  return JSON.parse(readFileSync(filename, 'utf8'));
}

function run(flags: Flags = {}, config: Partial<UnifiedConfig> = {}, options: Options = {}) {
  return doEval(flags, { ...base, ...config }, undefined, options);
}

async function parse(...args: string[]) {
  const program = new Command();
  evalCommand(program, base, undefined).exitOverride();
  await program.parseAsync(['eval', '--no-table', ...args], { from: 'user' });
}

async function runConfig(...args: string[]) {
  await parse('-c', ...args);
  const record = await Eval.latest();
  expect.assert(record, 'No persisted evaluation');
  return record;
}

describe('eval command', () => {
  it('merges repeated CLI tags over command defaults and config tags in the saved record', async () => {
    const config = file('config.yaml', {
      ...base,
      tags: { build: 'local', source: 'local', suite: 'smoke' },
      commandLineOptions: { tags: { build: 'default', source: 'default' } },
    });
    const record = await runConfig(
      config,
      '--tag',
      'build=first',
      '--tag',
      'token=a=b',
      '--tag',
      'empty=',
      '--tag',
      'build=last',
    );
    expect(record.config.tags).toEqual({
      suite: 'smoke',
      source: 'default',
      build: 'last',
      token: 'a=b',
      empty: '',
    });
  });

  it('collects __proto__ as a literal tag name', () => {
    const command = evalCommand(new Command(), base, undefined);
    command.parseOptions(['--tag', 'suite=smoke', '--tag', '__proto__=literal']);
    const { tag } = command.opts();
    expect(Object.getOwnPropertyDescriptor(tag, '__proto__')?.value).toBe('literal');
    expect(Object.getPrototypeOf(tag)).toBe(Object.prototype);
  });

  it.each([
    ['--var', 'invalid'],
    ['--tag', 'invalid'],
    ['--tag', ' = '],
    ['--tag', '=value'],
    ['--tag', ' =value'],
    ['--tag', ' key=value'],
    ['--tag', 'key =value'],
    ['--tag', 'key\t=value'],
  ])('rejects %s with malformed key %j before running', async (flag, value) => {
    await expect(parse(flag, value)).rejects.toMatchObject({
      code: 'commander.invalidArgument',
      message: expect.stringContaining(flag + ' must be specified in key=value format'),
    });
  });

  it('passes whitespace, newlines and extra separators from --var to the prompt', async () => {
    const config = file('vars.yaml', { ...base, prompts: ['[{{a}}][{{b}}][{{c}}]'] });
    const record = await runConfig(config, '--var', 'a=', '--var', 'b= ', '--var', 'c=a=b=c\nend ');
    expect(await record.getResults()).toMatchObject([
      { response: { output: '[][ ][a=b=c\nend ]' } },
    ]);
  });

  it('loads and runs only the providers whose ID or label matches the filter', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ answer: 'remote' }),
    );
    const providers: UnifiedConfig['providers'] = [
      async () => ({ output: 'function' }),
      Object.assign(async () => ({ output: 'named' }), { label: 'Local' }),
      { echo: { label: 'model:2' } },
      { id: 'echo', label: 'Model:3' },
      {
        id: 'https',
        label: 'direct-haiku-4.5',
        config: {
          url: 'https://example.invalid',
          body: { q: '{{prompt}}' },
          transformResponse: 'json.answer',
        },
      },
      { id: 'invalid:do-not-load' },
    ];
    const filterProviders = '^(custom-function-0|Local|model:[23]|direct-haiku-4[.]5)$';
    const result = await run({ filterProviders }, { providers });
    expect(
      Object.fromEntries(
        result.results.map(({ provider, response }) => [
          provider.label || provider.id,
          response?.output,
        ]),
      ),
    ).toEqual({
      'custom-function-0': 'function',
      Local: 'named',
      'model:2': 'hello',
      'direct-haiku-4.5': 'remote',
    });
  });

  it.each([
    { config: {}, args: [], enabled: true },
    { config: { evaluateOptions: { cache: false } }, args: [], enabled: false },
    { config: { commandLineOptions: { cache: false } }, args: [], enabled: false },
    { config: { evaluateOptions: { cache: true } }, args: ['--no-cache'], enabled: false },
  ])(
    'applies the cache setting from -c $config and explicit flags $args',
    async ({ config, args, enabled }) => {
      vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async () => ({
        output: String(isCacheEnabled()),
      }));
      const record = await runConfig(file('config.yaml', { ...base, ...config }), ...args);
      expect(record.runtimeOptions?.cache).toBe(enabled);
      expect(await record.getResults()).toMatchObject([{ response: { output: String(enabled) } }]);
      expect(isCacheEnabled()).toBe(enabled);
    },
  );

  it.each([
    [undefined, 4],
    [3, 3],
  ] as const)('defaults concurrency for caller option %s', async (maxConcurrency, expected) => {
    const result = await run({}, {}, { maxConcurrency });
    expect(result.runtimeOptions?.maxConcurrency).toBe(expected);
  });

  it('enforces --safe-mode for inline JavaScript assertions', async () => {
    const config = file('config.yaml', {
      ...base,
      tests: [{ assert: [{ type: 'javascript', value: 'true' }] }],
    });
    const record = await runConfig(config, '--safe-mode');
    expect(await record.getResults()).toMatchObject([
      { success: false, error: expect.stringContaining('safe mode') },
    ]);
  });

  it('keeps the resolved author and runtime tags on no-write evaluations', async () => {
    vi.stubEnv('CI', 'true');
    vi.stubEnv('PROMPTFOO_AUTHOR', 'ci-placeholder@promptfoo.dev');
    const result = await run({ write: false, tags: { source: 'ci' } });
    expect(result.author).toBe('ci-placeholder@promptfoo.dev');
    expect(result.config.tags).toEqual({ source: 'ci' });
  });

  it('merges CLI vars and overrides the grader without dropping external defaults', async () => {
    file('defaults.yaml', {
      vars: { first: 'kept', last: 'old' },
      options: {
        provider: 'old-grader',
        rubricPrompt: '{"pass":false,"score":0.42,"reason":"graded {{output}}"}',
      },
      assert: [{ type: 'llm-rubric', value: 'Review the answer' }],
    });
    const config = file('config.yaml', {
      ...base,
      prompts: ['{{first}} {{last}}'],
      defaultTest: 'file://defaults.yaml',
    });
    const record = await runConfig(config, '--grader', 'echo', '--var', 'last=new');
    expect(record.config.defaultTest).toMatchObject({ options: { provider: 'echo' } });
    expect(await record.getResults()).toMatchObject([
      {
        response: { output: 'kept new' },
        success: false,
        score: 0.42,
        gradingResult: { reason: 'graded kept new' },
        testCase: {
          options: { provider: { id: 'echo' } },
          assert: [{ type: 'llm-rubric', value: 'Review the answer' }],
        },
      },
    ]);
  });

  it.each([
    { configured: undefined, flag: undefined, rendered: 'abcdefghij' },
    { configured: 7, flag: undefined, rendered: 'abcd...' },
    { configured: 7, flag: 5, rendered: 'ab...' },
  ])(
    'truncates table cells with config $configured and CLI override $flag',
    async ({ configured, flag, rendered }) => {
      const info = vi.spyOn(logger, 'info');
      await run(
        { table: true, tableCellMaxLength: flag },
        {
          prompts: ['abcdefghij'],
          commandLineOptions: { tableCellMaxLength: configured },
        },
      );
      expect(info).toHaveBeenCalledWith(expect.stringContaining(rendered));
    },
  );

  it.each([false, true])(
    'finalizes max-score rows in JSONL with persistence failure=%s',
    async (fails) => {
      if (fails) {
        vi.spyOn(Eval.prototype, 'addResult').mockRejectedValue(new Error('disk full'));
      }
      const jsonl = path.join(directory, 'output.jsonl');
      const json = path.join(directory, 'output.json');
      const result = await run(
        { write: true, output: [jsonl, json] },
        {
          prompts: ['hello A', 'hello B'],
          tests: [{ assert: [{ type: 'contains', value: 'hello' }, { type: 'max-score' }] }],
        },
      );
      expect(result.resultPersistenceFailed).toBe(fails);
      const rows = readFileSync(jsonl, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const expected = [
        { promptIdx: 0, success: true },
        { promptIdx: 1, success: false },
      ];
      expect(rows.sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject(expected);
      expect(readJson(json).evalId).toBe(result.id);
    },
  );
});

describe('cloud config sources', () => {
  const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const http = mockHttp('PROMPTFOO_API_KEY');
  const host = 'https://reports.example/prefix';
  const target = '12345678-1234-4234-8234-123456789abc';
  const grader = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const api = host + '/api/v1/';
  const permissions = api + 'permissions/check';
  const targetUrl = 'https://target.example/chat/completions';
  const provider = (apiBaseUrl: string) => ({
    id: 'openai:gpt-4.1-mini',
    config: { apiBaseUrl, apiKey: 'fixture' },
  });
  const targetProvider = provider('https://target.example');
  const dispatch = () => http.mock.calls.find(([req]) => req.url === targetUrl)?.[0];
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_API_KEY', 'cloud-token');
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', host);
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    __clearFeatureCache();
  });
  afterEach(__clearFeatureCache);

  it('uses the legacy UUID config and saved grader instead of the local default', async () => {
    const grade = { pass: true, score: 0.625, reason: 'saved grader' };
    const saved = {
      providerIds: [target],
      prompts: [{ id: 'prompt-1', content: 'Hello {{name}}' }],
      testCases: [{ vars: { name: 'World' } }],
      delay: 250,
      maxConcurrency: 2,
      verbose: true,
      defaultTest: {
        options: { provider: 'promptfoo://provider/' + grader },
        assert: [{ type: 'llm-rubric', value: 'Greets the user' }],
      },
    };
    const routes: Record<string, unknown> = {
      [api + 'eval/configs/' + uuid]: {
        config: { id: 'config-id', name: 'My Cloud Eval Config', config: saved },
      },
      [api + 'providers/' + target]: { config: targetProvider },
      [api + 'providers/' + grader]: { config: provider('https://grader.example') },
      [permissions]: { errors: [] },
      [targetUrl]: createChatCompletion('Reply'),
      'https://grader.example/chat/completions': createChatCompletion(JSON.stringify(grade)),
    };
    http.mockImplementation(async ({ url }) =>
      url in routes ? Response.json(routes[url]) : new Response(null, { status: 404 }),
    );
    const local = file('promptfooconfig.yaml', base);
    const record = await doEval({ config: [uuid], share: false, cache: false }, base, local, {});
    expect(record.runtimeOptions).toMatchObject({ delay: 250, maxConcurrency: 1 });
    expect(record.config).toMatchObject({
      description: 'My Cloud Eval Config',
      providers: ['promptfoo://provider/' + target],
      prompts: [{ id: 'prompt-1', label: 'Hello {{name}}', raw: 'Hello {{name}}' }],
      tests: saved.testCases,
      metadata: { configId: 'config-id' },
    });
    expect(await dispatch()?.json()).toMatchObject({ messages: [{ content: 'Hello World' }] });
    expect(record.results).toMatchObject([
      { response: { output: 'Reply' }, gradingResult: { componentResults: [grade] } },
    ]);
  });

  it('blocks target dispatch when the project is denied', async () => {
    const metadata = { project: 'restricted' };
    const local = file('config.yaml', { ...base, providers: [targetProvider], metadata });
    http.mockImplementation(async () =>
      Response.json({ error: 'Missing license' }, { status: 403 }),
    );
    const denied = run({ config: [local] });
    await expect(denied).rejects.toBeInstanceOf(cloud.ConfigPermissionError);
    await expect(denied).rejects.toThrow('Missing license');
    const request = http.mock.calls.find(([req]) => req.url === permissions)?.[0];
    expect(await request?.json()).toMatchObject({
      config: { metadata, providers: [{ id: targetProvider.id }] },
    });
    expect(dispatch()).toBeUndefined();
  });

  it.each([
    [{ config: ['local.yaml', uuid] }, 'exactly one -c'],
    [{ config: [uuid], watch: true }, '--watch is not supported'],
  ] as const)('rejects ambiguous cloud options %j before fetching', async (flags, message) => {
    await expect(run({ ...flags, config: [...flags.config] })).rejects.toThrow(message);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('config sources', () => {
  const uuid = '12345678-1234-4234-8234-123456789abc';
  const probeKey = 'PROMPTFOO_REVIEW_ENV_PROBE';
  const template = '{{env.PROMPTFOO_REVIEW_ENV_PROBE}}';
  function envFile(value: string) {
    return { envPath: [file(value + '.env', probeKey + '=' + value)] };
  }
  function expectHost() {
    expect(getEnvString(probeKey)).toBe('host');
    expect(process.env[probeKey]).toBe('host');
  }

  it('reports the UUID and scoped cloud error and restores the host environment', async () => {
    vi.stubEnv(probeKey, 'host');
    vi.spyOn(cloud, 'getEvalConfigFromCloud').mockImplementation(async () => {
      throw new Error('unavailable for ' + getEnvString(probeKey));
    });
    await expect(
      run({ config: [uuid], ...envFile('failed') }, {}, { eventSource: 'mcp' }),
    ).rejects.toThrow(`Failed to load cloud eval config "${uuid}". unavailable for failed`);
    expectHost();
  });

  it.each(['command', 'saved config'])(
    'isolates two overlapping %s environment files',
    async (source) => {
      vi.stubEnv(probeKey, 'host');
      vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'false');
      const both = createDeferred<void>();
      let calls = 0;
      async function scoped() {
        if (++calls === 2) {
          both.resolve();
        }
        await both.promise;
        expect(process.env[probeKey]).toBe('host');
        return getEnvString(probeKey);
      }
      vi.spyOn(cloud, 'getEvalConfigFromCloud').mockImplementation(async () => ({
        ...base,
        tests: [{ vars: {} }],
        prompts: [(await scoped()) + ' ' + template],
      }));
      const options = { eventSource: 'mcp', cache: false } as const;
      const host = { write: false, share: false };
      function evaluate(value: string) {
        const env = envFile(value);
        if (source === 'command') {
          return run({ ...host, config: [uuid], ...env }, {}, options);
        }
        return run(
          host,
          {
            prompts: [template],
            providers: [async (prompt: string) => ({ output: prompt + ' ' + (await scoped()) })],
            tests: [{ vars: {} }],
            commandLineOptions: env,
          },
          options,
        );
      }
      const results = await Promise.all(['first', 'second'].map(evaluate));
      expect(results.map((record) => record.results)).toMatchObject([
        [{ success: true, response: { output: 'first first' } }],
        [{ success: true, response: { output: 'second second' } }],
      ]);
      expectHost();
    },
  );

  it('expands a directory in its original position and skips a config-less directory', async () => {
    const start = file('start.yaml', { ...base, metadata: { first: 1, middle: 1 } });
    const middle = path.dirname(
      file('middle/promptfooconfig.yaml', { ...base, metadata: { middle: 2, last: 2 } }),
    );
    const end = file('end.yaml', { ...base, metadata: { last: 3 } });
    const empty = path.join(directory, 'empty');
    mkdirSync(empty);
    const warn = vi.spyOn(logger, 'warn');
    const fetch = vi.spyOn(cloud, 'getEvalConfigFromCloud');
    const record = await runConfig(start, middle, empty, end);
    expect(record.config.metadata).toEqual({ first: 1, middle: 2, last: 3 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`No configuration file found in directory: ${empty}`),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('runs inline, file and glob scenarios across bracketed config and asset directories', async () => {
    const paths = ['first', 'second'].map((name) => {
      const root = name + '[ab]';
      const scenario = (kind: string) => ({
        config: [{ vars: { group: name + '-' + kind } }],
        tests: ['cases.yaml'],
      });
      file(root + '/cases.yaml', [{ vars: { row: name } }]);
      file(root + '/default.yaml', { vars: { prefix: name, group: 'top' } });
      file(root + '/exact.yaml', scenario('file'));
      file(root + '/other-1.yaml', scenario('other'));
      file(root + '/part-1.yaml', scenario('one'));
      file(root + '/part-2.yaml', scenario('two'));
      file(name + 'a/part-1.yaml', scenario('wrong'));
      file(name + 'a/other-1.yaml', scenario('wrong'));
      const config = {
        providers: ['echo'],
        prompts: ['{{prefix}} {{group}} {{row}}'],
        tests: ['cases.yaml'],
        defaultTest: 'file://default.yaml',
        scenarios: [
          scenario('inline'),
          'file://exact.yaml',
          'file://other-*.yaml',
          'file://part-*.yaml',
        ],
      };
      if (name === 'first') {
        return file('first.yaml', { ...config, basePath: path.join(directory, root) });
      }
      file(root + '/config.yaml', config);
      return path.join(directory, 'second*/config.yaml');
    });
    file('scalar/nested.yaml', [{ vars: { row: 'scalar' } }]);
    file('scalar/exact.yaml', { description: 'final', config: [{}], tests: 'file://nested.yaml' });
    const scalar = file('scalar/config.yaml', { prompts: [], scenarios: 'file://exact.yaml' });

    const record = await runConfig(...paths, scalar);
    const outputs = (await record.getResults()).map((r) => r.response?.output);
    expect(outputs.splice(0, 2)).toEqual(['second top first', 'second top second']);
    for (const name of ['first', 'second']) {
      expect(outputs.splice(0, 3)).toEqual([
        `second ${name}-inline ${name}`,
        `second ${name}-file ${name}`,
        `second ${name}-other ${name}`,
      ]);
      // The two matches within the final glob have no defined order.
      expect(outputs.splice(0, 2).sort()).toEqual([
        `second ${name}-one ${name}`,
        `second ${name}-two ${name}`,
      ]);
    }
    expect(outputs).toEqual(['second top scalar']);
    expect(record.config.scenarios?.at(-1)).toMatchObject({ description: 'final' });
  });

  it('accepts a directory string from programmatic callers', async () => {
    file('promptfooconfig.yaml', { ...base, prompts: ['from directory'] });
    const result = await run({ config: directory as unknown as string[] });
    expect(result.results).toMatchObject([{ response: { output: 'from directory' } }]);
  });

  it('reports every empty directory without falling back to the working config', async () => {
    const empty = path.join(directory, 'second');
    mkdirSync(empty);
    await expect(run({ config: [directory, empty] })).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining(`No configuration file found in ${directory}, ${empty}`),
    });
  });
});

// Await the callback registered by doEval so a change finishes before assertions run.
function observeWatch() {
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
  const ready = createDeferred<void>();
  const watch = vi.spyOn(chokidar, 'watch').mockImplementation(() => {
    ready.resolve();
    return watcher as unknown as ReturnType<typeof chokidar.watch>;
  });
  return {
    watcher,
    ready: ready.promise,
    paths: () => watch.mock.lastCall![0],
    change: async (filename: string) => {
      for (const listener of watcher.listeners('change')) {
        await listener(filename);
      }
    },
  };
}

function reached(barrier: Promise<void>, task: Promise<unknown>) {
  return Promise.race([
    barrier,
    task.then(() => {
      throw new Error('Evaluation finished before reaching the pending operation');
    }),
  ]);
}

function newListeners(signal: 'SIGINT' | 'SIGTERM') {
  const before = process.listeners(signal);
  return () => process.listeners(signal).filter((listener) => !before.includes(listener));
}

describe('watch mode', () => {
  it('evaluates and watches row files under every globbed and explicit config', async () => {
    const { paths } = observeWatch();
    const names = ['group-a', 'group-b', 'literal'];
    const cases = names.map((name) => {
      file(name + '/prompt.txt', name);
      file(name + '/optional/other.txt', 'skip');
      file(name + '/config.yaml', {
        providers: ['echo'],
        prompts: [
          name === 'literal' ? { id: 'file://prompt.txt', label: name } : 'file://prompt.txt',
        ],
        tests: ['good/*.yaml', 'optional/*.yaml'],
      });
      return file(name + '/good/one.yaml', [{ vars: { source: name } }]);
    });
    const scalar = file('group-a/rows.yaml', [{ vars: { source: 'scalar' } }]);
    file('group-a/config-scalar.yaml', { prompts: [], tests: 'file://rows.yaml' });
    const generator = file(
      'group-b/cases.mjs',
      'export const makeTests = () => [{ vars: { source: "generated" } }]',
    );
    file('group-b/config-generator.yaml', {
      prompts: [],
      tests: { path: 'file://cases.mjs:makeTests' },
    });
    const result = await run({
      watch: true,
      config: [
        path.join(directory, 'group-*/config*.yaml'),
        path.join(directory, 'literal/config.yaml'),
      ],
    });
    const exported = file('exported.yaml', (await result.toResultsFile()).config);
    const replay = await run({ config: [exported] });
    for (const evaluation of [result, replay]) {
      const outputs = evaluation.results
        .filter((r) => r.testIdx === 0)
        .map((r) => r.response?.output);
      expect(outputs.sort()).toEqual(names);
    }
    const rows = result.results
      .filter((r) => r.promptIdx === 0)
      .map((r) => r.testCase.vars?.source);
    expect(rows.pop()).toBe('literal');
    expect(rows.sort()).toEqual(['generated', 'group-a', 'group-b', 'scalar']);
    expect(paths()).toEqual(expect.arrayContaining([...cases, scalar, generator]));
    expect(paths()).not.toContain(generator + ':makeTests');
  });

  it.each(['yaml', 'json', 'jsonl'])(
    'watches each dependency at its loader base inside %s rows',
    async (ext) => {
      const { paths } = observeWatch();
      const cases = 'rows/cases.' + ext;
      const rows = [
        { vars: ['values.yaml', 'override.yaml'], provider: 'file://provider.yaml' },
        { vars: { doc: 'file://model.py:call_api' }, provider: 'file://model.py:call_api' },
        { provider: { id: 'file://other.py:call_api' } },
      ];
      const source = file(
        cases,
        ext === 'jsonl' ? rows.map((row) => JSON.stringify(row)).join('\n') : rows,
      );
      const provider = file('provider.yaml', { id: 'echo', label: 'selected' });
      file('rows/provider.yaml', { id: 'echo', label: 'shadow' });
      function dependencies(prefix: string) {
        return [
          file(prefix + 'model.py', ''),
          file(prefix + 'other.py', ''),
          file(prefix + 'values.yaml', { topic: prefix + 'values', version: 'old' }),
          file(prefix + 'override.yaml', { version: prefix + 'override' }),
        ];
      }
      const root = dependencies('');
      const nested = dependencies('rows/');
      for (const tests of [[cases], 'rows/cases*.' + ext, 'file://' + cases]) {
        const atRoot = tests === 'file://' + cases && ext !== 'yaml';
        const config = file('suite.json', { ...base, prompts: ['{{topic}} {{version}}'], tests });
        // All rows contribute watch paths, even when only the first one runs.
        const result = await run({ watch: true, filterRange: '0:1', config: [config] });
        expect(result.results).toMatchObject([
          {
            testCase: { provider: { label: 'selected' } },
            response: { output: atRoot ? 'values override' : 'rows/values rows/override' },
          },
        ]);
        const scriptsAndVars = atRoot ? root : nested;
        expect(new Set(paths())).toEqual(
          new Set([config, source, provider, path.join(directory, 'model.py'), ...scriptsAndVars]),
        );
      }
    },
  );

  it('watches templated YAML and generator inputs from the merged env and retries their rows after deletion', async () => {
    const { paths } = observeWatch();
    vi.stubEnv('DIR', undefined);
    const yaml = 'file://{{env.DIR}}/cases.yaml';
    const script = 'file://{{env.DIR}}/rows.cjs';
    const targets: string[] = [];
    const expected: string[] = [];
    const sources = { yaml, list: [yaml], script, scripts: [script], descriptor: { path: script } };
    const config = Object.entries(sources).map(([dir, tests]) => {
      const labels = [dir + '-alpha', dir + '-beta'];
      expected.push(...labels);
      const rows = labels.map((label) => ({ vars: { label } }));
      if (dir === 'yaml' || dir === 'list') {
        targets.push(file(dir + '/data/cases.yaml', rows));
      } else {
        targets.push(
          file(dir + '/data/rows.cjs', 'module.exports = () => ' + JSON.stringify(rows)),
        );
      }
      return file(dir + '/config.yaml', { providers: ['echo'], prompts: ['{{label}}'], tests });
    });
    config.push(file('env.yaml', { prompts: [], env: { DIR: 'data' } }));
    const offline = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (prompt) => ({ error: prompt }));
    const original = await run({ config, watch: true, write: true, cache: false });
    expect((await original.getResults()).map((row) => row.error)).toEqual(expected);
    expect(paths()).toEqual(expect.arrayContaining(targets));
    for (const target of targets) {
      unlinkSync(target);
    }
    offline.mockRestore();
    const retry = await run({ retryErrors: true });
    expect(retry.id).toBe(original.id);
    expect((await retry.getResults()).map((row) => row.response?.output)).toEqual(expected);
  });

  it.each(['relative', 'absolute'])(
    'watches discovered and explicit sources with %s basePath',
    async (mode) => {
      const { paths } = observeWatch();
      const cases = file('suite/assets[ab]/cases.yaml', [{ vars: { source: 'assets' } }]);
      file('suite/assets[ab]/default.yaml', { vars: { prefix: 'default' } });
      const shadow = file('suite/cases.yaml', [{ vars: { source: 'suite' } }]);
      const basePath = path.dirname(cases);
      const config = file('suite/config.yaml', {
        providers: ['echo'],
        prompts: ['{{prefix}} {{source}}'],
        basePath: mode === 'relative' ? 'assets[ab]' : basePath,
        tests: 'cases.yaml',
        defaultTest: 'file://default.yaml',
      });
      for (const flags of [{ watch: true }, { watch: true, config: [config] }]) {
        const result = await doEval(flags, {}, flags.config ? undefined : config, {});
        expect(paths()).toContain(cases);
        expect(paths()).not.toContain(shadow);
        expect(result.config).toMatchObject({ basePath, tests: [{ vars: { source: 'assets' } }] });
        expect(result.results).toMatchObject([{ response: { output: 'default assets' } }]);
        const replay = await run({}, JSON.parse(JSON.stringify(result.config)));
        expect(replay.config.basePath).toBe(basePath);
        expect(replay.results).toMatchObject([{ response: { output: 'default assets' } }]);
      }
    },
  );

  it('grades supplied outputs without loading or watching test sources replaced by --assertions', async () => {
    const { paths } = observeWatch();
    const ignored = file('ignored.cjs', "throw new Error('Ignored source was executed');");
    const config = file('config.yaml', { ...base, tests: ['file://ignored.cjs'] });
    const assertions = file('assertions.yaml', '- type: contains\n  value: selected');
    file('outputs.json', ['selected output', 'different']);
    const previousCwd = process.cwd();
    process.chdir(directory);
    onTestFinished(() => process.chdir(previousCwd));
    const result = await run({
      config: [config],
      watch: true,
      assertions,
      modelOutputs: 'outputs.json',
    });
    expect(result.results).toMatchObject([
      { response: { output: 'selected output' }, success: true },
      { response: { output: 'different' }, success: false },
    ]);
    expect(paths()).toContain(config);
    expect(paths()).not.toContain(ignored);
  });

  it('watches dependencies from a JS config and announces readiness and errors', async () => {
    const { watcher, paths } = observeWatch();
    const prompt = file('prompt.txt', 'hello');
    const second = file('second.txt', 'world');
    const provider = file('provider.yaml', { id: 'echo' });
    const cases = file('cases.yaml', [{ vars: { name: 'test' } }]);
    const body = file('body.txt', 'body');
    const config = file(
      'config.cjs',
      `module.exports = {
      prompts: ['file://prompt.txt', { id: 'file://second.txt', label: 'second' }],
      providers: ['file://provider.yaml'],
      tests: ['file://cases.yaml', { vars: { body: 'file://body.txt' } }]
    }`,
    );
    await run({ watch: true, config: [config] });
    expect(paths()).toEqual(
      expect.arrayContaining([config, prompt, second, provider, cases, body]),
    );
    expect(chokidar.watch).toHaveBeenCalledWith(paths(), expect.objectContaining({ atomic: true }));
    const info = vi.spyOn(logger, 'info');
    watcher.emit('ready');
    expect(info).toHaveBeenCalledWith(expect.stringContaining(config));
    const error = vi.spyOn(logger, 'error');
    watcher.emit('error', new Error('watch failed'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('watch failed'));
  });

  it.each([
    { vars: true, expected: 'suite/vars.csv' },
    { vars: true, override: true, expected: 'assets/vars.csv' },
    { tests: true, expected: 'tests.csv' },
    { vars: true, tests: true, expected: 'tests.csv' },
  ])('watches only the selected CLI file for %j', async ({ vars, tests, override, expected }) => {
    const { paths } = observeWatch();
    const local = file('suite/vars.csv', 'name\nsuite/vars.csv');
    const asset = file('assets/vars.csv', 'name\nassets/vars.csv');
    const target = file('tests.csv', 'name\ntests.csv');
    const ignored = file('suite/ignored.yaml', [{ vars: { name: 'ignored' } }]);
    const config = file('suite/config.yaml', {
      ...base,
      prompts: ['{{name}}'],
      tests: 'file://ignored.yaml',
      ...(override && { basePath: path.dirname(asset) }),
    });
    const result = await run({
      config: [config],
      watch: true,
      ...(vars && { vars: 'vars.csv' }),
      ...(tests && { tests: path.relative(process.cwd(), target) }),
    });
    expect(result.results).toMatchObject([{ response: { output: expected } }]);
    for (const filename of [ignored, local, asset, target]) {
      expect(paths().includes(filename)).toBe(filename === path.join(directory, expected));
    }
  });

  it('keeps the CLI running until Ctrl-C and releases its signal handlers', async () => {
    const { ready, watcher } = observeWatch();
    const interrupt = newListeners('SIGINT');
    const terminate = newListeners('SIGTERM');
    const config = file('config.yaml', base);
    const settled = vi.fn();
    const pending = run({ watch: true, write: false, config: [config] }, {}, cli).then(settled);
    await reached(ready, pending);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      expect(watcher.close).not.toHaveBeenCalled();
    } finally {
      interrupt()[0]?.('SIGINT');
      await pending;
    }
    expect(watcher.close).toHaveBeenCalledOnce();
    expect(interrupt()).toEqual([]);
    expect(terminate()).toEqual([]);
  });

  it('returns control and leaves the watcher open for an embedding caller', async () => {
    const { watcher, paths } = observeWatch();
    const interrupt = newListeners('SIGINT');
    const config = file('config.yaml', base);
    await doEval({ watch: true }, base, config, {});
    expect(paths()).toContain(config);
    expect(interrupt()).toEqual([]);
    expect(watcher.close).not.toHaveBeenCalled();
  });

  it('returns the completed CLI evaluation with an error status when there is no file to watch', async () => {
    const completed = await run({ watch: true }, {}, cli);
    expect(completed.getStats().successes).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it('rejects a fileless watch for library callers', async () => {
    await expect(run({ watch: true })).rejects.toMatchObject({
      name: 'EvalRunError',
      exitCode: 1,
      message: expect.stringContaining('Could not locate config file'),
    });
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    new configLoader.ConfigResolutionError('Add a prompt'),
    new EvalRunError('Missing required API keys'),
    new evaluator.PromptSuggestionsRejectedError(),
  ])('recovers from $name on a later edit', async (failure) => {
    const { change } = observeWatch();
    const config = file('config.yaml', base);
    const output = path.join(directory, 'results.json');
    await run({ watch: true, config: [config], output: [output] });
    const error = vi.spyOn(logger, 'error');
    if (failure instanceof evaluator.PromptSuggestionsRejectedError) {
      vi.spyOn(evaluator, 'evaluate').mockRejectedValueOnce(failure);
    } else {
      vi.spyOn(configLoader, 'resolveConfigs').mockRejectedValueOnce(failure);
    }
    await change(config);
    expect(error).toHaveBeenCalledWith(failure.message);
    expect(process.exitCode).toBeUndefined();
    file('config.yaml', { ...base, prompts: ['after edit'] });
    await change(config);
    expect(readJson(output).results.results).toMatchObject([
      { response: { output: 'after edit' } },
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('recovers when a scenario rerun report is fixed between watch edits', async () => {
    const { change } = observeWatch();
    const test = { vars: { name: 'case' } };
    const config = file('config.yaml', { ...base, scenarios: [{ config: [{}], tests: [test] }] });
    const previous = { results: { results: [{ ...test, success: false }] } };
    const filterFailing = file('previous.json', previous);
    await run({ watch: true, config: [config], filterFailing });
    const error = vi.spyOn(logger, 'error');
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    file('previous.json', '{');
    await change(config);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(filterFailing));
    expect(target).not.toHaveBeenCalled();
    file('previous.json', previous);
    await change(config);
    expect(target).toHaveBeenCalledOnce();
  });

  it('blocks a watch edit on email validation and evaluates the next valid edit', async () => {
    const { change } = observeWatch();
    const config = file('config.yaml', base);
    await run({ watch: true, config: [config] });
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    vi.spyOn(accounts, 'promptForEmailUnverified').mockResolvedValue({
      emailNeedsValidation: true,
    });
    const email = vi
      .spyOn(accounts, 'checkEmailStatusAndMaybeExit')
      .mockRejectedValueOnce(
        new accounts.EmailValidationError('email_verification_required', 'Verify your email'),
      );
    file('config.yaml', {
      ...base,
      tests: [{ vars: { name: 'test' } }],
      redteam: { plugins: [{ id: 'harmful' }] },
    });
    await change(config);
    expect(email).toHaveBeenCalledOnce();
    expect(target).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    file('config.yaml', { ...base, prompts: ['after edit'] });
    await change(config);
    expect(target.mock.calls.map(([prompt]) => prompt)).toEqual(['after edit']);
  });

  it('keeps overlapping watch runs tied to their own config, options and outputs', async () => {
    const { change } = observeWatch();
    const output = (name: string) => path.join(directory, name + '.json');
    function edit(name: string, timeoutMs?: number) {
      const privateRun = name === 'watch-a';
      const envPath = file(
        name + '/config.env',
        privateRun ? 'PROMPTFOO_STRIP_TEST_VARS=true' : '',
      );
      file(
        name + '/grader.js',
        `module.exports = class {
        id() {return 'judge'}
        async callApi() {return {output: JSON.stringify({pass:true,score:0.5,reason:'graded by ${name}'})}}
      }`,
      );
      return file('config.yaml', {
        ...base,
        prompts: ['hello', 'pending'],
        basePath: path.dirname(envPath),
        tests: [
          {
            vars: { name },
            metadata: { name },
            options: { runSerially: true },
            assert: [{ type: 'llm-rubric', value: 'Check output' }],
          },
        ],
        description: name,
        metadata: { run: name },
        commandLineOptions: { tags: { source: name }, envPath },
        evaluateOptions: { timeoutMs },
        outputPath: output(name),
        env: privateRun
          ? {
              PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
              PROMPTFOO_STRIP_METADATA: 'true',
              PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
            }
          : {},
      });
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async (prompt) => {
      if (prompt === 'pending') {
        vi.advanceTimersByTime(1000);
      }
      return { output: prompt };
    });
    const config = edit('initial');
    await run(
      { watch: true, config: [config], grader: 'file://grader.js' },
      {},
      { timeoutMs: 999 },
    );
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const basePaths = new Map();
    vi.spyOn(cloud, 'checkCloudPermissions').mockImplementation(async (config) => {
      if (config.description === 'watch-a') {
        started.resolve();
        await release.promise;
      }
      basePaths.set(config.description, cliState.basePath);
    });
    const pending = change(edit('watch-a', 111));
    try {
      await reached(started.promise, pending);
      await change(edit('watch-b', 222));
    } finally {
      release.resolve();
      await pending;
    }
    await change(edit('watch-c'));
    for (const [name, timeoutMs] of [
      ['watch-a', 111],
      ['watch-b', 222],
      ['watch-c', 999],
    ] as const) {
      expect(basePaths.get(name)).toBe(path.join(directory, name));
      const saved = readJson(output(name));
      const stripped = name === 'watch-a';
      expect(saved.config).toMatchObject({
        defaultTest: { options: { provider: 'file://grader.js' } },
        description: name,
        tags: { source: name },
        metadata: { run: name },
      });
      expect(saved.results.prompts[0].raw).toBe(stripped ? '[prompt stripped]' : 'hello');
      const [row, timeout] = saved.results.results;
      expect(row.gradingResult.componentResults).toMatchObject([
        { pass: true, score: 0.5, reason: 'graded by ' + name },
      ]);
      expect(timeout.error).toContain(`timed out after ${timeoutMs}ms`);
      expect(row.response.output).toBe(stripped ? '[output stripped]' : 'hello');
      expect(row.vars).toEqual(stripped ? {} : { name });
      expect(row.metadata).toEqual(stripped ? {} : expect.objectContaining({ name }));
    }
  });
});

describe('resume and retry', () => {
  it.each([
    [{ resume: true, retryErrors: true }, '--resume and --retry-errors'],
    [{ resume: true, write: false }, '--resume with --no-write'],
    [{ retryErrors: true, write: false }, '--retry-errors with --no-write'],
    [{ resume: 'latest', tags: { build: 'new' } }, '--tag with --resume'],
    [{ retryErrors: true, tags: { build: 'new' } }, '--tag with --retry-errors'],
  ] as const)('rejects conflicting options %j for reusable callers', async (flags, conflict) => {
    await expect(run(flags)).rejects.toMatchObject({
      name: 'EvalRunError',
      exitCode: 1,
      message: expect.stringContaining(conflict),
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('reports a conflicting option to CLI callers', async () => {
    const error = vi.spyOn(logger, 'error');
    await parse('--resume', '--retry-errors');
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--resume and --retry-errors'));
  });

  async function pendingCopy(original: Eval, prompts = original.config.prompts) {
    const record = await Eval.create({ ...original.config, prompts }, [], {
      completedPrompts: original.prompts.map(({ metrics, ...prompt }) => prompt),
      runtimeOptions: original.runtimeOptions,
    });
    return record;
  }

  it.each(['resume', 'retry'])(
    'finalizes the saved stream and explicit outputs on %s without replacing the original JSON',
    async (action) => {
      const shared = path.join(directory, 'shared.jsonl');
      const outputPath = [
        path.join(directory, 'original.json'),
        path.join(directory, 'original.jsonl'),
        shared,
      ];
      const output = [path.join(directory, 'replay.json'), path.join(directory, 'replay.jsonl')];
      vi.spyOn(EchoProvider.prototype, 'callApi')
        .mockResolvedValueOnce({ error: 'initial failure' })
        .mockResolvedValue({ output: 'replayed response' });
      const original = await run({ write: true, cache: false }, { outputPath });
      const saved = readFileSync(outputPath[0], 'utf8');
      const record = action === 'resume' ? await pendingCopy(original) : original;
      const flags = action === 'resume' ? { resume: record.id } : { retryErrors: true };
      const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
      const requested = [output[0], shared, output[1]];
      const result = await run({ ...flags, write: true, output: requested, cache: false });
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining([outputPath[1], shared, ...output].join(', ')),
      );
      expect(result.config.outputPath).toEqual(outputPath);
      expect(readFileSync(outputPath[0], 'utf8')).toBe(saved);
      expect(readJson(output[0]).results.results).toMatchObject([
        { response: { output: 'replayed response' } },
      ]);
      for (const stream of [outputPath[1], shared, output[1]]) {
        const rows = readFileSync(stream, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(rows).toMatchObject([{ response: { output: 'replayed response' } }]);
      }
    },
  );

  it.each(['resume', 'retry'])(
    'replays the original prompt text, target and repeat count on %s after a file edit',
    async (action) => {
      const prompt = file('prompt.txt', 'original');
      const config = file('config.yaml', {
        providers: [
          { id: 'echo', label: 'other' },
          { id: 'echo', label: 'selected' },
        ],
        prompts: ['file://prompt.txt'],
      });
      vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ error: 'offline' });
      const original = await run({
        config: [config],
        write: true,
        repeat: 2,
        cache: false,
        filterProviders: 'selected',
      });
      expect(await original.getResults()).toMatchObject([{ success: false }, { success: false }]);
      vi.mocked(EchoProvider.prototype.callApi).mockRestore();
      writeFileSync(prompt, 'edited');
      const record = action === 'resume' ? await pendingCopy(original) : original;
      const warn = vi.spyOn(logger, 'warn');
      const flags = action === 'resume' ? { resume: record.id } : { retryErrors: true };
      const result = await run({ ...flags, filterProviders: 'other', repeat: 1, cache: true });
      expect(result.id).toBe(record.id);
      const saved = (await Eval.findById(record.id))!;
      const expected = {
        provider: { label: 'selected' },
        success: true,
        response: { output: 'original' },
      };
      expect(await saved.getResults()).toMatchObject([expected, expected]);
      expect(saved.getStats()).toMatchObject({ successes: 2, errors: 0 });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Ignoring --filter-providers/--filter-targets "other"'),
      );
    },
  );

  describe('saved columns', () => {
    const send = mockHttp('OPENAI_');
    const model = { id: 'openai:chat:gpt-4o-mini', config: { temperature: 0.5 } };
    const text = { id: 'Text {{name}}', label: 'original', config: { temperature: 0 } };

    async function resumeColumns(
      config: Partial<UnifiedConfig>,
      changedPrompts?: UnifiedConfig['prompts'],
    ) {
      vi.stubEnv('OPENAI_API_KEY', 'test-key');
      const original = await run(
        { write: true, cache: false },
        {
          providers: [model],
          tests: [{ vars: { name: 'Ada' } }],
          ...config,
        },
      );
      const pending = await pendingCopy(original, changedPrompts);
      send.mockImplementation(async (request) => {
        if (!request.url.endsWith('/chat/completions')) {
          return Response.json({});
        }
        const { messages, temperature } = await request.json();
        return Response.json(createMockChatResponse(temperature + ': ' + messages[0].content).data);
      });
      const result = await run({ resume: pending.id });
      expect(result.id).toBe(pending.id);
      const rows = (await result.getResults()).sort((a, b) => a.promptIdx - b.promptIdx);
      expect(result.prompts.map((p) => p.id)).toEqual(original.prompts.map((p) => p.id));
      return rows.map(({ prompt, response }) => [prompt.label, response?.output]);
    }

    it('replays two equally labeled prompts with their own sampling settings', async () => {
      expect(
        await resumeColumns({ prompts: [text, { ...text, config: { temperature: 1 } }] }),
      ).toEqual([
        ['original', '0: Text Ada'],
        ['original', '1: Text Ada'],
      ]);
    });

    it('replays an accepted suggestion without asking for another', async () => {
      const generate = vi
        .spyOn(suggestions, 'generatePrompts')
        .mockResolvedValue({ prompts: ['Ask {{name}}'], tokensUsed: { total: 7 } });
      vi.spyOn(readline, 'promptYesNo').mockResolvedValue(true);
      expect(
        await resumeColumns({ prompts: [text], evaluateOptions: { generateSuggestions: true } }),
      ).toEqual([
        ['original', '0: Text Ada'],
        ['Ask {{name}}', '0.5: Ask Ada'],
      ]);
      expect(generate).toHaveBeenCalledOnce();
    });

    function callable() {
      const source = file('prompt.cjs', "module.exports = ({vars}) => 'Live ' + vars.name;");
      return { id: 'file://' + source, label: 'callable' };
    }

    it('replays saved settings and labels when the target excluded the callable', async () => {
      const script = callable();
      expect(
        await resumeColumns(
          {
            providers: [{ ...model, prompts: ['original'] }],
            prompts: [text, script],
          },
          [{ ...text, label: '../suite/text', config: { temperature: 1 } }, script],
        ),
      ).toEqual([['original', '0: Text Ada']]);
    });

    it('replays a live callable for two providers with the same ID', async () => {
      expect(
        await resumeColumns({
          prompts: [callable()],
          providers: [model, { ...model, config: { temperature: 1 } }],
        }),
      ).toEqual([
        ['callable', '0.5: Live Ada'],
        ['callable', '1: Live Ada'],
      ]);
    });
  });

  it('returns a completed evaluation without invoking the target when there are no errors', async () => {
    const completed = await run({ write: true });
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    const retry = await run({ retryErrors: true });
    expect(retry.id).toBe(completed.id);
    expect(retry.getStats().successes).toBe(1);
    expect(target).not.toHaveBeenCalled();
  });

  it.each([
    { filter: 'missing', message: 'matched no providers', retry: true },
    { filter: '[', message: 'Invalid regular expression', retry: true },
    { filter: 'missing', message: 'matched no providers', retry: false },
    { filter: '[', message: 'Invalid regular expression', retry: false },
    { filter: ['selected'], message: 'Stored provider filter is invalid', retry: false },
  ])(
    'preserves error rows for unusable stored filter $filter on retry=$retry',
    async ({ filter, message, retry }) => {
      const target = vi
        .spyOn(EchoProvider.prototype, 'callApi')
        .mockResolvedValue({ error: 'offline' });
      const record = await run({ write: true });
      const [row] = await record.getResults();
      expect(row.success).toBe(false);
      target.mockClear();
      record.runtimeOptions = { providerFilter: filter as string };
      if (filter !== 'missing') {
        record.config.providers = ['file://' + path.join(directory, 'unavailable.cjs')];
      }
      await record.save();
      await expect(run(retry ? { retryErrors: true } : { resume: record.id })).rejects.toThrow(
        message,
      );
      expect(target).not.toHaveBeenCalled();
      expect(await record.getResults()).toMatchObject([{ id: row.id, success: false }]);
      expect(cliState.resume).toBeFalsy();
      expect(cliState.retryMode).toBeFalsy();
      expect(cliState._retryErrorResultIds).toBeUndefined();
    },
  );
});

it('recovers saved outcomes before applying the CLI pass-rate threshold on resume', async () => {
  const target = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValueOnce({ output: 'pass' })
    .mockResolvedValueOnce({ output: 'fail' })
    .mockResolvedValueOnce({ error: 'unavailable' });
  const record = await run(
    { write: true, maxConcurrency: 1 },
    {
      prompts: ['a', 'b', 'c'],
      tests: [{ assert: [{ type: 'equals', value: 'pass' }] }],
    },
  );
  // Rows can survive an interruption before the next prompt metrics flush.
  record.prompts[1].metrics!.testFailCount = 0;
  record.prompts[2].metrics!.testErrorCount = 0;
  await record.save();
  target.mockClear();
  await run({ resume: record.id }, {}, cli);
  expect(target).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(100);
  expect((await Eval.findById(record.id))!.getStats()).toMatchObject({
    successes: 1,
    failures: 1,
    errors: 1,
  });
});

describe('resumed cache-hit accounting', () => {
  async function saved(counts: (number | undefined)[]) {
    const columns = counts.map((testCacheHitCount, index) => ({
      raw: 'prompt ' + index,
      label: 'prompt ' + index,
      provider: 'echo',
      metrics: {
        ...createDefaultPromptMetrics(),
        testCacheHitCount,
        score: 7,
        cost: 0.5,
        totalLatencyMs: 123,
        namedScores: { quality: 0.75 },
      },
    }));
    const record = await Eval.create({ ...base, prompts: columns.map((p) => p.raw) }, [], {
      completedPrompts: columns,
    });
    return (await Eval.findById(record.id))!;
  }

  it('recovers missing target cache hits from SQLite after an interrupted scan', async () => {
    const record = await saved([undefined, undefined, 0, 5, undefined]);
    for (const [testIdx, flags] of [
      [true, false, true, true, undefined],
      [true, true],
    ].entries()) {
      for (const [promptIdx, cached] of flags.entries()) {
        const success = testIdx !== 1 || promptIdx !== 1;
        await record.addResult(
          createEvaluateResult({
            provider: { id: 'echo' },
            prompt: record.prompts[promptIdx],
            promptIdx,
            testIdx,
            success,
            response:
              cached === undefined
                ? undefined
                : { output: 'answer', cached, tokenUsage: { cached: cached ? 0 : 99 } },
            gradingResult: {
              pass: success,
              score: 0,
              reason: 'graded',
              tokensUsed: { cached: 22 },
            },
          }),
        );
      }
    }
    const read = Eval.prototype.fetchResultsBatched;
    vi.spyOn(Eval.prototype, 'fetchResultsBatched')
      .mockImplementationOnce(async function* (this: Eval) {
        for await (const batch of read.call(this, 1)) {
          yield batch;
          throw new Error('Saved results unavailable');
        }
      })
      .mockImplementationOnce(function (this: Eval) {
        return read.call(this, 1);
      });
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    const persisted = async () => (await Eval.findById(record.id))!.prompts.map((p) => p.metrics);
    const before = await persisted();
    await expect(run({ resume: record.id })).rejects.toThrow('Saved results unavailable');
    expect(await persisted()).toEqual(before);
    await run({ resume: record.id });
    expect(target).not.toHaveBeenCalled();
    expect(await persisted()).toEqual(
      [2, 1, 0, 5, 0].map((testCacheHitCount, i) => ({
        ...before[i],
        testCacheHitCount,
        testPassCount: i === 0 ? 2 : 1,
        testFailCount: i === 1 ? 1 : 0,
      })),
    );
  });

  it.each(['modern counters', 'legacy results format'])(
    'skips a backfill before dispatch with %s',
    async (format) => {
      const record = await saved(format === 'modern counters' ? [0, 3] : [undefined]);
      if (format === 'legacy results format') {
        record.oldResults = createEvaluateSummaryV2();
        await record.save();
      }
      const read = vi.spyOn(Eval.prototype, 'fetchResultsBatched');
      const reads: number[] = [];
      vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async () => {
        reads.push(read.mock.calls.length);
        return { output: 'done' };
      });
      await run({ resume: record.id });
      expect(reads).toEqual(format === 'modern counters' ? [0, 0] : [0]);
    },
  );
});

describe('preflight', () => {
  const config = {
    providers: ['A', 'B'].map((label) => ({
      id: 'openai:chat:gpt-4o-mini',
      label,
      config: { apiKeyEnvar: 'KEY_' + label },
    })),
  };

  it('reports labeled missing keys to the library and CLI with actionable remedies', async () => {
    for (const name of ['OPENAI_API_KEY', 'KEY_A', 'KEY_B']) {
      vi.stubEnv(name, undefined);
    }
    await expect(run({}, config)).rejects.toMatchObject({
      name: 'EvalRunError',
      exitCode: 1,
      message:
        'Missing required API keys: KEY_A (A (openai:chat:gpt-4o-mini)); KEY_B (B (openai:chat:gpt-4o-mini))',
    });
    expect(process.exitCode).toBeUndefined();
    const error = vi.spyOn(logger, 'error');
    const result = await run({}, config, cli);
    expect(result.persisted).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Missing KEY_B (B (openai:chat:gpt-4o-mini))'),
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--env-file'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('export KEY_B='));
  });

  it('allows Claude SDK credentials from prompt settings through preflight', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    const call = vi
      .spyOn(ClaudeCodeSDKProvider.prototype, 'callApi')
      .mockResolvedValue({ output: 'ok' });
    await run(
      {},
      {
        prompts: [{ id: 'hello', label: 'test', config: { apiKey: 'prompt-only' } }],
        providers: ['anthropic:claude-agent-sdk'],
      },
    );
    expect(call.mock.calls[0][1]?.prompt.config).toMatchObject({ apiKey: 'prompt-only' });
  });

  it.each(['', 'named'])('warns about a missing redteam target label %j', async (label) => {
    vi.stubEnv('CI', 'true');
    const warn = vi.spyOn(logger, 'warn');
    const result = await run(
      {},
      {
        providers: [
          { id: 'echo', label: 'first' },
          { id: 'echo', label },
        ],
        tests: [{ vars: { name: 'test' } }],
        redteam: { plugins: [{ id: 'harmful' }] },
      },
    );
    expect(result.getStats().successes).toBe(2);
    const warnings = warn.mock.calls.filter(([text]) =>
      String(text).includes('does not have a label'),
    );
    expect(warnings).toHaveLength(label ? 0 : 1);
  });
});

describe('exit status and provider cleanup', () => {
  // loadApiProviders also accepts instances supplied programmatically.
  function providerConfig(...providers: ApiProvider[]) {
    return { providers: providers as unknown as UnifiedConfig['providers'] };
  }

  it('accepts 29 of 50 passes at a 58 percent threshold', async () => {
    vi.stubEnv('PROMPTFOO_PASS_RATE_THRESHOLD', '58');
    const tests = Array.from({ length: 50 }, (_, i) => ({
      vars: { i },
      assert: [{ type: 'equals' as const, value: i < 29 ? 'hello' : 'wrong' }],
    }));

    const result = await run({ write: false }, { tests }, cli);

    expect(result.getStats()).toMatchObject({ successes: 29, failures: 21, errors: 0 });
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['75', 42],
    ['50', undefined],
  ] as const)(
    'uses configured failure status below a %s percent threshold',
    async (threshold, expected) => {
      vi.stubEnv('PROMPTFOO_PASS_RATE_THRESHOLD', threshold);
      vi.stubEnv('PROMPTFOO_FAILED_TEST_EXIT_CODE', '42');
      const info = vi.spyOn(logger, 'info');
      await run(
        {},
        { tests: [{ vars: {} }, { assert: [{ type: 'equals', value: 'wrong' }] }] },
        cli,
      );
      expect(process.exitCode).toBe(expected);
      if (expected !== undefined) {
        expect(info).toHaveBeenCalledWith(expect.stringContaining('Pass rate'));
      }
    },
  );

  it.each([
    ['cli', 100],
    ['library', undefined],
  ] as const)(
    'cleans up after a passing response stops a %s evaluation',
    async (source, expected) => {
      const provider = createMockProvider({
        cleanup: true,
        response: { output: 'ok', metadata: { http: { status: 403, statusText: 'Forbidden' } } },
      });
      const info = vi.spyOn(logger, 'info');
      const result = await run({ write: false }, providerConfig(provider), { eventSource: source });
      expect(result.getStats().successes).toBe(1);
      expect(process.exitCode).toBe(expected);
      expect(provider.cleanup).toHaveBeenCalledOnce();
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Pass rate'));
    },
  );

  it('counts the stopping model error in its own column alongside earlier passes', async () => {
    const provider = new OpenAiChatCompletionProvider('custom-model', {
      config: { apiKey: 'test-key', apiBaseUrl: 'https://compatible.example/v1' },
    });
    const cleanup = vi.spyOn(provider, 'cleanup');
    const questions: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== 'https://compatible.example/v1/chat/completions') {
        throw new Error(request.url);
      }
      const { messages } = await request.json();
      const question = messages[0].content;
      questions.push(question);
      if (question === 'second') {
        return Response.json(
          { error: { message: 'Model not found', code: 'model_not_found' } },
          { status: 404 },
        );
      }
      return Response.json(createChatCompletion('ok'));
    });
    vi.stubEnv('PROMPTFOO_FAILED_TEST_EXIT_CODE', '41');
    const info = vi.spyOn(logger, 'info');
    const record = await run(
      { write: true, cache: false, maxConcurrency: 1 },
      {
        ...providerConfig(new EchoProvider(), provider),
        prompts: ['{{question}}'],
        tests: ['first', 'second', 'third'].map((question) => ({ vars: { question } })),
      },
      cli,
    );
    expect(questions).toEqual(['first', 'second']);
    expect(record.prompts.map(({ metrics }) => metrics)).toMatchObject([
      { testPassCount: 2, testErrorCount: 0 },
      { testPassCount: 1, testErrorCount: 1 },
    ]);
    expect(await record.findTargetErrorStatus()).toBe(404);
    expect(process.exitCode).toBe(41);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Pass rate'));
  });

  it.each([true, false])(
    'waits for every owned provider after evaluation success=%s even if another cleanup fails',
    async (success) => {
      const cleanupError = new Error('cleanup failed');
      const failure = new Error('evaluation failed');
      const started = createDeferred<void>();
      const finish = createDeferred<void>();
      const failing = createMockProvider({
        id: 'failing',
        cleanup: () => {
          if (success) {
            throw cleanupError;
          }
          return Promise.reject(cleanupError);
        },
      });
      const slow = createMockProvider({
        id: 'slow',
        cleanup: () => {
          started.resolve();
          return finish.promise;
        },
      });
      if (!success) {
        vi.spyOn(evaluator, 'evaluate').mockRejectedValue(failure);
      }
      const output = path.join(directory, 'results.json');
      const warn = vi.spyOn(logger, 'warn');
      const settled = vi.fn();
      const task = run({ output: [output] }, providerConfig(failing, slow, slow)).finally(settled);
      try {
        await reached(started.promise, task);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        await Promise.allSettled([task]);
      }
      if (success) {
        const result = await task;
        expect(readJson(output).evalId).toBe(result.id);
      } else {
        await expect(task).rejects.toBe(failure);
        expect(existsSync(output)).toBe(false);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'), {
        error: cleanupError,
      });
      expect(failing.cleanup).toHaveBeenCalledOnce();
      expect(slow.cleanup).toHaveBeenCalledOnce();
    },
  );
});

it('saves CLI variable overrides and preserves other default values for replay', async () => {
  const config = file('config.yaml', {
    ...base,
    prompts: ['{{word}}'],
    defaultTest: { vars: { word: 'amber', style: 'plain' }, options: { prefix: 'Card ' } },
  });
  const saved = await runConfig(config, '--var', 'word=blue');
  expect(saved.config.defaultTest).toMatchObject({
    vars: { word: 'blue', style: 'plain' },
    options: { prefix: 'Card ' },
  });
  expect(await saved.getResults()).toMatchObject([{ response: { output: 'Card blue' } }]);
});

it.each([false, true])(
  'prints the signed-out summary after repeated outcomes with write=%s',
  async (write) => {
    const description = 'View results: repeated case';
    vi.spyOn(EchoProvider.prototype, 'callApi')
      .mockResolvedValueOnce({ output: 'yes' })
      .mockResolvedValue({ output: 'no' });
    const share = await import('../../src/share');
    vi.spyOn(share, 'isSharingEnabled').mockReturnValue(false);
    const upload = vi.spyOn(share, 'createShareableUrl').mockResolvedValue(null);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    await run(
      { share: true, table: false, write, repeat: 2, cache: false },
      { tests: [{ description, assert: [{ type: 'equals', value: 'yes' }] }] },
    );
    const lines = info.mock.calls.map(([message]) => String(message));
    const completion = lines.findIndex((line) => line.includes('Eval complete'));
    expect(completion).toBeGreaterThanOrEqual(0);
    expect(lines[completion + 1].includes('You need to have a cloud account')).toBe(write);
    expect(upload).not.toHaveBeenCalled();
    for (const text of [description, 'Results:', 'Duration:']) {
      expect(info).toHaveBeenCalledWith(expect.stringContaining(text));
    }
  },
);

it.each([
  { flags: [], expected: false },
  { flags: ['--pass-rate-ci'], expected: true },
  { flags: ['--pass-rate-ci', '--repeat', '2'], expected: false },
  { flags: ['--pass-rate-ci'], columns: 2, expected: false },
  { flags: ['--pass-rate-ci'], repeats: 2, expected: false },
  { flags: ['--pass-rate-ci'], cached: true, expected: false },
  { flags: ['--pass-rate-ci'], aborted: true, expected: false },
  { flags: ['--pass-rate-ci'], deadline: true, expected: false },
  { flags: ['--pass-rate-ci'], cachedGrade: true, expected: false },
  { flags: ['--pass-rate-ci'], cachedGrade: false, expected: true },
  { flags: ['--pass-rate-ci'], cachedGrade: true, persist: true, expected: false },
  { flags: ['--pass-rate-ci'], cachedGrade: false, persist: true, expected: true },
])(
  'reports an interval only for fresh single attempts with $flags',
  async ({
    flags,
    columns,
    repeats,
    cached,
    cachedGrade,
    persist,
    aborted,
    deadline,
    expected,
  }) => {
    const config = file('sample.yaml', {
      ...base,
      prompts: columns === 2 ? ['hello', 'world'] : base.prompts,
      tests: [
        {
          options: { repeat: repeats ?? 1 },
          assert:
            cachedGrade === undefined
              ? []
              : [
                  { type: 'equals', value: 'hello' },
                  {
                    type: 'javascript',
                    value: `({pass: true, score: 1, reason: 'graded', metadata: {cachedResponse: ${cachedGrade}}})`,
                  },
                ],
        },
      ],
    });
    if (deadline) {
      vi.stubEnv('PROMPTFOO_MAX_EVAL_TIME_MS', '1000');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        return { error: 'deadline reached' };
      });
    }
    if (aborted) {
      vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({
        error: 'Forbidden',
        metadata: { http: { status: 403, statusText: 'Forbidden' } },
      });
    }
    if (cached) {
      vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({
        output: 'hello',
        cached: true,
      });
    }
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    await parse('-c', config, ...(persist ? [] : ['--no-write']), '--no-cache', ...flags);
    const line = info.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('passed'));
    expect(line).toBeDefined();
    if (aborted) {
      expect(info).toHaveBeenCalledWith(expect.stringContaining('HTTP 403'));
    }
    if (deadline) {
      expect(info).toHaveBeenCalledWith(expect.stringContaining('1 error'));
    }
    expect(line?.includes('95% CI')).toBe(expected);
  },
);

it.each([false, true])(
  'reports an interval only for a completed host run (cancel=%s)',
  async (cancel) => {
    const controller = new AbortController();
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    const flags = { passRateCi: true, maxConcurrency: 1, cache: false, write: false };
    const record = await run(
      flags,
      { tests: [{ description: 'first' }, { description: 'second' }] },
      {
        abortSignal: controller.signal,
        progressCallback(completed) {
          if (cancel && completed === 1) {
            controller.abort();
          }
        },
      },
    );
    expect(await record.getResults()).toHaveLength(cancel ? 1 : 2);
    const line = info.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes('passed'));
    expect(line?.includes('95% CI')).toBe(!cancel);
  },
);

it.each(['caller', 'suite', 'restricted'] as const)(
  'preserves worker revision permissions for %s settings',
  async (source) => {
    const inspect = vi.spyOn(await import('../../src/evaluator'), 'evaluate');
    const envPath = [file('host.env', 'TICKET_FIXTURE=1')];
    const evaluateOptions = { allowedMetaTicketRevisions: ['public'], showProgressBar: false };
    await run(
      { write: false, ...(source === 'caller' && { envPath }) },
      { evaluateOptions, ...(source !== 'restricted' && { commandLineOptions: { envPath } }) },
      { allowedMetaTicketRevisions: source === 'restricted' ? [] : ['blind'] },
    );
    expect(inspect.mock.lastCall![2]?.allowedMetaTicketRevisions).toEqual(
      source === 'caller' ? ['blind'] : [],
    );
  },
);
