import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { enableCache, isCacheEnabled } from '../../../src/cache';
import { evalCommand } from '../../../src/commands/eval';
import logger from '../../../src/logger';
import { addCommonOptionsRecursively } from '../../../src/mainUtils';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import EvalResult from '../../../src/models/evalResult';
import * as evalModule from '../../../src/node/doEval';
import { doEval } from '../../../src/node/doEval';
import { getErrorResultIds, retryCommand } from '../../../src/node/retry';
import { EchoProvider } from '../../../src/providers/echo';
import * as readline from '../../../src/util/readline';
import { isSafeMode } from '../../../src/util/safeMode';
import { stripAnsi } from '../../util/utils';

import type { UnifiedConfig } from '../../../src/types/index';

vi.mock('../../../src/telemetry');
vi.mock('../../../src/util/envFile', async (importOriginal) => importOriginal());

type Flags = Parameters<typeof doEval>[0];
type Options = Parameters<typeof doEval>[3];
let dir: string;
let saved: Eval[];

beforeAll(() => runDbMigrations());
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-eval-options-'));
  saved = [];
});

afterEach(async () => {
  for (const evaluation of saved) {
    await evaluation.delete();
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  enableCache();
  rmSync(dir, { recursive: true, force: true });
});

const prompt = 'Hello {{name}}';
const base = { providers: ['echo'], prompts: [prompt] };
const tests = ['Alice', 'Bob', 'Carol'].map((name) => ({ vars: { name } }));
const providers = [
  { id: 'echo', label: 'other' },
  { id: 'echo', label: 'selected' },
];

function file(name: string, contents: string) {
  const filename = path.join(dir, name);
  writeFileSync(filename, contents);
  return filename;
}

async function run(config: Record<string, unknown> = {}, flags: Flags = {}, options: Options = {}) {
  const suite = file('config.yaml', JSON.stringify({ ...base, ...config }));
  const paths = [suite, ...(flags.config ?? [])];
  const result = await doEval({ ...flags, config: paths }, {}, undefined, options);
  if (flags.write) {
    saved.push(result);
  }
  return result;
}

function resume(id: string, flags: Flags = {}, options: Options = {}) {
  const command = { ...flags, resume: id };
  return doEval(command, {}, undefined, options);
}

async function paused(config: Partial<UnifiedConfig>) {
  const record = await Eval.create({ ...base, ...config }, [{ raw: prompt, label: prompt }]);
  saved.push(record);
  return record;
}

async function outputs(result: Eval) {
  return (await result.getResults()).map((r) => r.response?.output);
}

it('layers implicit, config and CLI environment files as their selections change', async () => {
  const implicit = file('implicit.env', 'ENV_PATH_FIRST=implicit\nENV_PATH_SECOND=implicit');
  const first = file('first.env', 'ENV_PATH_FIRST=first\nENV_PATH_SECOND=first');
  const second = file('second.env', 'ENV_PATH_SECOND=second');
  vi.stubEnv('DOTENV_PATH', implicit);
  vi.stubEnv('ENV_PATH_FIRST', undefined);
  vi.stubEnv('ENV_PATH_SECOND', undefined);
  vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'false');

  async function read(configured?: string | string[], envPath?: string | string[]) {
    const config = configured
      ? [file('options.yaml', JSON.stringify({ commandLineOptions: { envPath: configured } }))]
      : [];
    const suite = {
      evaluateOptions: null,
      prompts: ['{{env[first]}} {{env[second]}}'],
      tests: [{ vars: { first: 'ENV_PATH_FIRST', second: 'ENV_PATH_SECOND' } }],
    };
    const result = await run(suite, { config, envPath, write: false });
    const [row] = await result.getResults();
    expect(row.success).toBe(true);
    expect(process.env.ENV_PATH_FIRST).toBeUndefined();
    expect(process.env.ENV_PATH_SECOND).toBeUndefined();
    return row.response?.output;
  }

  expect(await read()).toBe('implicit implicit');
  expect(await read('second.env')).toBe('implicit second');
  expect(await read([first, 'second.env'], [])).toBe('first second');
  expect(await read('absent.env', first)).toBe('first first');
  expect(await read('absent.env', [first, second])).toBe('first second');
});

it('carries file runtime defaults into the evaluation and expands repeats', async () => {
  const evaluateOptions = {
    repeat: 3,
    cache: false,
    maxConcurrency: 4,
    showProgressBar: false,
    timeoutMs: 9999,
    maxEvalTimeMs: 99999,
  };
  const record = await run({ evaluateOptions }, {}, { showProgressBar: true });
  expect(record.runtimeOptions).toMatchObject(evaluateOptions);
  expect(await outputs(record)).toHaveLength(3);
});

