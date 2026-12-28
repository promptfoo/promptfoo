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
import * as evalModule from '../../../src/node/doEval';
import { doEval } from '../../../src/node/doEval';
import { retryCommand } from '../../../src/node/retry';
import { EchoProvider } from '../../../src/providers/echo';
import { ResultFailureReason } from '../../../src/types/index';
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

it('matches legacy literal inputs before running unrelated scenario transforms', async () => {
  const broken = {
    vars: { name: 'Ada' },
    options: { transformVars: '({ name: vars.missing.toUpperCase() })' },
  };
  const literal = { vars: { name: 'Ada' } };
  const filterFailing = file(
    'legacy.json',
    JSON.stringify({ results: { results: [{ success: false, vars: { name: 'Ada' } }] } }),
  );
  const scenarios = [{ config: [{}], tests: [broken, literal] }];
  expect(await outputs(await run({ scenarios }, { filterFailing }))).toEqual(['Hello Ada']);
  scenarios[0].tests = [broken];
  await expect(run({ scenarios }, { filterFailing })).rejects.toThrow(/toUpperCase/);
});

it('uses the selected config and CLI variables when matching transformed scenarios', async () => {
  const test = {
    description: 'keep',
    options: { transformVars: '({ name: vars.name.toUpperCase() })' },
  };
  const excluded = {
    description: 'skip',
    options: { transformVars: '({ name: vars.missing.toUpperCase() })' },
  };
  const excludedLiteral = { description: 'skip', vars: { name: 'ADA' } };
  const scenarios = [{ config: [{}], tests: [excluded, excludedLiteral, test] }];
  const flags = {
    var: { name: 'Ada' },
    filterPattern: 'keep',
    filterFailing: file(
      'failed.json',
      JSON.stringify({ results: { results: [{ success: false, vars: { name: 'ADA' } }] } }),
    ),
  };
  await expect(run({ scenarios, commandLineOptions: { safeMode: true } }, flags)).rejects.toThrow(
    /safe mode/,
  );
  expect(await outputs(await run({ scenarios }, flags))).toEqual(['Hello ADA']);
});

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

it('matches a transformed plain input once, using the current assertion', async () => {
  const test = { vars: { name: 'Ada' }, options: { transformVars: '({name: "X-" + vars.name})' } };
  const failing = { ...test, assert: [{ type: 'equals', value: 'wrong' }] };
  const prior = await run({ tests: [failing] }, { write: true });
  const result = await run({ tests: [test] }, { filterFailing: prior.id });
  expect(await outputs(result)).toEqual(['Hello X-Ada']);
  expect((await result.getResults())[0].success).toBe(true);
});

it('applies metadata filters to scenario tests without a report', async () => {
  const scenarios = [
    {
      config: [{}],
      tests: tests.map((test) => ({ ...test, metadata: { person: test.vars.name } })),
    },
  ];
  expect(await outputs(await run({ scenarios }, { filterMetadata: 'person=Bob' }))).toEqual([
    'Hello Bob',
  ]);
});

it.each([
  { filterPattern: '^selected$' },
  { filterMetadata: 'tier=selected' },
  { filterSample: 1, filterSampleSeed: 5 },
  { filterSample: 1, filterRange: '1:2' },
  { filterErrorsOnly: 'report' },
])('retries the selected row without reapplying %j', async (flags) => {
  const selected = { ...tests[1], description: 'selected', metadata: { tier: 'selected' } };
  const config = { tests: [tests[0], selected] };
  if (flags.filterErrorsOnly) {
    flags.filterErrorsOnly = file(
      'errors.json',
      JSON.stringify({
        results: {
          results: [{ success: false, failureReason: ResultFailureReason.ERROR, ...tests[1] }],
        },
      }),
    );
  }
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const result = await run(config, { ...flags, write: true });
  expect(await result.getResults()).toMatchObject([
    { success: false, testCase: { vars: selected.vars } },
  ]);
  if (flags.filterErrorsOnly) {
    rmSync(flags.filterErrorsOnly);
  }
  const retry = await doEval({ retryErrors: true }, {}, undefined, {});
  expect(retry.id).toBe(result.id);
  expect(await outputs(retry)).toEqual(['Hello Bob']);
});

