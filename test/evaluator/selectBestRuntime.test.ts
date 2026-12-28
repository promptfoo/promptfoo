import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';

import {
  afterEach,
  aroundEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { runCompareAssertion } from '../../src/assertions';
import { clearCache, withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import logger, { getLogLevel, setLogLevel } from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { EchoProvider } from '../../src/providers/echo';
import { HttpProvider } from '../../src/providers/http';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types/index';
import { writeOutput } from '../../src/util/output';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { toPrompt } from './helpers';

import type { Assertion, TestCase, TestSuite } from '../../src/types/index';

const secret = 'select-best-grader-secret';
const { NONE, ASSERT, ERROR } = ResultFailureReason;
const send = mockHttp('OPENAI_');
const incompatible = 'Supply a grader configuration matching the saved result';
const failed = 'Check the grader configuration and credentials';
const outputs = '{{ outputs | dump }}';
const voteFor = (output: string) => async (input: string) => ({
  output: String(JSON.parse(input).indexOf(output)),
});

aroundEach((run) => withCacheEnabled(false, run));
beforeAll(() => runDbMigrations());
beforeEach(() => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  cliState.resume = false;
  cliState.retryMode = false;
  delete cliState._retryErrorResultIds;
  await clearCache();
});

const rows = (record: Eval) => record.fetchResultsByTestIdx(0);

// Model a partially stored comparison. Resume must recover the absent verdict on this row.
async function removeWinnerVerdict(record: Eval) {
  const winner = (await rows(record)).find((r) => r.success)!;
  winner.gradingResult = null;
  await winner.save();
  return winner.id;
}

function comparison() {
  const seenKeys: string[] = [];
  const grader = createMockProvider({
    id: 'judge',
    config: { apiKey: secret },
    callApi: async () => {
      seenKeys.push(grader.config!.apiKey);
      return { output: '0' };
    },
  });
  const target = createMockProvider({
    id: 'target',
    callApi: async (prompt) => ({ output: prompt }),
  });
  const assertion: Assertion = {
    type: 'select-best',
    value: 'choose the best',
    provider: grader,
    config: { apiKey: secret },
  };
  const test: TestCase = { assert: [assertion] };
  const suite: TestSuite = {
    providers: [target],
    prompts: ['first', 'second'].map(toPrompt),
    tests: [test],
  };
  function hook(update: (test: TestCase) => TestCase) {
    suite.extensions = ['file://custom.js:beforeEach'];
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeEach: ({ test }: { test: TestCase }) => ({ test: update(test) }),
    });
  }
  async function start({
    timeoutMs = 0,
    outputPath,
  }: {
    timeoutMs?: number;
    outputPath?: string;
  } = {}) {
    const record = await Eval.create({ outputPath }, suite.prompts, { id: randomUUID() });
    return evaluate(suite, record, { maxConcurrency: 1, timeoutMs });
  }
  function resume(record: Eval) {
    cliState.resume = true;
    return evaluate(suite, record, { maxConcurrency: 1 });
  }
  async function regrade(record: Eval) {
    await removeWinnerVerdict(record);
    return resume(record);
  }
  return { grader, seenKeys, target, assertion, test, suite, hook, start, resume, regrade };
}

async function expectGraderErrors(record: Eval, reason: string) {
  const results = await rows(record);
  expect(results).toHaveLength(2);
  for (const row of results) {
    expect(row).toMatchObject({
      success: false,
      failureReason: ERROR,
      error: expect.stringContaining(reason),
    });
  }
  expect(record.getStats()).toMatchObject({ successes: 0, failures: 0, errors: 2 });
  return results;
}

async function expectWinner(record: Eval) {
  const results = await rows(record);
  expect(record.getStats()).toMatchObject({ successes: 1, failures: 1, errors: 0 });
  for (const row of results) {
    expect(row.failureReason).toBe(row.success ? NONE : ASSERT);
    expect(row.metadata?.__promptfoo?.comparisonError).toBeUndefined();
  }
  const winner = results.find((r) => r.success)!;
  expect(winner.error).toBeFalsy();
  return winner;
}

async function artifacts() {
  const directory = await mkdtemp(path.join(tmpdir(), 'select-best-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return {
    yaml: path.join(directory, 'grader.yaml'),
    stream: path.join(directory, 'streamed.jsonl'),
    final: path.join(directory, 'final.jsonl'),
  };
}

async function expectRedacted(
  record: Eval,
  files: Awaited<ReturnType<typeof artifacts>>,
  reasons: ResultFailureReason[],
  credentials: string[],
) {
  await writeOutput(files.final, record, null);
  const final = await readFile(files.final, 'utf8');
  const actual = final
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).failureReason);
  expect(actual.sort()).toEqual([...reasons].sort());
  for (const text of [
    final,
    await readFile(files.stream, 'utf8'),
    JSON.stringify(await record.toResultsFile()),
    JSON.stringify(await rows(record)),
  ]) {
    for (const value of credentials) {
      expect(text).not.toContain(value);
    }
  }
}