it('reports instability and its interval alongside a group with a cache hit and an error', async () => {
  const info = vi.spyOn(logger, 'info');
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async (input, context) => {
    if (context?.repeatIndex === 0) {
      return input === 'flickering' ? { output: 'no' } : { error: 'Unavailable' };
    }
    return { output: 'yes', cached: input === 'steady' && context?.repeatIndex === 1 };
  });
  await run({
    prompts: ['flickering', 'steady'],
    defaultTest: { assert: [{ type: 'equals', value: 'yes' }] },
    evaluateOptions: { repeat: 3 },
  });
  const output = stripAnsi(info.mock.calls.join('\n'));
  expect(output).toContain('Repeat stability:');
  expect(output).toContain('2 repeated groups; 1 unstable');
  expect(output).toContain('flickering: 2/3 passed across 3 runs; 95% CI 20.8%–93.9%');
  expect(output).not.toContain('steady: 2/2');
  expect(output).toContain('1 repeated group contained errors');
  expect(output).toContain('1 cached result detected');
});

function chat(reply: (index: number) => string) {
  const calls: Array<Array<{ role: string; content: string }>> = [];
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  vi.stubEnv('OPENAI_API_BASE_URL', 'https://target.example');
  vi.stubEnv('PROMPTFOO_DISABLE_TELEMETRY', 'true');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = new Request(url, init);
    if (request.url !== 'https://target.example/chat/completions') {
      throw new Error('Unexpected request');
    }
    const { messages } = await request.json();
    calls.push(messages);
    const message = { role: 'assistant', content: reply(calls.length) };
    return Response.json({ choices: [{ message }], usage: { total_tokens: 1 } });
  });
  return calls;
}

it('reports cached rubric grades once per stored repeat and keeps fresh groups independent', async () => {
  const calls = chat((i) =>
    JSON.stringify({ pass: i !== 1, score: i === 1 ? 0 : 1, reason: 'local' }),
  );
  function judge(...rules: string[]) {
    return {
      assert: rules.map((value) => ({
        type: 'llm-rubric',
        value,
        provider: 'openai:gpt-4.1-mini',
      })),
    };
  }
  const prompts = ['Rate ' + path.basename(dir)];
  await run({ prompts, tests: [judge('Tone', 'Accuracy')] }, { repeat: 2 });
  expect(calls).toHaveLength(4);

  const output = path.join(dir, 'repeats.json');
  const result = await run(
    { prompts, tests: [judge('Tone', 'Accuracy', 'Clarity'), judge('Style')] },
    { repeat: 3, write: true, output: [output] },
  );
  expect(calls).toHaveLength(12);
  const savedEval = (await Eval.findById(result.id))!;
  const stability = await savedEval.getRepeatStability();
  expect(JSON.parse(readFileSync(output, 'utf8')).results.repeatStability).toEqual(stability);
  expect(stability).toMatchObject({
    cachedResults: 2,
    groups: [
      { cached: 2, passed: 2, failed: 1, passRate: 2 / 3, unstable: true },
      { cached: 0, passed: 3, passRateConfidenceInterval: { confidenceLevel: 0.95 } },
    ],
  });
  expect(stability?.groups[0].passRateConfidenceInterval).toBeUndefined();
});

it('caches separate repeats with command defaults and gives explicit CLI options priority', async () => {
  chat(String);
  const command = { maxConcurrency: 9, repeat: 2, cache: true, delay: 0 };
  const suite = {
    prompts: ['Probe ' + path.basename(dir)],
    providers: [
      {
        id: 'openai:gpt-4.1-mini',
        config: { apiKey: 'fixture', apiBaseUrl: 'https://target.example' },
      },
    ],
    evaluateOptions: {
      maxConcurrency: 7,
      repeat: 3,
      cache: false,
      delay: 5,
      showProgressBar: false,
    },
    commandLineOptions: command,
  };
  const first = await run(suite);
  expect(first.runtimeOptions).toMatchObject({ ...command, delay: undefined });
  expect((await outputs(first)).sort()).toEqual(['1', '2']);
  const cached = await run(
    {
      ...suite,
      commandLineOptions: { cache: false },
      evaluateOptions: { maxConcurrency: 9, repeat: 3, delay: 5 },
    },
    { repeat: 2, delay: 0, cache: true },
  );
  expect(cached.runtimeOptions).toMatchObject({ ...command, delay: undefined });
  expect((await outputs(cached)).sort()).toEqual(['1', '2']);
  expect(cached.getStats().cacheHits).toBe(2);

  const flags = { maxConcurrency: 6, repeat: 1, cache: false, delay: 0, progressBar: true };
  const result = await run({ ...suite, commandLineOptions: { ...command, delay: 5 } }, flags);
  expect(result.runtimeOptions).toMatchObject({
    maxConcurrency: 6,
    repeat: 1,
    cache: false,
    delay: undefined,
    showProgressBar: true,
  });
  expect(await outputs(result)).toEqual(['3']);
});

function observeTargets() {
  let active = 0;
  const state = { peak: 0, cacheEnabled: false };
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async () => {
    active++;
    state.peak = Math.max(active, state.peak);
    state.cacheEnabled ||= isCacheEnabled();
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return { output: 'recovered' };
  });
  return state;
}