it('resumes the saved sample order even when the new seed would change it', async () => {
  const result = await run({ tests }, { filterSample: 2, filterSampleSeed: 42 });
  const paused = await Eval.create(result.config, [{ raw: prompt, label: prompt }], {
    runtimeOptions: result.runtimeOptions,
  });
  saved.push(paused);
  const replay = await resume(paused.id, { filterSample: 2, filterSampleSeed: 99 });
  expect(await outputs(replay)).toEqual(['Hello Bob', 'Hello Carol']);
});

it('filters merged scenario metadata separately for each config row', async () => {
  const config = ['gold', 'silver'].map((tier) => ({ vars: { name: tier }, metadata: { tier } }));
  const scenarios = [{ config, tests: [{ description: 'inherits tier' }] }];
  const result = await run({ scenarios }, { filterMetadata: 'tier=gold' });
  expect(await outputs(result)).toEqual(['Hello gold']);
});

it('runs beforeAll before the selected input transform and skips unrelated transforms', async () => {
  const test = {
    description: 'selected',
    vars: { name: 'Ada' },
    options: { transformVars: '({name:"X-" + vars.name})' },
    assert: [{ type: 'equals', value: 'wrong' }],
  };
  const prior = await run({ tests: [test] }, { write: true });
  const hook = file(
    'hook.mjs',
    'export function beforeAll(context) { context.suite.tests[0].vars.name = "Bob"; return context; }',
  );
  const other = {
    description: 'other',
    vars: { name: 'Bea' },
    options: { transformVars: 'vars.missing.toUpperCase()' },
  };
  const result = await run(
    { tests: [test, other], extensions: [`file://${hook}:beforeAll`] },
    { filterFailing: prior.id },
  );
  expect(await outputs(result)).toEqual(['Hello X-Bob']);
});

it.each([{ filterPattern: '^passed$' }, { filterMetadata: 'tier=silver' }])(
  'does not transfer an excluded failure to a passing row with the same inputs (%j)',
  async (flags) => {
    const rows = [
      {
        ...tests[0],
        description: 'failed',
        metadata: { tier: 'gold' },
        assert: [{ type: 'equals', value: 'wrong' }],
      },
      { ...tests[0], description: 'passed', metadata: { tier: 'silver' } },
    ];
    const scenario = {
      config: [{ vars: tests[0].vars }],
      tests: rows.map(({ vars: _vars, ...test }) => test),
    };
    const config = { tests: rows, scenarios: [scenario] };
    const prior = await run(config, { write: true });
    const result = await run(config, { filterFailing: prior.id, ...flags });
    expect(await outputs(result)).toEqual([]);
  },
);

it('keeps a transformed failure distinct from an identical raw input', async () => {
  const raw = { vars: { name: 'X-Ada' }, description: 'passed' };
  const options = { transformVars: '({name:"X-" + vars.name})' };
  const fail = {
    vars: { name: 'Ada' },
    description: 'failed',
    options,
    assert: [{ type: 'equals', value: 'wrong' }],
  };
  const prior = await run({ tests: [raw, fail] }, { write: true });
  const result = await run({ tests: [raw, fail] }, { filterFailing: prior.id });
  expect(await result.getResults()).toMatchObject([
    { success: false, testCase: { description: 'failed' } },
  ]);
  expect(await outputs(await run({ tests: [raw] }, { filterFailing: prior.id }))).toEqual([]);
});