it.each([undefined, 0.5])('scores standalone select-best with threshold %s', async (threshold) => {
  const { test, start } = comparison();
  test.threshold = threshold;
  const record = await start();
  expect((await rows(record)).sort((a, b) => a.promptIdx - b.promptIdx)).toMatchObject([
    { success: true, score: 1, gradingResult: { pass: true, score: 1 } },
    { success: false, score: 0, gradingResult: { pass: false, score: 0 } },
  ]);
  expect((await Eval.findById(record.id))?.prompts.map((p) => p.metrics)).toMatchObject([
    { score: 1, testPassCount: 1 },
    { score: 0, testFailCount: 1 },
  ]);
  expect(record.getStats()).toMatchObject({ successes: 1, failures: 1, errors: 0 });
});

it.each([0, 10000])(
  'uses first-column criteria and credentials even if the next hook replaces them (%d ms)',
  async (timeoutMs) => {
    const { hook, start, assertion } = comparison();
    const provider = {
      id: 'openai:chat:gpt-4o',
      config: { apiKey: 'initial', apiBaseUrl: 'https://judge.example/v1' },
    };
    assertion.provider = provider;
    let column = 0;
    hook((test) => {
      provider.config.apiKey = 'column-' + column;
      return {
        ...test,
        options: { rubricPrompt: '{{ criteria }}' },
        assert: column++ === 0 ? [{ ...assertion, value: 'hook criteria' }] : [],
      };
    });
    send.mockResolvedValueOnce(
      Response.json({ choices: [{ message: { role: 'assistant', content: '0' } }] }),
    );
    const record = await start({ timeoutMs });
    expect(provider.config.apiKey).toBe('column-1');
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(request.url).toBe('https://judge.example/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer column-0');
    expect((await request.json()).messages).toEqual([{ role: 'user', content: 'hook criteria' }]);
    await expectWinner(record);
  },
);

it.each(['assertion', 'options'])(
  'regrades saved criteria and vars with live keys from %s',
  async (location) => {
    const { test, assertion, grader, target, hook, start, regrade, seenKeys } = comparison();
    if (location === 'options') {
      delete assertion.provider;
      test.options = { provider: grader };
    }
    const before = vi.fn((test: TestCase) => ({
      ...test,
      vars: { choice: 'hook value' },
      options: { ...test.options, rubricPrompt: '{{criteria}}: {{choice}}' },
      assert: [{ ...assertion, value: 'hook criteria' }],
    }));
    hook(before);
    const record = await start();
    grader.config!.apiKey = 'new key';
    await regrade(record);
    expect(before).toHaveBeenCalledTimes(2);
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(seenKeys).toEqual([secret, 'new key']);
    for (const [input, context] of grader.callApi.mock.calls) {
      expect(input).toBe('hook criteria: hook value');
      expect(context?.originalProvider).toBe(target);
      expect(context?.vars).toMatchObject({ choice: 'hook value', criteria: 'hook criteria' });
    }
  },
);

const labeled = { id: 'echo', label: 'shared' };
it.each([
  { location: 'assertion', provider: 'echo' },
  { location: 'assertion', provider: labeled },
  { location: 'options', provider: labeled },
])(
  'uses the saved $location grader $provider even with a colliding live label',
  async ({ location, provider }) => {
    const { test, grader, assertion, hook, start, regrade } = comparison();
    grader.label = 'shared';
    if (location === 'options') {
      delete assertion.provider;
      test.options = { provider: grader };
    }
    hook((test) =>
      location === 'options'
        ? { ...test, options: { provider } }
        : { ...test, assert: [{ ...assertion, provider }] },
    );
    const call = vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValue({ output: '1' });
    const record = await start();
    const [saved] = await rows(record);
    expect(
      location === 'options'
        ? saved.testCase.options?.provider
        : (saved.testCase.assert![0] as Assertion).provider,
    ).toEqual(provider);
    await regrade(record);
    expect(grader.callApi).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(2);
  },
);