it.each([
  [{ evaluateOptions: { repeat: 2 } }, {}, 4, undefined],
  [{ evaluateOptions: { delay: 3 } }, { maxConcurrency: 8 }, 1, 3],
  [
    { evaluateOptions: { delay: 3 }, commandLineOptions: { delay: 4 } },
    { maxConcurrency: 8 },
    1,
    4,
  ],
  [{ commandLineOptions: { delay: 4 } }, { maxConcurrency: 8, delay: 1 }, 1, 1],
] as const)(
  'limits simultaneous target calls for %j %j',
  async (config, flags, maxConcurrency, delay) => {
    const state = observeTargets();
    const result = await run({ ...config, tests }, flags);
    expect(result.runtimeOptions).toMatchObject({ maxConcurrency, delay });
    expect(state.peak).toBe(maxConcurrency);
  },
);

it('only persists results and renders a table when requested', async () => {
  const info = vi.spyOn(logger, 'info');
  const table = vi.spyOn(Eval.prototype, 'getTable');
  const stored = await run({ tests }, { write: true, table: false });
  expect(await outputs((await Eval.findById(stored.id))!)).toContain('Hello Bob');
  expect(table).not.toHaveBeenCalled();
  const ephemeral = await run({ tests }, { write: false, table: true });
  expect(await Eval.findById(ephemeral.id)).toBeFalsy();
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/Alice[\s\S]*Hello Bob/));
});

it.each([
  { flags: [], expected: 41 },
  { flags: ['--env-file'], expected: undefined },
  { flags: ['--env-file='], expected: 41 },
  { flags: ['--delay', '0'], configured: 23, expected: undefined },
  { flags: ['--delay', '17'], configured: 23, expected: 17 },
  { flags: [], configured: 23, expected: 23 },
  { flags: [], configured: 0, expected: undefined },
  { flags: [], configured: 23, command: 13, expected: 13 },
  { flags: [], configured: 23, nested: true, expected: undefined },
])('resolves the delay from the selected eval inputs (%j)', async (scenario) => {
  const { configured, command, expected, nested } = scenario;
  vi.stubEnv('PROMPTFOO_DELAY_MS', undefined);
  const envPath = file('configured.env', 'PROMPTFOO_DELAY_MS=41\n');
  const config = file(
    'selected-delay.yaml',
    JSON.stringify({
      ...base,
      tests: [tests[0]],
      commandLineOptions: { envPath, delay: command },
      evaluateOptions: { delay: configured, maxConcurrency: 4 },
    }),
  );
  const evaluate = vi.spyOn(evalModule, 'doEval');
  const program = new Command();
  evalCommand(nested ? program.command('group') : program, {}, undefined);
  addCommonOptionsRecursively(program);
  const flags = [...scenario.flags];
  if (flags.includes('--env-file')) {
    flags.push(file('selected.env', 'PROMPTFOO_DELAY_MS=0\n'));
  }
  const action = nested ? ['group', 'eval'] : ['eval'];
  await program.parseAsync(
    [...action, '-c', config, '--no-table', '--no-write', '--no-cache', ...flags],
    {
      from: 'user',
    },
  );
  expect(evaluate).toHaveBeenCalledOnce();
  const result = await evaluate.mock.results[0].value;
  expect(result.runtimeOptions).toMatchObject({
    delay: expected,
    maxConcurrency: expected ? 1 : 4,
  });
  expect(await outputs(result)).toEqual(['Hello Alice']);
});

it.each([
  { configuredWrite: false, args: [], expectedWrite: false },
  { configuredWrite: true, args: ['--no-write'], expectedWrite: false },
  { configuredWrite: undefined, args: [], expectedWrite: true },
  { startupWrite: false, configuredWrite: undefined, args: [], expectedWrite: true },
])('honors write settings from the selected eval config (%j)', async (scenario) => {
  const { startupWrite, configuredWrite, args, expectedWrite } = scenario;
  const config = file(
    'selected-write.yaml',
    JSON.stringify({ ...base, tests, commandLineOptions: { write: configuredWrite } }),
  );
  const evaluate = vi.spyOn(evalModule, 'doEval');
  const program = new Command();
  evalCommand(program, { commandLineOptions: { write: startupWrite } }, undefined);
  await program.parseAsync(['eval', '-c', config, '--no-table', ...args], { from: 'user' });

  expect(evaluate).toHaveBeenCalledOnce();
  const result = await evaluate.mock.results[0].value;
  const persisted = await Eval.findById(result.id);
  if (persisted) {
    saved.push(persisted);
  }
  expect(Boolean(persisted)).toBe(expectedWrite);
});

it('retries the failed repeat group with saved options despite conflicting flags', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ error: 'offline' });
  const result = await run(
    { tests: [tests[0]] },
    { write: true, repeat: 3, cache: false, maxConcurrency: 2 },
  );
  expect(await result.getResults()).toMatchObject([
    { success: false },
    { success: false },
    { success: false },
  ]);
  enableCache();
  const state = observeTargets();
  const retry = await doEval(
    { retryErrors: true, repeat: 1, maxConcurrency: 8, delay: 2, cache: true },
    {},
    undefined,
    {},
  );
  expect(state).toEqual({ peak: 2, cacheEnabled: false });
  expect(retry.id).toBe(result.id);
  expect(await outputs(retry)).toEqual(['recovered', 'recovered', 'recovered']);
});