it.each(['json', 'id'])(
  'restores an unnamed transformed test by its original inputs from %s',
  async (source) => {
    const options = { transformVars: '({name: "X-" + vars.name.toUpperCase()})' };
    const selected = { ...tests[1], assert: [{ type: 'equals', value: 'wrong' }] };
    const defaultTest = { options };
    const json = path.join(dir, 'transformed.json');
    const prior = await run(
      { tests: [tests[0], selected], defaultTest },
      { write: true, output: [json] },
    );
    const result = await run(
      { tests: [{ vars: { unselected: true } }, selected, tests[0]], defaultTest },
      { filterFailing: source === 'id' ? prior.id : json },
    );
    expect(await outputs(result)).toEqual(['Hello X-BOB']);
  },
);

it('preserves scenario inputs for beforeAll before transforming the selected test', async () => {
  const hook = file(
    'scenario.mjs',
    `export function beforeAll(context) {
      const scenario = context.suite.scenarios[0];
      scenario.config[1].vars.name = 'Bob';
      scenario.tests[1].vars = { suffix: '!' };
      return context;
    }`,
  );
  const config = {
    extensions: [`file://${hook}:beforeAll`],
    scenarios: [
      {
        config: [{ vars: { name: 'Ada' } }, { vars: { name: 'Bea' } }],
        tests: [
          { metadata: { tier: 'gold' } },
          {
            metadata: { tier: 'silver' },
            assert: [{ type: 'equals', value: 'Hello ADA!' }],
            options: { transformVars: '({ name: vars.name.toUpperCase() + vars.suffix })' },
          },
        ],
      },
    ],
  };
  const prior = await run(config, { write: true });
  expect(await outputs(prior)).toEqual(['Hello Ada', 'Hello ADA!', 'Hello Bob', 'Hello BOB!']);
  const filterMetadata = 'tier=silver';
  expect(await outputs(await run(config, { filterMetadata }))).toEqual([
    'Hello ADA!',
    'Hello BOB!',
  ]);
  expect(await outputs(await run(config, { filterFailing: prior.id, filterMetadata }))).toEqual([
    'Hello BOB!',
  ]);
});

it('regenerates nondeterministic inputs only for the failed plain and scenario rows', async () => {
  const fail = { assert: [{ type: 'equals', value: 'wrong' }] };
  const config = {
    prompts: ['{{name}} {{nonce}}'],
    defaultTest: { options: { transformVars: '({ nonce: context.uuid })' } },
    tests: [{ ...tests[0], ...fail }],
    scenarios: [{ config: [{}], tests: [tests[1], { ...tests[2], ...fail }] }],
  };
  const prior = await run(config, { write: true });
  const rerun = await outputs(await run(config, { filterFailing: prior.id }));
  expect(rerun).toEqual([expect.stringMatching(/^Alice .+/), expect.stringMatching(/^Carol .+/)]);
  const before = await outputs(prior);
  expect(rerun.every((output) => !before.includes(output))).toBe(true);
});

it.each(['plain', 'scenario', 'inherited'])(
  'narrows %s array members after transforming the full input',
  async (kind) => {
    const config = (name: string[]) => {
      const tests = [
        {
          description: 'failing',
          vars: kind === 'inherited' ? {} : { name },
          options: {
            transformVars:
              '({ name: [...vars.name].reverse(), count: vars.name.length, nonce:context.uuid })',
          },
          assert: [{ type: 'equals', value: 'Alice 3' }],
        },
      ];
      tests.unshift({ ...tests[0], description: 'passing', assert: [] });
      return {
        prompts: ['{{name}} {{count}}'],
        ...(kind === 'plain'
          ? { tests }
          : { scenarios: [{ config: [kind === 'inherited' ? { vars: { name } } : {}], tests }] }),
      };
    };
    const suite = config(['Alice', 'Bob', 'Carol']);
    const prior = await run(suite, { write: true });
    const flags = { filterFailing: prior.id };
    expect(await outputs(await run(suite, flags))).toEqual(['Carol 3', 'Bob 3']);
    expect(await outputs(await run(config(['Alice']), flags))).toEqual([]);
  },
);