it('snapshots criteria, variables and grader before the next hook edits the same test', async () => {
  const { grader, test, hook, start } = comparison();
  const other = createMockProvider({ id: 'other' });
  test.vars = { preference: 'original' };
  test.options = { rubricPrompt: '{{criteria}}: {{preference}}' };
  let column = 0;
  hook((test) => {
    const assertion = test.assert![0] as Assertion;
    assertion.value = 'criterion ' + column;
    assertion.provider = column === 0 ? grader : other;
    test.vars!.preference = 'var ' + column++;
    return test;
  });
  const record = await start({ timeoutMs: 10000 });
  for (const row of await rows(record)) {
    expect((row.testCase.assert![0] as Assertion).value).toBe('criterion ' + row.promptIdx);
    expect(row.testCase.vars?.preference).toBe('var ' + row.promptIdx);
  }
  expect(grader.callApi.mock.calls.map((c) => c[0])).toEqual(['criterion 0: var 0']);
  expect(other.callApi).not.toHaveBeenCalled();
});

it('demands the live hook-selected grader to resume and saves its redacted identity', async () => {
  const { grader, assertion, hook, start, resume, regrade } = comparison();
  const judge = createMockProvider({
    id: 'hook grader',
    config: { apiKey: secret },
    response: { output: '0' },
  });
  hook((test) => ({ ...test, assert: [{ ...assertion, provider: judge }] }));
  const record = await start();
  const [saved] = await rows(record);
  expect((saved.testCase.assert![0] as Assertion).provider).toMatchObject({
    id: 'hook grader',
    config: { apiKey: '[REDACTED]' },
  });
  await regrade(record);
  for (const row of await expectGraderErrors(record, incompatible)) {
    expect(row.error).toContain('hook grader');
  }
  expect(judge.callApi).toHaveBeenCalledOnce();
  assertion.provider = judge;
  await resume(record);
  expect(judge.callApi).toHaveBeenCalledTimes(2);
  expect(grader.callApi).not.toHaveBeenCalled();
});

const firstUrl = 'https://first.example/v1';
const nextUrl = 'https://next.example/v1';
const auth = { apiKey: secret };
const oldSettings = {
  ...auth,
  apiBaseUrl: firstUrl,
  max_tokens: 100,
  temperature: 0,
  nested: { ...auth, setting: 'old', removed: true },
  tools: [{ name: 'old', ...auth }],
};
const hookSettings = {
  ...auth,
  apiBaseUrl: nextUrl,
  temperature: 1,
  nested: { ...auth, setting: 'new' },
  tools: [{ name: 'new', ...auth }],
};

it('restores hook settings including nested credentials only with matching live settings', async () => {
  const { assertion, hook, start, resume, regrade } = comparison();
  const seen: unknown[] = [];
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementation(async function (
    this: EchoProvider,
  ) {
    seen.push(this.config);
    return { output: '0' };
  });
  assertion.provider = { id: 'echo', config: oldSettings };
  const provider = { id: 'echo', config: hookSettings };
  hook((test) => ({ ...test, assert: [{ ...assertion, provider }] }));
  const record = await start();
  await regrade(record);
  await expectGraderErrors(record, incompatible);
  expect(seen).toHaveLength(1);
  assertion.provider = provider;
  await resume(record);
  expect(seen).toMatchObject([hookSettings, hookSettings]);
  for (const config of seen) {
    expect(config).not.toHaveProperty('max_tokens');
    expect(config).not.toHaveProperty('nested.removed');
  }
  expect(JSON.stringify(await rows(record))).not.toContain(secret);
  expect(oldSettings).toMatchObject({ temperature: 0, nested: { removed: true } });
});

it('uses the saved public hook endpoint and body when the current settings differ', async () => {
  const { assertion, hook, start, regrade } = comparison();
  const provider = {
    id: 'https://judge.example/grade',
    config: { method: 'POST', body: { model: 'current', removed: true, prompt: '{{prompt}}' } },
  };
  assertion.provider = provider;
  const saved = {
    ...provider,
    config: { method: 'POST', body: { model: 'hook', prompt: '{{prompt}}' } },
  };
  hook((test) => ({
    ...test,
    options: { rubricPrompt: '{{criteria}}' },
    assert: [{ ...assertion, provider: saved }],
  }));
  send.mockImplementation(async () => new Response('0'));
  const record = await start();
  await regrade(record);
  expect(send).toHaveBeenCalledTimes(2);
  for (const [req] of send.mock.calls) {
    expect(req.url).toBe(provider.id);
    expect(await req.json()).toEqual({ model: 'hook', prompt: 'choose the best' });
  }
});

it.each([
  { apiBaseUrl: nextUrl, apiKey: 'rotated' },
  { apiBaseUrl: firstUrl, apiKey: '[REDACTED]' },
])('rejects a changed endpoint or placeholder before HTTP dispatch (%j)', async (config) => {
  const { assertion, start, regrade } = comparison();
  const id = 'openai:chat:gpt-4o';
  assertion.provider = { id, config: { ...auth, apiBaseUrl: firstUrl } };
  send.mockResolvedValueOnce(vote('0'));
  const record = await start();
  assertion.provider = { id, config };
  await regrade(record);
  await expectGraderErrors(record, incompatible);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].url).toBe(firstUrl + '/chat/completions');
});