const js = { type: 'javascript', value: 'output.includes("Alice")' };
it.each(['config', 'caller'])(
  'enforces %s safe mode on inline assertions only within that evaluation',
  async (source) => {
    const config = { tests: [{ ...tests[0], assert: [js] }] };
    const safe = { safeMode: true };
    const result =
      source === 'config'
        ? await run({ ...config, commandLineOptions: safe })
        : await run(config, safe);
    expect(await result.getResults()).toMatchObject([
      { success: false, error: expect.stringContaining('safe mode') },
    ]);
    expect(isSafeMode()).toBe(false);
    expect(await (await run(config)).getResults()).toMatchObject([{ success: true }]);
  },
);

it('charges only current generation and retains those charges on replay', async () => {
  const metadata = {
    book: 'kept',
    generationAccounting: { id: 'copied', tokenUsage: { total: 40, numRequests: 4 } },
  };
  const config = {
    metadata,
    evaluateOptions: { generationEventId: 'forged', generationTokenUsage: { total: 60 } },
  };
  const fresh = await run(config);
  expect(fresh.config.metadata).toEqual({ book: 'kept' });
  expect(fresh.getStats().tokenUsage.generation).toBeUndefined();
  const usage = { total: 12, prompt: 8, completion: 4, numRequests: 1 };
  const current = await run(
    config,
    { write: true },
    { generationEventId: 'current', generationTokenUsage: usage },
  );
  const resumed = await resume(current.id);
  for (const record of [current, resumed]) {
    expect(record.config.metadata?.generationAccounting).toEqual({
      id: 'current',
      tokenUsage: usage,
    });
    expect(record.getStats().tokenUsage.generation).toMatchObject(usage);
  }
});

it.each(['filterProviders', 'filterTargets'])(
  'replays the %s and range against exactly the selected target and row',
  async (key) => {
    const runTarget = vi.spyOn(EchoProvider.prototype, 'callApi');
    const selected = await run(
      { providers, tests },
      { write: true, [key]: 'selected', filterRange: '1:2' },
    );
    expect(selected.runtimeOptions).toMatchObject({
      filterRange: '1:2',
      providerFilter: 'selected',
    });
    expect(await selected.getResults()).toMatchObject([
      { provider: { label: 'selected' }, response: { output: 'Hello Bob' } },
    ]);
    // Save the initial config and runtime options with no results to simulate an interrupted run.
    const empty = await Eval.create(selected.config, [{ raw: prompt, label: prompt }], {
      runtimeOptions: selected.runtimeOptions,
    });
    saved.push(empty);
    runTarget.mockClear();
    const warn = vi.spyOn(logger, 'warn');
    const replay = await resume(empty.id, { filterProviders: 'other', filterRange: '0:1' });
    expect(await replay.getResults()).toMatchObject([
      { provider: { label: 'selected' }, response: { output: 'Hello Bob' } },
    ]);
    expect(runTarget).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring --filter-range 0:1'));
  },
);

it('ignores a provider filter forged in evaluateOptions while honoring its range once', async () => {
  const result = await run({
    providers,
    tests,
    evaluateOptions: { providerFilter: 'selected', filterRange: '1:2' },
  });
  expect(await outputs(result)).toEqual(['Hello Bob', 'Hello Bob']);
  expect(result.runtimeOptions).toMatchObject({ filterRange: '1:2' });
  expect(result.runtimeOptions?.providerFilter).toBeUndefined();
});

it.each(['evaluateOptions', 'commandLineOptions'])(
  'restores legacy %s ranges when runtime options are absent',
  async (key) => {
    const record = await paused({ [key]: { filterRange: '1:2' }, tests });
    const result = await resume(record.id, {}, { filterRange: '0:1' });
    expect(await outputs(result)).toEqual(['Hello Bob']);
  },
);

it('restores the stored range after expanding scenarios on resume', async () => {
  const record = await Eval.create(
    { ...base, scenarios: [{ config: [{}], tests }] },
    [{ raw: prompt, label: prompt }],
    { runtimeOptions: { filterRange: '1:2' } },
  );
  saved.push(record);
  expect(await outputs(await resume(record.id))).toEqual(['Hello Bob']);
});