it('matches provider declarations without loading unrelated modules', async () => {
  const source = file(
    'target.cjs',
    `module.exports=class {
    constructor(options) { this.tag = options.config.tag; }
    id() { return 'target'; }
    async callApi(input) { return {output: this.tag + ':' + input}; }
  }`,
  );
  const provider = (tag: string) => ({ id: `file://${source}`, config: { tag } });
  const test = { provider: provider('override'), assert: [{ type: 'equals', value: 'wrong' }] };
  const config = {
    providers: [provider('suite')],
    tests: [{ ...tests[0], ...test }],
    scenarios: [{ config: [{}], tests: [{ ...tests[1], ...test }] }],
  };
  const prior = await run(config, { write: true });
  const unrelated = { ...tests[1], provider: 'file://missing.cjs' };
  const scenarios = [{ config: [{}], tests: [unrelated, ...config.scenarios[0].tests] }];
  const rerun = await run({ ...config, scenarios }, { filterFailing: prior.id });
  expect(await outputs(rerun)).toEqual(['override:Hello Alice', 'override:Hello Bob']);
  expect(rerun.config).toMatchObject({
    tests: [{ provider: test.provider }],
    scenarios: [{ tests: [{ provider: test.provider }] }],
  });
});

it.each([{}, { filterPattern: 'keep' }, { filterMetadata: 'tier=gold' }])(
  'leaves excluded file inputs unexpanded while matching a report (%j)',
  async (flags) => {
    const keep = {
      ...tests[0],
      description: 'keep',
      metadata: { tier: 'gold' },
      assert: [{ type: 'equals', value: 'wrong' }],
    };
    const skip = { description: 'skip', vars: { name: 'file://missing.txt' } };
    const prior = await run({ tests: [keep] }, { write: true });
    const rerun = await run({ tests: [keep, skip] }, { filterFailing: prior.id, ...flags });
    expect(await outputs(rerun)).toEqual(['Hello Alice']);
  },
);

it('matches rendered scenario results by file reference and reads the current contents', async () => {
  const vars = { name: `file://${file('note.txt', 'old')}` };
  const config = {
    scenarios: [{ config: [{}], tests: [{ vars, assert: [{ type: 'equals', value: 'wrong' }] }] }],
  };
  const prior = await run(config);
  const results = await prior.toEvaluateSummary();
  results.results[0].vars = { name: 'old' };
  const filterFailing = file('prior.json', JSON.stringify({ results }));
  file('note.txt', 'new');
  expect(await outputs(await run(config, { filterFailing }))).toEqual(['Hello new']);
  rmSync(path.join(dir, 'note.txt'));
  await expect(run(config, { filterFailing })).rejects.toThrow('No files found for variable name');
});

it('disambiguates matching inputs using inherited and per-test metadata', async () => {
  const config = {
    tracing: { enabled: true },
    defaultTest: { metadata: { team: 'example' } },
    tests: [
      { ...tests[0], metadata: { tier: 'gold' }, assert: [{ type: 'equals', value: 'wrong' }] },
      { ...tests[0], metadata: { tier: 'silver' }, assert: [{ type: 'equals', value: 'wrong' }] },
    ],
  };
  const prior = await run(config, { write: true });
  const rerun = await run(config, { filterFailing: prior.id, filterMetadata: 'tier=silver' });
  expect(await rerun.getResults()).toMatchObject([
    { success: false, testCase: { metadata: { tier: 'silver', team: 'example' } } },
  ]);
});

it('recovers unnamed inputs when an older report has no hook source indices', async () => {
  const hook = file('noop.mjs', 'export function beforeAll(context) { return context; }');
  const rows = [tests[0], { ...tests[1], assert: [{ type: 'equals', value: 'wrong' }] }];
  const config = {
    tests: rows,
    scenarios: [{ config: [{ vars: { locale: 'en' } }], tests: rows }],
  };
  const prior = await run(config, { write: true });
  const result = await run(
    { ...config, extensions: [`file://${hook}:beforeAll`] },
    { filterFailing: prior.id },
  );
  expect(await outputs(result)).toEqual(['Hello Bob', 'Hello Bob']);
});