it.each(['removed', 'changed'])(
  'ignores a %s default when the assertion overrides the grader',
  async (change) => {
    const { test, grader, start, regrade } = comparison();
    test.options = { provider: { id: 'echo', config: oldSettings } };
    const record = await start();
    test.options = change === 'removed' ? {} : { provider: { id: 'echo', config: hookSettings } };
    await regrade(record);
    expect(grader.callApi).toHaveBeenCalledTimes(2);
    for (const row of await rows(record)) {
      expect(row.failureReason).not.toBe(ERROR);
    }
  },
);

function vote(content: string) {
  return Response.json({ choices: [{ message: { role: 'assistant', content } }] });
}

it.each(['OPENAI_BASE_URL', 'OPENAI_ORGANIZATION'] as const)(
  'rejects changed %s but sends a rotated key on resume',
  async (key) => {
    const { test, assertion, target, start, regrade, resume } = comparison();
    const env = {
      OPENAI_BASE_URL: firstUrl,
      OPENAI_ORGANIZATION: 'original-org',
      OPENAI_API_KEY: secret,
    };
    const client = new OpenAiChatCompletionProvider('gpt-4o', { env, config: { maxRetries: 0 } });
    assertion.provider = client;
    test.options = { rubricPrompt: 'Vote: ' + outputs };
    send.mockImplementation(async (req) => {
      const json = await req.json();
      const order = JSON.parse(json.messages[0].content.slice('Vote: '.length));
      return vote(String(order.indexOf('first')));
    });
    const record = await start();
    const [saved] = await rows(record);
    expect((saved.testCase.assert![0] as Assertion).provider).toMatchObject({
      env: { ...env, OPENAI_API_KEY: '[REDACTED]' },
    });
    expect(JSON.stringify(saved.testCase)).not.toContain(secret);
    const rotated = { ...env, OPENAI_API_KEY: 'rotated' };
    client.env = { ...rotated, [key]: nextUrl };
    await regrade(record);
    await expectGraderErrors(record, incompatible);
    expect(send).toHaveBeenCalledOnce();
    client.env = rotated;
    await resume(record);
    expect((await expectWinner(record)).promptIdx).toBe(0);
    expect(send.mock.calls.map(([req]) => req.headers.get('authorization'))).toEqual([
      'Bearer ' + secret,
      'Bearer rotated',
    ]);
    for (const [req] of send.mock.calls) {
      expect(req.url).toBe(firstUrl + '/chat/completions');
      expect(req.headers.get('openai-organization')).toBe('original-org');
    }
    expect(target.callApi).toHaveBeenCalledTimes(2);
  },
);

it.each([
  'Prefer answers that replace PII with [REDACTED]',
  '[REDACTED]',
  'https://example.com/[REDACTED]',
])('accepts literal grader prompt %s', async (system) => {
  const { grader, seenKeys, start, regrade, target } = comparison();
  grader.config!.custom_system_prompt = system;
  const record = await start();
  await regrade(record);
  expect(seenKeys).toEqual([secret, secret]);
  expect(target.callApi).toHaveBeenCalledTimes(2);
  for (const row of await rows(record)) {
    expect(row.failureReason).not.toBe(ERROR);
    expect((row.testCase.assert![0] as Assertion).provider).toMatchObject({
      config: { custom_system_prompt: system },
    });
  }
});

it.each([
  ['config', (key: string) => ({ config: { apiKey: key } })],
  ['env', (key: string) => ({ env: { OPENAI_API_KEY: key } })],
  ['headers', (key: string) => ({ config: { headers: { 'x-gateway-auth': key } } })],
] as const)('rejects a redaction placeholder in %s credentials', async (_location, settings) => {
  const { grader, start, regrade } = comparison();
  Object.assign(grader, settings(secret));
  const record = await start();
  Object.assign(grader, settings('[REDACTED]'));
  await regrade(record);
  await expectGraderErrors(record, incompatible);
  expect(grader.callApi).toHaveBeenCalledOnce();
});