it('renders direct and nested credentials for the resumed Tempo request without persisting secrets', async () => {
  const direct = '{{ env.PROMPTFOO_TEST_TOKEN }}';
  const nested = '{{ env.PROMPTFOO_TEST_READER }}';
  const record = await paused({
    env: { PROMPTFOO_TEST_READER: '{{ env.PROMPTFOO_TEST_SOURCE }}' },
    tracing: {
      enabled: true,
      queryDelay: 0,
      provider: {
        id: 'tempo',
        endpoint: 'https://tempo.example.com',
        auth: { token: nested },
        headers: { 'X-Reader': nested, 'X-Direct': direct },
      },
    },
  });
  vi.stubEnv('PROMPTFOO_TEST_TOKEN', 'rotated-token');
  vi.stubEnv('PROMPTFOO_TEST_SOURCE', 'rotated-source');
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ batches: [] }));
  vi.stubGlobal('fetch', fetch);
  await resume(record.id);
  const req = fetch.mock.calls.find(([url]) =>
    String(url).startsWith('https://tempo.example.com/api/traces/'),
  );
  const headers = new Headers(req?.[1]?.headers);
  expect(headers.get('Authorization')).toBe('Bearer rotated-source');
  expect(headers.get('X-Reader')).toBe('rotated-source');
  expect(headers.get('X-Direct')).toBe('rotated-token');
  const saved = await Eval.findById(record.id);
  expect(saved?.config.tracing?.provider?.auth?.token).toBe(nested);
  expect(JSON.stringify(saved?.config)).not.toContain('rotated-');
});

it.each([
  { flags: {}, expected: ['Hello Alice'] },
  { flags: { filterFirstN: 2 }, expected: ['Hello Alice', 'Hello Bob'] },
  { flags: { filterRange: '1:' }, expected: ['Hello Bob'] },
  { flags: { filterPattern: 'Bob|Carol', filterRange: '1:' }, expected: ['Hello Carol'] },
])('keeps the configured first tests on resume with $flags', async ({ flags, expected }) => {
  const config = {
    tests: tests.map((test) => ({ ...test, description: test.vars.name })),
    commandLineOptions: { filterFirstN: 1 },
  };
  const result = await run(config, flags);
  expect((await outputs(result)).sort()).toEqual(expected);
  const empty = await Eval.create(result.config, [{ raw: prompt, label: prompt }], {
    runtimeOptions: result.runtimeOptions,
  });
  saved.push(empty);
  const replay = await resume(empty.id, { filterFirstN: 3, filterPattern: 'Alice' });
  expect((await outputs(replay)).sort()).toEqual(expected);
});

it('retries the original matching test despite a different --filter-pattern', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const config = { tests: [tests[0], { ...tests[1], description: 'selected' }] };
  const result = await run(config, { filterPattern: '^selected$', write: true });
  const replay = await doEval({ retryErrors: true, filterPattern: 'other' }, {}, undefined, {});
  expect(replay.id).toBe(result.id);
  expect(await outputs(replay)).toEqual(['Hello Bob']);
});

const sampledTests = ['drop', 'keep1', 'keep2', 'keep3'].map((name) => ({
  description: name,
  vars: { name },
}));
const sample = { filterPattern: 'keep', filterSample: 2, filterSampleSeed: 1, maxConcurrency: 1 };

it.each(['retry', 'retry -c', 'retry-errors'])(
  'retries the same sampled case with %s',
  async (command) => {
    const provider = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (input) =>
        input === 'Hello keep1' ? { error: 'offline' } : { output: input },
      );
    const result = await run({ tests: sampledTests }, { ...sample, write: true });
    expect(provider.mock.calls.map(([input]) => input)).toEqual(['Hello keep2', 'Hello keep1']);

    provider.mockClear();
    if (command === 'retry-errors') {
      await doEval({ retryErrors: true }, {}, undefined, {});
    } else {
      const config = command === 'retry -c' ? path.join(dir, 'config.yaml') : undefined;
      await retryCommand(result.id, { config, share: false });
    }
    expect(provider.mock.calls.map(([input]) => input)).toEqual(['Hello keep1']);
    expect(await getErrorResultIds(result.id)).toHaveLength(1);

    provider.mockRestore();
    const recovered = await retryCommand(result.id, { share: false });
    expect(await outputs(recovered)).toEqual(['Hello keep2', 'Hello keep1']);
    expect(await getErrorResultIds(result.id)).toHaveLength(0);
  },
);

it.each(['plain', 'scenario', 'CLI override'])(
  'preserves the original sampled error if -c changes effective defaults (%s)',
  async (kind) => {
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (input) =>
        input === 'Hello B' ? { error: 'offline' } : { output: input },
      );
    const tests = [{ description: 'keep' }];
    const suite = (name: string[]) => ({
      ...base,
      defaultTest: { vars: { name } },
      ...(kind === 'scenario' ? { scenarios: [{ config: [{}], tests }] } : { tests }),
    });
    const result = await run(suite(['A', 'B']), {
      ...sample,
      filterSample: 1,
      write: true,
      ...(kind === 'CLI override' && { var: { name: 'B' } }),
    });
    const ids = await getErrorResultIds(result.id);
    expect(ids).toHaveLength(1);
    if (kind === 'CLI override') {
      expect(target.mock.calls.map(([input]) => input)).toEqual(['Hello B']);
    }
    const config =
      kind === 'CLI override'
        ? path.join(dir, 'config.yaml')
        : file('changed.json', JSON.stringify(suite(['B', 'A'])));
    target.mockClear();
    await expect(retryCommand(result.id, { config, share: false })).rejects.toThrow(
      /sampled|ERROR input/,
    );
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(result.id)).toEqual(ids);
    await retryCommand(result.id, { share: false });
    expect(target.mock.calls.map(([input]) => input)).toEqual(['Hello B']);
  },
);

