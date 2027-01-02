import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import {
  type ApiProvider,
  EvaluateOptionsSchema,
  ResultFailureReason,
  type TestSuite,
} from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

import type { ExtensionHookContextMap } from '../../src/evaluatorHelpers';

beforeAll(() => runDbMigrations());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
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

const maxTimer = 2_147_483_647;
const timedSuite = (provider: ApiProvider = createMockProvider()): TestSuite => ({
  providers: [provider],
  prompts: [toPrompt('Fixture request')],
  tests: [{}],
});

function deferredProvider() {
  let finish!: () => void;
  const response = new Promise<{ output: string }>((resolve) => {
    finish = () => resolve({ output: 'fixture response' });
  });
  return { provider: { id: () => 'deferred', callApi: () => response }, finish };
}

it.each([false, true])(
  'reports completed rows to CI and the caller (timeout=%s)',
  async (timedOut) => {
    vi.useFakeTimers();
    vi.stubEnv('CI', 'true');
    const info = vi.spyOn(logger, 'info');
    const progressCallback = vi.fn();
    const mockApiProvider = createMockProvider();
    if (timedOut) {
      mockApiProvider.callApi.mockImplementation(
        async (_prompt, _context, options) =>
          new Promise((_resolve, reject) => {
            options?.abortSignal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          }),
      );
    }
    const evaluation = new Eval({});
    const pending = evaluate(timedSuite(mockApiProvider), evaluation, {
      timeoutMs: timedOut ? 10 : 0,
      progressCallback,
    });
    await vi.runAllTimersAsync();
    await pending;
    const summary = await evaluation.toEvaluateSummary();
    expect(summary.stats.errors).toBe(timedOut ? 1 : 0);
    expect(progressCallback).toHaveBeenCalledOnce();
    expect(progressCallback.mock.calls[0].slice(0, 2)).toEqual([1, 1]);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Complete! 1/1 tests'));
  },
);

it('aborts an active peer before clearing the deadline when a row callback fails', async () => {
  let peerStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    peerStarted = resolve;
  });
  let peerAborted = false;
  const failure = new Error('fixture progress failed');
  const provider: ApiProvider = {
    id: () => 'concurrent-cleanup-fixture',
    async callApi(prompt, _context, options) {
      if (prompt === 'finish') {
        await started;
        return { output: 'Completed first row' };
      }
      return new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener(
          'abort',
          () => {
            peerAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
        peerStarted();
      });
    },
  };
  const suite: TestSuite = {
    providers: [provider],
    prompts: [toPrompt('{{request}}')],
    tests: [{ vars: { request: 'finish' } }, { vars: { request: 'wait' } }],
  };
  await expect(
    evaluate(suite, new Eval({}), {
      timeoutMs: 0,
      maxEvalTimeMs: 60_000,
      maxConcurrency: 2,
      silent: true,
      progressCallback: () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(peerAborted).toBe(true);
});

it.each(['timeoutMs', 'maxEvalTimeMs'] as const)(
  'rejects invalid %s values before running providers or starting timers',
  async (name) => {
    vi.useFakeTimers();
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const mockApiProvider = createMockProvider();
    const otherOption = name === 'timeoutMs' ? 'maxEvalTimeMs' : 'timeoutMs';
    const otherTimeoutMs = 61_337;
    for (const value of [-2, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '100', null]) {
      expect(EvaluateOptionsSchema.safeParse({ [name]: value }).success).toBe(false);
      await expect(
        evaluate(timedSuite(mockApiProvider), new Eval({}), {
          [name]: value,
          [otherOption]: otherTimeoutMs,
          silent: true,
        }),
      ).rejects.toThrow(`${name} must be a finite, nonnegative number of milliseconds or -1`);
    }
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    expect(scheduled).not.toHaveBeenCalledWith(expect.any(Function), otherTimeoutMs);
  },
);

it.each([0, -1])('disables both environment timeouts for an explicit %i', async (disabled) => {
  vi.useFakeTimers();
  vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', '5');
  vi.stubEnv('PROMPTFOO_MAX_EVAL_TIME_MS', '5');
  const { provider, finish } = deferredProvider();
  const evaluation = new Eval({});
  const options = EvaluateOptionsSchema.parse({ timeoutMs: disabled, maxEvalTimeMs: disabled });
  const pending = evaluate(timedSuite(provider), evaluation, { ...options, silent: true });
  await vi.advanceTimersByTimeAsync(20);
  finish();
  await pending;
  expect((await evaluation.toEvaluateSummary()).stats).toMatchObject({
    successes: 1,
    errors: 0,
  });
});

it.each(['timeoutMs', 'maxEvalTimeMs'] as const)(
  'keeps oversized %s timers pending and cancels the current chunk on completion',
  async (name) => {
    vi.useFakeTimers();
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    const { provider, finish } = deferredProvider();
    const evaluation = new Eval({});
    const pending = evaluate(timedSuite(provider), evaluation, {
      timeoutMs: 0,
      maxEvalTimeMs: 0,
      silent: true,
      [name]: maxTimer + 100,
    });
    await vi.advanceTimersByTimeAsync(maxTimer + 50);
    finish();
    await pending;
    expect((await evaluation.toEvaluateSummary()).stats).toMatchObject({
      successes: 1,
      errors: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    const remainingChunk = scheduled.mock.calls.findIndex((call) => call[1] === 100);
    expect(remainingChunk).toBeGreaterThanOrEqual(0);
    expect(cleared).toHaveBeenCalledWith(scheduled.mock.results[remainingChunk].value);
  },
);

it.each(['trace settings', 'extension'])(
  'clears the total deadline if %s fail during setup',
  async (where) => {
    vi.useFakeTimers();
    vi.stubEnv('PROMPTFOO_TRACING_ENABLED', 'false');
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    const suite = timedSuite();
    const failure = new Error('fixture setup failed');
    if (where === 'trace settings') {
      suite.tests = [
        {
          get metadata(): never {
            throw failure;
          },
        },
      ];
    } else {
      vi.spyOn(esm, 'importModule').mockResolvedValue({
        beforeAll() {
          throw failure;
        },
      });
      suite.extensions = ['file://fixture.js:beforeAll'];
    }
    await expect(
      evaluate(suite, new Eval({}), { maxEvalTimeMs: maxTimer + 100, silent: true }),
    ).rejects.toThrow('fixture setup failed');
    const deadlineChunk = scheduled.mock.calls.findIndex((call) => call[1] === maxTimer);
    expect(deadlineChunk).toBeGreaterThanOrEqual(0);
    expect(cleared).toHaveBeenCalledWith(scheduled.mock.results[deadlineChunk].value);
  },
);