it('stores a retryable comparison error and sends the cause to verbose logs', async () => {
  const { grader, target, start, resume } = comparison();
  const cause = 'temporary grader failure';
  grader.callApi.mockRejectedValueOnce(new Error(cause));
  const level = getLogLevel();
  onTestFinished(() => setLogLevel(level));
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
  setLogLevel('debug');
  const record = await start();
  expect(debug).toHaveBeenCalledWith('[Evaluator] select-best grading failed', {
    error: expect.stringContaining(cause),
    graderId: 'judge',
    testIdx: 0,
  });
  for (const row of await expectGraderErrors(record, failed)) {
    expect(row.error).toContain('Run with --verbose to log the underlying error');
    expect(row.error).not.toContain(cause);
    expect(row.gradingResult).toMatchObject({ pass: true, componentResults: [] });
  }
  expect(await EvalResult.getCompletedIndexPairs(record.id, { excludeErrors: true })).toEqual(
    new Set(),
  );
  await resume(record);
  await expectWinner(record);
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(grader.callApi).toHaveBeenCalledTimes(2);
});

it.each(['malformed YAML', 'exception', 'thrown string'])(
  'protects a grader secret in %s in logs and exports',
  async (mode) => {
    const { grader, target, test, assertion, start, resume } = comparison();
    const files = await artifacts();
    const cause = 'grader-secret-in-error';
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const file = mode === 'malformed YAML';
    if (file) {
      await writeFile(files.yaml, 'id: echo\nconfig:\n  apiKey: ' + cause + ': invalid\n');
      assertion.provider = 'file://' + files.yaml;
      test.options = { rubricPrompt: '0' };
    } else {
      grader.callApi.mockRejectedValueOnce(mode === 'exception' ? new Error(cause) : cause);
    }
    const record = await start({ outputPath: files.stream });
    for (const row of await expectGraderErrors(record, failed)) {
      expect(row.error).toContain(file ? files.yaml : grader.id());
    }
    await expectRedacted(record, files, [ERROR, ERROR], [cause]);
    expect(getLogLevel()).not.toBe('debug');
    expect(inspect(debug.mock.calls, { depth: null })).not.toContain(cause);
    expect(debug).not.toHaveBeenCalledWith(
      '[Evaluator] select-best grading failed',
      expect.anything(),
    );
    if (file) {
      await writeFile(files.yaml, 'id: echo\n');
    }
    await resume(record);
    await expectWinner(record);
    await expectRedacted(record, files, [ASSERT, NONE], [cause]);
    expect(target.callApi).toHaveBeenCalledTimes(2);
  },
);

it('compares only replacement outputs on an error-only retry', async () => {
  const { test, grader, target, start, resume } = comparison();
  test.options = { rubricPrompt: outputs };
  grader.callApi
    .mockRejectedValueOnce(new Error('judge offline'))
    .mockImplementation(voteFor('retry second'));
  const record = await start();
  const previous = (await expectGraderErrors(record, failed)).map((r) => r.id);
  target.callApi.mockImplementation(async (prompt) => ({ output: 'retry ' + prompt }));
  cliState.retryMode = true;
  cliState._retryErrorResultIds = previous;
  await resume(record);
  expect(target.callApi).toHaveBeenCalledTimes(4);
  expect(grader.callApi.mock.calls.map((c) => JSON.parse(c[0]))).toEqual([
    ['first', 'second'],
    ['retry first', 'retry second'],
  ]);
  const all = await rows(record);
  const old = all.filter((r) => previous.includes(r.id));
  const replacements = all
    .filter((r) => !previous.includes(r.id))
    .sort((a, b) => a.promptIdx - b.promptIdx);
  expect(old.map((r) => r.failureReason)).toEqual([ERROR, ERROR]);
  expect(replacements).toMatchObject([
    { response: { output: 'retry first' }, failureReason: ASSERT },
    { response: { output: 'retry second' }, success: true },
  ]);
});

it('keeps ordinary and comparison-like target errors when the judge recovers', async () => {
  const { grader, target, test, suite, start, resume } = comparison();
  suite.prompts.push(toPrompt('third'), toPrompt('fourth'));
  const errors = ['target unavailable', 'Error grading select-best: target unavailable'];
  const spoof = { success: true, score: 1, failureReason: NONE };
  for (const error of errors) {
    target.callApi.mockResolvedValueOnce({
      error,
      metadata: { __promptfoo: { comparisonError: spoof, retained: true } },
    });
  }
  test.options = { rubricPrompt: outputs };
  grader.callApi
    .mockRejectedValueOnce(new Error('judge unavailable'))
    .mockImplementation(voteFor('third'));
  const record = await start();
  await resume(record);
  const results = (await rows(record)).sort((a, b) => a.promptIdx - b.promptIdx);
  for (const [i, error] of errors.entries()) {
    expect(results[i]).toMatchObject({
      promptIdx: i,
      success: false,
      error: expect.stringContaining(error),
      failureReason: ERROR,
    });
    expect(results[i].metadata?.__promptfoo).toEqual({ retained: true });
  }
  expect(results[2]).toMatchObject({ promptIdx: 2, success: true });
  expect(JSON.parse(grader.callApi.mock.calls.at(-1)![0])).toEqual(['third', 'fourth']);
  expect(record.getStats()).toMatchObject({ successes: 1, failures: 1, errors: 2 });
});