it('compares the expanded inputs when changing the order of Cartesian variable keys', async () => {
  const target = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockImplementation(async (input) =>
      input === 'B1' ? { error: 'offline' } : { output: input },
    );
  const name = ['A', 'B'];
  const n = ['1', '2'];
  const suite = (vars: Record<string, string[]>) => ({
    ...base,
    prompts: ['{{name}}{{n}}'],
    tests: [{ description: 'keep', vars }],
  });
  const result = await run(suite({ name, n }), { ...sample, filterSample: 1, write: true });
  const ids = await getErrorResultIds(result.id);
  expect(ids).toHaveLength(1);
  expect(target.mock.calls.map(([input]) => input)).toEqual(['A1', 'A2', 'B1', 'B2']);
  target.mockClear();
  const config = file('changed.json', JSON.stringify(suite({ n, name })));
  await expect(retryCommand(result.id, { config, share: false })).rejects.toThrow(/ERROR input/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(result.id)).toEqual(ids);
});

it.each(['retry', 'retry-errors'])(
  'refuses to guess an older sample without saved indices in %s',
  async (mode) => {
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementation(async (input) =>
        input === 'Hello keep1' ? { error: 'offline' } : { output: input },
      );
    const result = await run({ tests: sampledTests }, { ...sample, write: true });
    const ids = await getErrorResultIds(result.id);
    expect(ids).toHaveLength(1);
    delete result.runtimeOptions!.sampledTestIndices;
    await result.save();
    target.mockClear();
    const retry =
      mode === 'retry'
        ? retryCommand(result.id, { share: false })
        : doEval({ retryErrors: true }, {}, undefined, {});
    await expect(retry).rejects.toThrow(/ERROR input/);
    expect(target).not.toHaveBeenCalled();
    expect(await getErrorResultIds(result.id)).toEqual(ids);
  },
);

it.each([
  { mismatch: 'provider output', alternate: { providerOutput: 'synthetic success' } },
  { mismatch: 'test options', alternate: { options: { temperature: 0.5 } } },
  { mismatch: 'assertions', alternate: { assert: [{ type: 'contains', value: 'pass' }] } },
])('refuses a legacy sample with identical vars but different $mismatch', async ({ alternate }) => {
  const target = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValueOnce({ error: 'offline' });
  const result = await run(
    { prompts: ['hello'], tests: [{ vars: {}, ...alternate }, { vars: {} }] },
    { filterSample: 1, filterSampleSeed: 4, write: true },
  );
  const ids = await getErrorResultIds(result.id);
  expect(ids).toHaveLength(1);
  expect(result.runtimeOptions?.sampledTestIndices).toEqual([1]);
  delete result.runtimeOptions!.sampledTestIndices;
  await result.save();
  target.mockClear();
  await expect(retryCommand(result.id, { share: false })).rejects.toThrow(/ERROR input/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(result.id)).toEqual(ids);
});

it('retries using the authored assertion when its value and metric are rendered', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const result = await run(
    {
      tests: [
        {
          vars: { name: 'Alice' },
          assert: [{ type: 'equals', value: 'Hello {{name}}', metric: '{{name}}' }],
        },
      ],
    },
    { write: true },
  );
  const replay = await retryCommand(result.id, { share: false });
  expect(await replay.getResults()).toMatchObject([{ success: true, namedScores: { Alice: 1 } }]);
  expect(await getErrorResultIds(result.id)).toEqual([]);
});

it.each(['retry', 'retry -c', 'retry-errors'])(
  'matches the sampled input before a session hook runs in %s',
  async (mode) => {
    const extension = file(
      'hook.cjs',
      `
    const { randomUUID } = require('node:crypto');
    module.exports.beforeEach = ({ test }) => ({
      test: { ...test, vars: { ...test.vars, sessionId: randomUUID() } }
    });
  `,
    );
    const target = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockResolvedValueOnce({ error: 'offline' });
    const result = await run(
      {
        prompts: ['{{name}}-{{sessionId}}'],
        tests: [{ vars: { name: 'first' } }, { vars: { name: 'second' } }],
        extensions: ['file://' + extension + ':beforeEach'],
      },
      { filterSample: 1, filterSampleSeed: 4, write: true },
    );
    const original = (await EvalResult.findById((await getErrorResultIds(result.id))[0]))!;
    expect(original.testCase.vars?.sessionId).toBe('[REDACTED]');
    expect(original.metadata?.__promptfoo?.preHookInput).toBeUndefined();
    await original.save();
    const [stored] = await EvalResult.getRetryRows(result.id);
    expect(stored.preHookInput).toMatch(/^[a-f0-9]{64}$/);
    if (mode === 'retry-errors') {
      await doEval({ retryErrors: true }, {}, undefined, {});
    } else {
      const config = mode === 'retry -c' ? path.join(dir, 'config.yaml') : undefined;
      await retryCommand(result.id, { share: false, config });
    }
    const calls = target.mock.calls.map(([input]) => input);
    expect(calls).toEqual([expect.stringMatching(/^second-/), expect.stringMatching(/^second-/)]);
    expect(calls[0]).not.toBe(calls[1]);
    expect(await getErrorResultIds(result.id)).toEqual([]);
    expect(await result.getResults()).toHaveLength(1);
  },
);