it.each(['beforeEach', 'beforeAll'])(
  'replays only the selected expansion tuples with %s',
  async (stage) => {
    const hook = file(
      'suffix.mjs',
      `export function beforeEach({ test }) { test.vars.suffix = '!'; return { test }; }
     export function beforeAll(context) { context.suite.scenarios[0].tests[0].vars.suffix = '!'; return context; }`,
    );
    const test = {
      vars: { a: ['A', 'B'] },
      assert: [{ type: 'regex', value: 'A1|B2' }],
    };
    const config = {
      prompts: ['{{a}}{{b}}{{suffix}}'],
      extensions: [`file://${hook}:${stage}`],
      defaultTest: { vars: { b: ['1', '2'] } },
      scenarios: [{ config: [{}], tests: [test] }],
    };
    const prior = await run(config, { write: true });
    const result = await run(config, { write: true, filterFailing: prior.id });
    expect(await outputs(result)).toEqual(['B1!', 'A2!']);
    expect(await outputs(await run(config, { filterFailing: result.id }))).toEqual(['B1!', 'A2!']);
  },
);

it.each([true, false])(
  'reruns transformed inputs with their state (indexed %s)',
  async (indexed) => {
    const test = {
      vars: { a: ['A', 'B'], b: ['1', '2'] },
      options: {
        transformVars:
          '({ a: (vars.swap ? [...vars.a].reverse() : vars.a).map(v => v.toLowerCase()) })',
      },
      assert: [{ type: 'regex', value: 'a1|b2' }],
    };
    const scalar = { ...test, vars: { a: 'C', b: '3' }, options: { transformVars: '({})' } };
    const config = { prompts: ['{{a}}{{b}}-{{_turn}}'], tests: [test, scalar] };
    const json = file('sessions.json', '');
    await run(config, { output: [json] });
    const report = JSON.parse(readFileSync(json, 'utf8'));
    for (const row of report.results.results) {
      row.vars._turn = String(row.testIdx);
      if (!indexed) {
        delete row.testCase.metadata.__promptfoo.expansionId;
      }
      if (row.testIdx === 2) {
        row.failureReason = ResultFailureReason.ERROR;
      }
    }
    file('sessions.json', JSON.stringify(report));
    const result = await run(config, {
      write: true,
      filterFailingOnly: json,
      filterErrorsOnly: json,
    });
    const expected = ['a2-1', 'b1-2', 'C3-4'];
    expect(await outputs(result)).toEqual(expected);
    const reordered = { ...config, defaultTest: { vars: { swap: true } } };
    expect(await outputs(await run(reordered, { filterFailing: result.id }))).toEqual([
      'b1-2',
      'a2-1',
      'C3-4',
    ]);
  },
);

it.each([undefined, '({})'])('retries one duplicate (%s)', async (transformVars) => {
  const config = {
    tests: [{ vars: { name: ['Bob', 'Bob'] }, options: { transformVars } }],
  };
  const target = vi.spyOn(EchoProvider.prototype, 'callApi');
  target.mockResolvedValueOnce({ output: 'Hello Bob' }).mockResolvedValueOnce({ error: 'offline' });
  const prior = await run(config, { write: true, cache: false });
  target.mockResolvedValueOnce({ error: 'offline' });
  const result = await run(config, { write: true, cache: false, filterErrorsOnly: prior.id });
  expect(await result.getResults()).toHaveLength(1);
  const retry = await doEval({ retryErrors: true }, {}, undefined, {});
  expect(await outputs(retry)).toEqual(['Hello Bob']);
});