it('counts a fresh comparison error even when the sibling has no comparison', async () => {
  const { grader, hook, start, resume } = comparison();
  grader.callApi.mockRejectedValueOnce(new Error('judge unavailable'));
  let column = 0;
  hook((test) => (column++ === 1 ? { ...test, assert: [] } : test));
  const event = () =>
    vi
      .mocked(telemetry.record)
      .mock.calls.filter(([name]) => name === 'eval_ran')
      .at(-1)?.[1];
  const record = await start();
  await expectGraderErrors(record, failed);
  expect(event()).toMatchObject({ numPasses: 0, numFails: 0, numErrors: 2 });
  await resume(record);
  expect(event()).toMatchObject({ numTests: 0, numPasses: 0, numFails: 0, numErrors: 0 });
});

it('keeps the select-best error through max-score and recovers the expected winner', async () => {
  const { grader, assertion, test, target, start, resume } = comparison();
  test.assert = [{ type: 'contains', value: 'first' }, assertion, { type: 'max-score' }];
  test.options = { rubricPrompt: outputs };
  grader.callApi
    .mockRejectedValueOnce(new Error('judge unavailable'))
    .mockImplementation(voteFor('first'));
  const record = await start();
  await expectGraderErrors(record, failed);
  await resume(record);
  expect((await expectWinner(record)).promptIdx).toBe(0);
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(grader.callApi).toHaveBeenCalledTimes(2);
});

const user = 'judge-account';
function tokens(age: string) {
  const keys = ['password', 'before-quote', 'after-quote', 'in-parentheses', 'after-space'].map(
    (name) => age + '-' + name,
  );
  const [password, left, middle, right, last] = keys;
  const query = left + "'" + middle + ' (' + right + ' ' + last + ')';
  const authority = user + ':' + password;
  const encoded = Buffer.from(authority).toString('base64');
  return { authority, query, authorization: 'Basic ' + encoded, keys: [...keys, encoded, user] };
}

it.each(['runtime', 'declarative', 'string', 'typed'])(
  'sends rotated HTTP credentials and protects saved %s graders',
  async (kind) => {
    const { suite, target, assertion, test, start, resume, regrade } = comparison();
    test.options = { rubricPrompt: outputs };
    const original = tokens('old');
    const rotated = tokens('new');
    const secrets = [...original.keys, ...rotated.keys];
    function setGrader({ authority, query }: ReturnType<typeof tokens>, host = 'judge.example') {
      const id = 'https://' + authority + '@' + host + '/grade?api_key=' + query;
      const options = {
        id,
        config: {
          method: 'POST',
          body: { outputs: '{{prompt}}' },
          transformResponse: 'json.verdict',
          maxRetries: 0,
        },
      };
      let provider: Assertion['provider'];
      if (kind === 'runtime') {
        provider = new HttpProvider(id, options);
      } else if (kind === 'string') {
        suite.providers = [target, new HttpProvider(id, options)];
        suite.providerPromptMap = { [id]: [] };
        provider = id;
      } else {
        provider = kind === 'typed' ? { text: options } : options;
      }
      test.assert = [{ ...assertion, provider }];
      return id;
    }
    send.mockImplementation(async (req) => {
      const { outputs: order } = await req.json();
      return Response.json({ verdict: String(order.indexOf('first')) });
    });
    const files = await artifacts();
    setGrader(original);
    const record = await start({ outputPath: files.stream });
    const protectedWinner = async () => {
      expect((await expectWinner(record)).promptIdx).toBe(0);
      await expectRedacted(record, files, [NONE, ASSERT], secrets);
    };
    await protectedWinner();
    setGrader(rotated);
    await regrade(record);
    await protectedWinner();
    expect(
      send.mock.calls.map(([req]) => {
        const url = new URL(req.url);
        expect(url.host + url.pathname).toBe('judge.example/grade');
        return [req.headers.get('authorization'), url.searchParams.get('api_key')];
      }),
    ).toEqual([
      [original.authorization, original.query],
      [rotated.authorization, rotated.query],
    ]);
    await removeWinnerVerdict(record);
    for (const change of [
      () => setGrader(rotated, 'different.example'),
      () => setGrader({ ...rotated, query: '%5BREDACTED%5D' }),
      () => setGrader({ ...rotated, authority: '***:***' }),
    ]) {
      change();
      await resume(record);
      expect(send).toHaveBeenCalledTimes(2);
      await expectGraderErrors(record, incompatible);
      await expectRedacted(record, files, [ERROR, ERROR], secrets);
    }
    const id = setGrader(rotated);
    send.mockResolvedValueOnce(
      new Response(
        'Invalid ' +
          id +
          '; retried ' +
          id +
          ' via ' +
          id.replace('judge.example', 'other.example'),
        { status: 401 },
      ),
    );
    await resume(record);
    expect(send).toHaveBeenCalledTimes(3);
    await expectGraderErrors(record, failed);
    await expectRedacted(record, files, [ERROR, ERROR], secrets);
    expect(target.callApi).toHaveBeenCalledTimes(2);
  },
);

