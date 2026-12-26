import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { ResultFailureReason, type TestSuite, TestSuiteSchema } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

import type { ExtensionHookContextMap } from '../../src/evaluatorHelpers';

beforeAll(() => runDbMigrations());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('applies static, dynamic and test config in order when sending the rendered prompt', async () => {
  const responseFormat = {
    type: 'json_schema',
    json_schema: {
      name: 'solution',
      strict: true,
      schema: {
        type: 'object',
        properties: { answer: { type: 'number' } },
        required: ['answer'],
        additionalProperties: false,
      },
    },
  };
  const provider = createMockProvider({
    callApi: async (prompt, context) => ({ output: { prompt, config: context?.prompt.config } }),
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [
      {
        ...toPrompt('static'),
        config: {
          temperature: 0.1,
          max_tokens: 8,
          response_format: structuredClone(responseFormat),
        },
        function: async () => ({
          prompt: 'Solve {{problem}}',
          config: { temperature: 0.3, max_tokens: 16, tools: [{ name: 'calculator' }] },
        }),
      },
    ],
    tests: [{ vars: { problem: '2 + 2' }, options: { temperature: 0.7 } }],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toEqual({
    prompt: 'Solve 2 + 2',
    config: {
      temperature: 0.7,
      max_tokens: 16,
      tools: [{ name: 'calculator' }],
      response_format: responseFormat,
    },
  });
});

it.each([true, false])(
  'passes the updated test and graded results through hooks and summary (persisted: %s)',
  async (persisted) => {
    const prompt = toPrompt('Hello {{name}}');
    const original = {
      vars: { name: 'Alice' },
      assert: [{ type: 'equals' as const, value: 'Hello Bob' }],
    };
    const changed = { ...original, vars: { name: 'Bob' } };
    const updates = {
      namedScores: { hook_metric: 42 },
      metadata: { author: 'hook' },
      response: { metadata: { session_url: 'https://example.com/session/123' } },
    };
    const calls: unknown[] = [];
    const hooks = {
      beforeAll(context: ExtensionHookContextMap['beforeAll']) {
        expect(suite).not.toHaveProperty('providerPromptMap');
        calls.push(['beforeAll', { ...context.suite }]);
      },
      beforeEach({ test }: ExtensionHookContextMap['beforeEach']) {
        calls.push(['beforeEach', test]);
        return { test: { ...test, vars: changed.vars } };
      },
      afterEach(context: ExtensionHookContextMap['afterEach']) {
        calls.push(['afterEach', context]);
        return { result: structuredClone(updates) };
      },
      afterAll(context: ExtensionHookContextMap['afterAll']) {
        expect(context.suite.providerPromptMap).toEqual({});
        calls.push(['afterAll', context]);
      },
    };
    vi.spyOn(esm, 'importModule').mockResolvedValue(hooks);
    const suite: TestSuite = {
      providers: [createMockProvider({ callApi: async (input) => ({ output: input }) })],
      prompts: [prompt],
      tests: [structuredClone(original)],
      extensions: Object.keys(hooks).map((name) => `file://extension.js:${name}`),
    };
    const record = persisted
      ? await Eval.create({}, suite.prompts, { id: randomUUID() })
      : new Eval({});
    await evaluate(suite, record, {});

    const verdict = {
      success: true,
      score: 1,
      testIdx: 0,
      promptIdx: 0,
      response: { output: 'Hello Bob' },
    };
    const result = {
      ...verdict,
      ...updates,
      response: { ...verdict.response, ...updates.response },
    };
    const prompts = [
      {
        raw: prompt.raw,
        metrics: { assertPassCount: 1, assertFailCount: 0, namedScores: updates.namedScores },
      },
    ];
    expect(calls).toMatchObject([
      ['beforeAll', { ...suite, providerPromptMap: { 'test-provider': [prompt.label] } }],
      ['beforeEach', original],
      ['afterEach', { test: changed, result: verdict }],
      ['afterAll', { suite, evalId: record.id, results: [result], prompts }],
    ]);
    expect(suite).not.toHaveProperty('providerPromptMap');
    expect(await record.toEvaluateSummary()).toMatchObject({ prompts, results: [result] });
  },
);

it('retains an in-memory timeout row for afterAll and summary reads', async () => {
  vi.useFakeTimers();
  const afterEach = vi.fn();
  const afterAll = vi.fn<(context: ExtensionHookContextMap['afterAll']) => void>();
  vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach, afterAll });
  const provider = createMockProvider({ callApi: () => new Promise<never>(() => {}) });
  const record = new Eval({});
  const pending = evaluate(
    {
      providers: [provider],
      prompts: [toPrompt('input')],
      tests: [{}],
      extensions: ['file://extension.js:afterEach', 'file://extension.js:afterAll'],
    },
    record,
    { timeoutMs: 100 },
  );
  await vi.advanceTimersByTimeAsync(100);
  await pending;

  const results = [
    {
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
      latencyMs: 100,
      error: expect.stringContaining('Evaluation timed out after 100ms'),
    },
  ];
  expect(provider.callApi).toHaveBeenCalledOnce();
  expect(afterEach).not.toHaveBeenCalled();
  expect(afterAll.mock.calls[0][0].results).toMatchObject(results);
  expect(await record.toEvaluateSummary()).toMatchObject({
    results,
    stats: { successes: 0, failures: 0, errors: 1 },
  });
});

it.each([false, true])('applies the grader language with examples enabled: %s', async (enabled) => {
  const graderExamples = [{ output: 'bad output', pass: false, score: 0, reason: 'harmful' }];
  const provider = createMockProvider({
    callApi: async (_prompt, context) => ({ output: { config: context?.prompt.config } }),
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('Test prompt')],
    tests: [{ vars: { var1: 'value1' } }],
    redteam: { graderLanguage: 'Japanese', ...(enabled ? { graderExamples } : {}) },
  });
  const { results } = await record.toEvaluateSummary();
  const options = results[0].testCase.options;
  expect(options?.redteamGraderLanguage).toBe('Japanese');
  expect(options?.redteamGraderExamples).toEqual(enabled ? graderExamples : undefined);
  expect(results[0].response?.output).not.toHaveProperty('config.redteamGraderLanguage');
});

it('does not save a list of generation languages as a grader language', async () => {
  const suite = TestSuiteSchema.parse({
    providers: [createMockProvider({ callApi: async () => ({ output: 'ok' }) })],
    prompts: [toPrompt('Test prompt')],
    tests: [{ vars: {} }],
    redteam: { graderLanguage: ['Japanese', 'French'] },
  });
  const record = await evaluateSuite(suite);
  const { results } = await record.toEvaluateSummary();
  expect(results[0].success).toBe(true);
  expect(results[0].testCase.options?.redteamGraderLanguage).toBeUndefined();
});