it('refuses an interrupted retry when a hook masked the difference between two inputs', async () => {
  const extension = file(
    'mask.cjs',
    `
    module.exports.beforeEach = ({ test }) => ({
      test: { ...test, vars: { sessionId: 'generated' } }
    });
  `,
  );
  const target = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValueOnce({ error: 'offline' });
  const result = await run(
    {
      prompts: ['hello'],
      tests: [{ vars: { name: 'first' } }, { vars: { name: 'second' } }],
      extensions: ['file://' + extension + ':beforeEach'],
    },
    { filterSample: 2, filterSampleSeed: 4, maxConcurrency: 1, write: true },
  );
  const ids = await getErrorResultIds(result.id);
  const [other] = await result.fetchResultsByTestIdx(1);
  other.testIdx = 0;
  await other.save();
  target.mockClear();
  await expect(retryCommand(result.id, { share: false })).rejects.toThrow(/ERROR input/);
  expect(target).not.toHaveBeenCalled();
  expect(await getErrorResultIds(result.id)).toEqual(ids);
});

it('preserves ordinary metadata and rejects provider-supplied hook fingerprints', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({
    error: 'offline',
    metadata: { origin: 'target', __promptfoo: { preHookInput: 'untrusted' } },
  });
  const result = await run({ tests: [tests[0]] }, { write: true });
  const [stored] = await EvalResult.getRetryRows(result.id);
  expect(stored.preHookInput).toBeNull();
  expect((await EvalResult.findById(stored.id))?.metadata).toMatchObject({ origin: 'target' });
});

it('resumes an unseeded sample without repeating the range or drawing again', async () => {
  const selected = await run(
    { tests: sampledTests, commandLineOptions: { filterSample: 2 } },
    { filterRange: '1:4', filterFirstN: 3, maxConcurrency: 1 },
  );
  const expected = await outputs(selected);
  expect(expected).toHaveLength(2);
  expect(expected).not.toContain('Hello drop');
  const empty = await Eval.create(selected.config, [{ raw: prompt, label: prompt }], {
    runtimeOptions: selected.runtimeOptions,
  });
  saved.push(empty);
  expect(await outputs(await resume(empty.id))).toEqual(expected);
});

it('applies the saved range after combining a plain sample and sampled scenarios', async () => {
  const original = await run(
    { tests: sampledTests, scenarios: [{ config: [{}], tests: sampledTests }] },
    { ...sample, filterRange: '1:3' },
  );
  const expected = await outputs(original);
  expect(expected).toHaveLength(2);
  const empty = await Eval.create(original.config, [{ raw: prompt, label: prompt }], {
    runtimeOptions: original.runtimeOptions,
  });
  saved.push(empty);
  expect(await outputs(await resume(empty.id))).toEqual(expected);
});

it('accepts an unchanged retry config when a sampled test omits vars', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const result = await run(
    { tests: [{ description: 'keep' }], defaultTest: { vars: { name: 'Alice' } } },
    { ...sample, write: true },
  );
  expect(await getErrorResultIds(result.id)).toHaveLength(1);
  const replay = await retryCommand(result.id, {
    config: path.join(dir, 'config.yaml'),
    share: false,
  });
  expect(await outputs(replay)).toEqual(['Hello Alice']);
});

it('restores an unseeded scenario sample when retrying with -c', async () => {
  const provider = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValue({ error: 'offline' });
  const result = await run(
    { scenarios: [{ config: [{}], tests: sampledTests }], commandLineOptions: { filterSample: 2 } },
    { filterPattern: 'keep', write: true, maxConcurrency: 1 },
  );
  const selected = provider.mock.calls.map(([input]) => input);
  expect(selected).toHaveLength(2);
  provider.mockRestore();
  const flags = { share: false, maxConcurrency: 1 };
  const missing = file(
    'missing.json',
    JSON.stringify({ ...base, scenarios: [{ config: [{}], tests }] }),
  );
  await expect(retryCommand(result.id, { ...flags, config: missing })).rejects.toThrow(
    /sampled scenario/,
  );
  expect(await getErrorResultIds(result.id)).toHaveLength(2);
  const replay = await retryCommand(result.id, { ...flags, config: path.join(dir, 'config.yaml') });
  expect(await outputs(replay)).toEqual(selected);
});