it('compares outputs with the test variables even without a target provider', async () => {
  const provider = createMockProvider({ response: { output: '1' } });
  const results = await runCompareAssertion(
    { vars: { topic: 'books' }, options: { provider } },
    { type: 'select-best', value: 'clearer' },
    ['first', 'second'],
  );
  const [, context] = provider.callApi.mock.calls[0];
  expect(context?.originalProvider).toBeUndefined();
  expect(context?.vars).toMatchObject({
    topic: 'books',
    criteria: 'clearer',
    outputs: ['first', 'second'],
  });
  expect(results.map((grade) => grade.pass)).toEqual([false, true]);
});

it('can grade with a cyclic client and return a serializable assertion', async () => {
  const { assertion, test, grader, seenKeys } = comparison();
  const client: { parent?: unknown } = {};
  client.parent = client;
  grader.config!.sdkClient = client;
  const [winner] = await runCompareAssertion(test, assertion, ['first', 'second']);
  expect(seenKeys).toEqual([secret]);
  expect(winner.pass).toBe(true);
  expect(winner.assertion).toMatchObject({ type: 'select-best', value: 'choose the best' });
  expect(winner.assertion?.provider).toBeUndefined();
  expect(winner.assertion?.config).toBeUndefined();
  expect(JSON.stringify(winner.assertion)).not.toContain(secret);
  expect(grader.config!.apiKey).toBe(secret);
});

it('restores the missing verdict to the original winning row without persisting grader settings', async () => {
  const { grader, test, target, start, resume } = comparison();
  test.options = { rubricPrompt: outputs };
  grader.callApi.mockImplementation(voteFor('first'));
  const record = await start();
  for (const row of await rows(record)) {
    const [verdict] = row.gradingResult!.componentResults!;
    expect(verdict.assertion).toMatchObject({ type: 'select-best' });
    expect(verdict.assertion?.provider).toBeUndefined();
    expect(verdict.assertion?.config).toBeUndefined();
    expect(JSON.stringify(row.gradingResult)).not.toContain(secret);
  }
  const id = await removeWinnerVerdict(record);
  await resume(record);
  expect(await expectWinner(record)).toMatchObject({
    id,
    promptIdx: 0,
    gradingResult: { pass: true, assertion: { type: 'select-best' } },
  });
  await resume(record);
  const sibling = (await rows(record)).find((row) => row.id !== id)!;
  expect(sibling.gradingResult?.componentResults).toHaveLength(1);
  expect(target.callApi).toHaveBeenCalledTimes(2);
  expect(grader.callApi).toHaveBeenCalledTimes(2);
});

it('restores the original score when a recovered comparison changes its winner', async () => {
  const { grader, test, target, start, resume } = comparison();
  test.options = { rubricPrompt: outputs };
  test.assert!.unshift({ type: 'javascript', value: '0.75' });
  const record = await start();
  await removeWinnerVerdict(record);
  grader.callApi.mockImplementation(voteFor('second'));
  await resume(record);
  expect(await expectWinner(record)).toMatchObject({ promptIdx: 1, score: 0.75 });
  expect(target.callApi).toHaveBeenCalledTimes(2);
});

async function removeFirstSelection(record: Eval) {
  const first = (await rows(record)).find((r) => r.promptIdx === 0)!;
  first.gradingResult!.componentResults = first.gradingResult!.componentResults!.filter(
    (r) => r.assertion?.type !== 'select-best',
  );
  await first.save();
}

it('changing select-best cannot clear a losing max-score verdict', async () => {
  const { grader, test, start, resume } = comparison();
  test.options = { rubricPrompt: outputs };
  test.assert!.push(
    { type: 'javascript', value: "output === 'first' ? 0.8 : 0.7" },
    { type: 'max-score' },
  );
  const record = await start();
  await removeFirstSelection(record);
  grader.callApi.mockImplementation(voteFor('second'));
  await resume(record);
  expect(record.getStats()).toMatchObject({ successes: 0, failures: 2, errors: 0 });
  expect((await rows(record)).find((r) => r.promptIdx === 1)).toMatchObject({
    score: 0,
    failureReason: ASSERT,
    error: expect.stringContaining('max: 0.800'),
  });
});