it('preserves authored inputs when rerunning and retrying a legacy transformed scenario', async () => {
  const vars = { name: ['Ada', 'Ada', 'Beth'] };
  const test = {
    vars,
    options: { transformVars: '({ name: vars.name.reverse().map(n => "X-" + n) })' },
    assert: [{ type: 'equals', value: 'wrong' }],
  };
  const config = { scenarios: [{ config: [{}], tests: [test] }] };
  const legacy = file(
    'legacy.json',
    JSON.stringify({
      results: { results: [{ vars: { name: 'X-Ada' }, success: false }] },
    }),
  );
  const first = await run(config, { write: true, filterFailing: legacy });
  expect(await outputs(first)).toEqual(['Hello X-Ada']);
  expect(first.config.scenarios).toMatchObject([{ tests: [{ vars }] }]);
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const second = await run(config, { write: true, cache: false, filterFailing: first.id });
  expect(await second.getResults()).toHaveLength(1);
  const retry = await retryCommand(second.id, { config: path.join(dir, 'config.yaml') });
  expect(await outputs(retry)).toEqual(['Hello X-Ada']);
});

it.each(['expansions', 'scalar tests'])(
  'preserves the original error if a hook reorders %s before retry',
  async (kind) => {
    const hook = file(
      'order.mjs',
      `export function beforeAll(context) {
    if (process.env.REVERSE_NAMES === 'yes') context.suite.tests${kind === 'expansions' ? '[0].vars.name' : ''}.reverse();
    return context;
  }`,
    );
    const config = {
      extensions: [`file://${hook}:beforeAll`],
      tests:
        kind === 'expansions'
          ? [{ description: 'names', vars: { name: ['Ada', 'Bob'] } }]
          : tests.slice(0, 2).map((test) => ({ ...test, description: 'names' })),
    };
    vi.stubEnv('REVERSE_NAMES', 'no');
    const target = vi.spyOn(EchoProvider.prototype, 'callApi');
    target.mockResolvedValueOnce({ error: 'offline' });
    const prior = await run(config, { cache: false, write: true, filterPattern: 'names' });
    const error = (await prior.getResults()).find((row) => !row.success)!;
    vi.stubEnv('REVERSE_NAMES', 'yes');
    target.mockClear();
    await expect(retryCommand(prior.id, {})).rejects.toThrow(/expansion/i);
    expect(target).not.toHaveBeenCalled();
    expect((await prior.getResults()).find((row) => !row.success)?.id).toBe(error.id);
  },
);

it.each([
  [{ filterRange: '1:2' }, 'Bob'],
  [{ filterFirstN: 1 }, 'Alice'],
] as const)('restores the selected input on a replacement retry (%j)', async (flags, expected) => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ error: 'offline' });
  const original = tests.map(({ vars }) => ({ vars: { ...vars, locale: 'en' } }));
  const prior = await run({ tests: original }, { ...flags, write: true, cache: false });
  const config = file(
    'retry.yaml',
    JSON.stringify({
      ...base,
      tests: [tests[2], tests[0], tests[1]].map(({ vars }) => ({
        vars: { locale: 'en', ...vars },
      })),
    }),
  );
  await retryCommand(prior.id, { config });
  expect(await outputs(prior)).toEqual(['Hello ' + expected]);
});

it.each([undefined, 'team'])(
  'retains a moved failing scenario (conversation=%s)',
  async (conversationId) => {
    const scenario = {
      config: [{ vars: { name: 'Ada' }, metadata: { conversationId } }],
      tests: [
        {
          options: { transformVars: '({name: vars.name.toUpperCase()})' },
          assert: [{ type: 'equals', value: 'wrong' }],
        },
      ],
    };
    const prior = await run({ scenarios: [scenario] }, { write: true });
    scenario.config.unshift({ vars: { name: 'Bob' }, metadata: { conversationId } });
    expect(
      await outputs(await run({ scenarios: [scenario] }, { filterFailing: prior.id })),
    ).toEqual(['Hello ADA']);
  },
);