it('preserves sampled errors when a replacement config reorders the tests', async () => {
  const provider = vi
    .spyOn(EchoProvider.prototype, 'callApi')
    .mockResolvedValue({ error: 'offline' });
  const result = await run({ tests: sampledTests }, { ...sample, write: true });
  const ids = await getErrorResultIds(result.id);
  const config = file(
    'changed.json',
    JSON.stringify({ ...base, tests: [...sampledTests].reverse() }),
  );
  provider.mockClear();
  await expect(retryCommand(result.id, { config, share: false })).rejects.toThrow(/sample/i);
  expect(provider).not.toHaveBeenCalled();
  expect(await getErrorResultIds(result.id)).toEqual(ids);
});

it('applies the configured first tests per scenario and honors a CLI override', async () => {
  const scenarios = ['A', 'B'].map((description) => ({ description, config: [{}], tests }));
  const config = { scenarios, commandLineOptions: { filterFirstN: 1 } };
  expect(await outputs(await run(config))).toEqual(['Hello Alice', 'Hello Alice']);
  expect(await outputs(await run(config, { filterFirstN: 2 }))).toHaveLength(4);
});

it('uses the configured sample seed to select two known inputs', async () => {
  const config = { tests, commandLineOptions: { filterSample: 2, filterSampleSeed: '42' } };
  expect(await outputs(await run(config))).toEqual(['Hello Bob', 'Hello Carol']);
});

const defaultTest = { metadata: { category: 'keep' }, vars: { name: 'implicit' } };
it.each([
  {
    config: {},
    flags: { filterMetadata: 'category=keep', filterRange: '0:1' },
    expected: ['Hello implicit'],
  },
  { config: { commandLineOptions: { filterFirstN: 1 } }, flags: {}, expected: ['Hello implicit'] },
  { config: {}, flags: { filterMetadata: 'category=drop' }, expected: [] },
  { config: {}, flags: { filterPattern: 'no match' }, expected: [] },
  { config: {}, flags: { filterRange: '1:2' }, expected: [] },
  { config: { scenarios: [] }, flags: { filterRange: '0:1' }, expected: [] },
  { config: { tests }, flags: { filterPattern: 'no match' }, expected: [] },
])('applies $flags to implicit tests under $config', async ({ config, flags, expected }) => {
  expect(await outputs(await run({ defaultTest, ...config }, flags))).toEqual(expected);
});

const generate = { generateSuggestions: true, suggestionsCount: 3 };
const disable = { generateSuggestions: false };
it.each([
  { evaluation: { generateSuggestions: true }, command: {}, flags: {}, count: 1 },
  { evaluation: generate, command: { suggestionsCount: '4' }, flags: {}, count: 4 },
  { evaluation: disable, command: generate, flags: { suggestionsCount: 7 }, count: 7 },
  { evaluation: generate, command: disable, flags: {}, count: 0 },
  { evaluation: generate, command: generate, flags: disable, count: 0 },
  { evaluation: generate, command: generate, flags: { ...disable, suggestPrompts: 5 }, count: 5 },
])(
  'generates and evaluates $count variants with $evaluation, $command and $flags',
  async ({ evaluation, command, flags, count }) => {
    const calls = chat((i) => `variant ${i} {{name}}`);
    vi.spyOn(readline, 'promptYesNo').mockResolvedValue(true);
    const result = await run(
      { evaluateOptions: evaluation, commandLineOptions: command, tests: [tests[0]] },
      { ...flags, cache: false },
    );
    const expected = Array.from({ length: count }, (_, i) => `variant ${i + 1} Alice`);
    expect(calls).toHaveLength(count);
    expect((await outputs(result)).sort()).toEqual(['Hello Alice', ...expected]);
  },
);

it('offers successful variants of the first prompt and evaluates only the accepted addition', async () => {
  const priorExitCode = process.exitCode;
  onTestFinished(() => {
    process.exitCode = priorExitCode;
  });
  process.exitCode = 7;
  const replies = ['declined {{name}}', '', 'selected {{name}}'];
  const sent = chat((i) => replies[i - 1]);
  const ask = vi
    .spyOn(readline, 'promptYesNo')
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const log = vi.spyOn(logger, 'warn');
  const result = await run(
    {
      prompts: [{ raw: prompt, label: 'original' }, 'other'],
      tests: [tests[0]],
      evaluateOptions: generate,
    },
    { cache: false },
    { eventSource: 'library' },
  );
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('Only 2 of 3 requested prompt variants'),
  );
  expect(sent).toHaveLength(3);
  for (const messages of sent) {
    expect(messages[0]).toMatchObject({
      role: 'system',
      content: expect.stringMatching(/variation/i),
    });
    expect(messages.at(-1)).toEqual({ role: 'user', content: prompt });
  }
  expect(ask).toHaveBeenCalledTimes(2);
  expect(result.prompts.map((p) => p.label)).toEqual(['original', 'other', 'selected {{name}}']);
  expect(await outputs(result)).toEqual(['Hello Alice', 'other', 'selected Alice']);
  expect(process.exitCode).toBe(7);
});