it.each([false, true])(
  'keeps nested assertion failures when selection changes (max-score %s)',
  async (both) => {
    const { grader, test, target, start, resume } = comparison();
    test.options = { rubricPrompt: outputs };
    test.assert!.unshift({
      type: 'assert-set',
      assert: [
        {
          type: 'javascript',
          value:
            "({ pass: output === 'first', score: output === 'first' ? 0.2 : 0.4, reason: 'nested check' })",
        },
      ],
    });
    if (both) {
      test.assert!.push({ type: 'max-score' });
    }
    const record = await start();
    await removeFirstSelection(record);
    grader.callApi.mockImplementation(voteFor('second'));
    await resume(record);
    const second = (await rows(record)).find((r) => r.promptIdx === 1)!;
    expect(second).toMatchObject({
      success: false,
      score: 0.4,
      failureReason: ASSERT,
      error: 'nested check',
      gradingResult: { pass: false, score: 0.4, reason: 'nested check' },
    });
    expect(record.getStats()).toMatchObject({ successes: 0, failures: 2, errors: 0 });
    expect((await Eval.findById(record.id))?.prompts[1].metrics).toMatchObject({
      testFailCount: 1,
      score: 0.4,
      assertPassCount: both ? 2 : 1,
      assertFailCount: 2, // The set and its child both failed.
    });
    await resume(record);
    expect(grader.callApi).toHaveBeenCalledTimes(2);
    expect(target.callApi).toHaveBeenCalledTimes(2);
  },
);

it.each([0, false])('preserves native %s in the select-best grader prompt', async (output) => {
  const { grader, target, test, start } = comparison();
  target.callApi.mockImplementation(async (prompt) => ({
    output: prompt === 'first' ? output : 'reference',
  }));
  test.assert!.unshift({ type: 'javascript', value: 'true' });
  const fragment = '<Text index="0">\n' + output + '\n</Text>';
  grader.callApi.mockImplementation(async (prompt) => ({
    output: JSON.parse(prompt)[0].content.includes(fragment) ? '0' : '1',
  }));
  const results = await rows(await start());
  expect(results.find((r) => r.promptIdx === 0)).toMatchObject({
    response: { output },
    success: true,
  });
  expect(results.find((r) => r.promptIdx === 1)?.success).toBe(false);
});

it('renders templated comparison criteria with test vars before grading', async () => {
  const { grader, seenKeys, suite } = comparison();
  suite.tests![0].vars = { audience: 'children' };
  (suite.tests![0].assert![0] as Assertion).value =
    'Choose the response best suited for {{ audience }}';
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

  await evaluate(suite, record, { maxConcurrency: 1 });

  expect(grader.callApi).toHaveBeenCalledTimes(1);
  expect(seenKeys).toEqual([secret]);
  const gradingPrompt = vi.mocked(grader.callApi).mock.calls[0][0] as string;
  expect(gradingPrompt).toContain('Choose the response best suited for children');
  expect(gradingPrompt).not.toContain('{{ audience }}');

  const rows = await record.fetchResultsByTestIdx(0);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    const component = row.gradingResult?.componentResults?.[0];
    expect(component?.assertion?.value).toBe('Choose the response best suited for {{ audience }}');
    expect(component?.metadata?.renderedAssertionValue).toBe(
      'Choose the response best suited for children',
    );
  }
});

it('preserves literal Nunjucks delimiters in templated comparison criteria', async () => {
  const { grader, seenKeys, suite } = comparison();
  suite.tests![0].vars = { audience: 'children' };
  (suite.tests![0].assert![0] as Assertion).value =
    '{% raw %}Choose the response best suited for {{ audience }}{% endraw %}';
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

  await evaluate(suite, record, { maxConcurrency: 1 });

  expect(grader.callApi).toHaveBeenCalledTimes(1);
  expect(seenKeys).toEqual([secret]);
  const gradingPrompt = vi.mocked(grader.callApi).mock.calls[0][0] as string;
  expect(gradingPrompt).toContain('Choose the response best suited for {{ audience }}');
  expect(gradingPrompt).not.toContain('{% raw %}');
  expect(gradingPrompt).not.toContain('{% endraw %}');

  const rows = await record.fetchResultsByTestIdx(0);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    const component = row.gradingResult?.componentResults?.[0];
    expect(component?.assertion?.value).toBe(
      '{% raw %}Choose the response best suited for {{ audience }}{% endraw %}',
    );
    expect(component?.metadata?.renderedAssertionValue).toBe(
      'Choose the response best suited for {{ audience }}',
    );
  }
});
