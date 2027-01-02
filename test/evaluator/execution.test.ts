import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { __resetPromptConversationCacheForTests, evaluate } from '../../src/evaluator';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import { EchoProvider } from '../../src/providers/echo';
import { callTargetProvider } from '../../src/redteam/providers/shared';
import { ProviderGroupedCallQueue } from '../../src/scheduler/providerCallQueue';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import {
  type ApiProvider,
  type EvaluateResult,
  type ProviderResponse,
  ResultFailureReason,
  type TestCase,
  type TestSuite,
} from '../../src/types/index';
import { createSarifLog } from '../../src/util/sarif';
import { sleepWithAbort } from '../../src/util/time';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createMockProvider } from '../factories/provider';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

beforeEach(() => {
  __resetPromptConversationCacheForTests();
});

function useEvaluationTimers() {
  // Cancellation unwinds provider promises through setImmediate; keep that real
  // while controlling the evaluation deadlines and target delays.
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

function singleStep(provider: ApiProvider): TestSuite {
  return { providers: [provider], prompts: [toPrompt('Test prompt')], tests: [{}] };
}

beforeAll(() => runDbMigrations());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  cliState.resume = false;
});

describe('evaluator execution control', () => {
  it.each([
    { name: 'no delay', ms: 0 },
    { name: 'provider delay', delay: 100, ms: 100 },
    { name: 'cache hit', delay: 100, cached: true, ms: 0 },
    { name: 'Echo provider delay', echo: true, delay: 100, ms: 100 },
    { name: 'Echo evaluation delay', echo: true, evalDelay: 125, ms: 125 },
  ])('completes in $ms milliseconds with $name', async ({ delay, evalDelay, cached, echo, ms }) => {
    const provider = echo
      ? new EchoProvider({ delay })
      : {
          id: () => 'target',
          delay,
          callApi: async () => ({ output: 'Test prompt', cached }),
        };
    useEvaluationTimers();
    const start = Date.now();
    const record = new Eval({});
    const pending = evaluate(singleStep(provider), record, { delay: evalDelay }).then(
      () => Date.now() - start,
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.runAllTimersAsync();
    expect(await pending).toBe(ms);
    expect(record.results).toMatchObject([{ success: true, response: { output: 'Test prompt' } }]);
  });

  it('keeps generated media inline when an evaluation has no persisted row', async () => {
    const data = Buffer.alloc(2048, 1).toString('base64');
    const response = {
      output: 'Generated speech',
      audio: { data, format: 'wav' },
    };
    const provider = createMockProvider({ response });
    const record = new Eval({});
    await evaluate(singleStep(provider), record, {});
    expect(record.persisted).toBe(false);
    expect(record.results).toMatchObject([{ success: true, response }]);
    expect(record.results[0].response?.audio?.blobRef).toBeUndefined();
  });

  it('keeps raw SVG text available to llm-rubric judges while indexing media metadata', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const provider = createMockProvider({ response: { output: svg } });
    const judge = createMockProvider({
      id: 'judge',
      response: { output: '{"pass":true,"score":1,"reason":"SVG"}' },
    });
    const record = await evaluateSuite({
      ...singleStep(provider),
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Output should be SVG', provider: judge }] }],
    });
    const results = await record.getResults();
    expect(judge.callApi).toHaveBeenCalledOnce();
    const messages = JSON.parse(judge.callApi.mock.calls[0][0]);
    expect(messages.at(-1).content).toContain(svg);
    expect(messages.at(-1).content).not.toContain('promptfoo://blob/');
    expect(results[0].response).toMatchObject({
      output: svg,
      metadata: { blobUris: [expect.stringMatching(/^promptfoo:\/\/blob\/[a-f0-9]{64}$/)] },
    });
  });

  it.each([
    {
      name: 'malformed history template',
      raw: '{{ question }}',
      malformed: '{{ _conversation[0].output }} {% if %}',
      peak: 1,
    },
    {
      name: 'history substring',
      raw: 'Summarize pre_conversation_context for {{ question }}',
      peak: 2,
    },
    {
      name: 'nested history reference',
      raw: '{{ {"history": _conversation}["history"][0].output }} {{ question }}',
      peak: 1,
    },
    {
      name: 'similar name in a prompt function',
      raw: '({ vars }) => vars.pre_conversation_context',
      callable: async () => 'ok',
      peak: 2,
    },
    {
      name: 'similar non-ASCII name in a prompt function',
      raw: '({ vars }) => vars.café_conversation',
      callable: async () => 'ok',
      peak: 2,
    },
    {
      name: 'a conversation template that no test selects',
      raw: '{{ question }}',
      unselected: '{{ _conversation | length }}',
      peak: 1,
    },
    { name: 'persistent browser session', raw: '{{ question }}', persistSession: true, peak: 1 },
    { name: 'independent browser sessions', raw: '{{ question }}', persistSession: false, peak: 2 },
  ])(
    'limits concurrent target calls to $peak for $name',
    async ({ raw, callable, persistSession, malformed, unselected, peak }) => {
      useEvaluationTimers();
      const release = createDeferred<void>();
      const provider = {
        id: () => (persistSession === undefined ? 'target' : 'browser-provider'),
        config: { persistSession },
        callApi: vi.fn(async () => {
          await release.promise;
          return { output: 'ok' };
        }),
      };
      const suite = {
        providers: [provider],
        prompts: [
          ...(malformed ? [toPrompt(malformed)] : []),
          ...(unselected ? [toPrompt(unselected)] : []),
          { ...toPrompt(raw), function: callable },
        ],
        tests: ['first', 'second'].map((question) => ({
          vars: { question },
          ...(unselected && { prompts: [raw] }),
        })),
      };
      const pending = evaluate(suite, new Eval({}), { maxConcurrency: 2 });
      await vi.advanceTimersByTimeAsync(0);
      const inFlight = provider.callApi.mock.calls.length;
      release.resolve();
      await pending;
      expect(provider.callApi).toHaveBeenCalledTimes(2);
      expect(inFlight).toBe(peak);
    },
  );

  it('persists configured variable order when concurrent rows complete out of order', async () => {
    const secondSaved = createDeferred<void>();
    const provider: ApiProvider = {
      id: () => 'target',
      callApi: async (_prompt, context) => {
        if (context?.vars.zebra) {
          await secondSaved.promise;
        }
        return { output: 'ok' };
      },
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Static prompt')],
      tests: [{ vars: { zebra: 'first' } }, { vars: { apple: 'second' } }],
    };
    const completed: number[] = [];
    const evalRecord = await evaluateSuite(testSuite, {
      maxConcurrency: 2,
      progressCallback: (_count, _total, index) => {
        completed.push(index);
        secondSaved.resolve();
      },
    });
    expect(completed).toEqual([1, 0]);
    expect(evalRecord.vars).toEqual(['zebra', 'apple']);
    const saved = (await Eval.findById(evalRecord.id))!;
    const table = await saved.getTablePage({});
    expect(table.head.vars).toEqual(['zebra', 'apple']);
    expect(table.body.map((row) => row.vars)).toEqual([
      ['first', ''],
      ['', 'second'],
    ]);
  });

  it.each([true, false])(
    'persists live prompt metrics, throttles rapid writes, and saves the final count (serial: %s)',
    async (runSerially) => {
      const prompts = [toPrompt('Test prompt')];
      const record = await Eval.create({}, prompts);
      const readCount = async () =>
        (await Eval.findById(record.id))?.prompts[0].metrics?.testPassCount;
      const liveCounts: (number | undefined)[] = [];
      const provider = {
        id: () => 'target',
        callApi: async () => {
          liveCounts.push(await readCount());
          return { output: 'ok' };
        },
      };
      const tests = Array.from({ length: 3 }, () =>
        runSerially ? { options: { runSerially } } : {},
      );
      const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
      try {
        await evaluate({ providers: [provider], prompts, tests }, record, {
          maxConcurrency: 1,
          timeoutMs: runSerially ? 10_000 : undefined,
        });
        expect(liveCounts.slice(1)).toEqual([1, 1]);
        expect(await readCount()).toBe(3);
      } finally {
        now.mockRestore();
      }
    },
  );

  it('records the failed save with bounded diagnostics and keeps private values out of the log', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const provider = createMockProvider({
      id: 'target',
      response: {
        output: 'a'.repeat(500) + 'private-tail',
        cached: false,
        cost: 0.01,
        tokenUsage: { total: 12 },
        metadata: { model: 'private-model', region: 'private-region' },
      },
    });
    provider.label = 'assistant';
    const testSuite = {
      ...singleStep(provider),
      tests: [{ description: 'case', vars: { input: 'private-input', circular } }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts);
    const error = new Error('save failed');
    const save = vi.spyOn(evalRecord, 'addResult').mockRejectedValue(error);
    const log = vi.spyOn(logger, 'error');
    try {
      await evaluate(testSuite, evalRecord, {});
      const failure = log.mock.calls.find(
        ([message]) => message === '[Evaluator] Error saving result',
      );
      expect(failure?.[1]).toMatchObject({
        error,
        resultSummary: {
          testIdx: 0,
          promptIdx: 0,
          success: true,
          score: 1,
          provider: { id: 'target', label: 'assistant' },
          response: {
            output: 'a'.repeat(500) + '...[truncated]',
            cached: false,
            cost: 0.01,
            tokenUsage: { total: 12 },
            metadata: { keys: ['model', 'region'], keyCount: 2 },
          },
          testCase: { description: 'case', vars: ['input', 'circular'] },
        },
      });
      expect(JSON.stringify(failure)).not.toContain('private-');
      expect(evalRecord.resultPersistenceFailed).toBe(true);
      expect(evalRecord.hasResultPersistenceFailure({ promptIdx: 0, testIdx: 0 })).toBe(true);
    } finally {
      save.mockRestore();
      log.mockRestore();
    }
  });

  it.each(['interrupted', 'target unavailable'])(
    'keeps the missing result marker after an early exit (%s)',
    async (exit) => {
      const controller = new AbortController();
      const provider = createMockProvider({ response: { output: 'answer' } });
      provider.callApi.mockImplementation(async () => {
        if (exit === 'interrupted') {
          controller.abort();
          return { output: 'answer' };
        }
        return { error: 'Forbidden', metadata: { http: { status: 403, statusText: 'Forbidden' } } };
      });
      const suite = { ...singleStep(provider), tests: [{}, {}] };
      const record = await Eval.create({}, suite.prompts);
      vi.spyOn(record, 'addResult').mockRejectedValue(new Error('save failed'));
      const finalSave = vi.spyOn(record, 'save');
      onTestFinished(() => {
        vi.restoreAllMocks();
      });

      await evaluate(suite, record, { abortSignal: controller.signal, maxConcurrency: 1 });

      expect(provider.callApi).toHaveBeenCalledTimes(1);
      // One save marks the run as started, and one records its result.
      expect(finalSave).toHaveBeenCalledTimes(2);
      expect(record.hasIncompleteResults).toBe(true);
      expect((await Eval.findById(record.id))?.hasIncompleteResults).toBe(true);
    },
  );

  it.each([
    ['interrupted', true],
    ['interrupted', false],
    ['target unavailable', true],
    ['target unavailable', false],
  ])(
    'rejects SARIF for unexecuted tests until a resume (%s, persisted: %s)',
    async (exit, persisted) => {
      const controller = new AbortController();
      const provider = createMockProvider({ response: { output: 'answer' } });
      provider.callApi.mockImplementationOnce(async () => {
        if (exit === 'interrupted') {
          controller.abort();
          return { output: 'answer' };
        }
        return { error: 'Forbidden', metadata: { http: { status: 403, statusText: 'Forbidden' } } };
      });
      const suite = { ...singleStep(provider), tests: [{}, {}] };
      const record = persisted ? await Eval.create({}, suite.prompts) : new Eval({});
      await evaluate(suite, record, { abortSignal: controller.signal, maxConcurrency: 1 });

      expect(provider.callApi).toHaveBeenCalledTimes(1);
      expect(record.resultPersistenceFailed).toBe(false);
      await expect(createSarifLog(record)).rejects.toThrow(/incomplete/i);
      if (!persisted) {
        return;
      }
      const reopened = (await Eval.findById(record.id))!;
      await expect(createSarifLog(reopened)).rejects.toThrow(/incomplete/i);

      cliState.resume = true;
      await evaluate(suite, reopened, { maxConcurrency: 1 });
      expect(provider.callApi).toHaveBeenCalledTimes(2);
      expect(reopened.hasIncompleteResults).toBe(false);
      expect((await Eval.findById(record.id))?.hasIncompleteResults).toBe(false);
    },
  );

  it.each([false, true])(
    'rejects SARIF for a run that was killed after it saved some rows (resume: %s)',
    async (resume) => {
      const provider = createMockProvider({ response: { output: 'answer' } });
      const suite = { ...singleStep(provider), tests: [{}, {}] };
      const record = await Eval.create({}, suite.prompts);
      cliState.resume = resume;
      const reopen = async () => (await Eval.findById(record.id))!;
      provider.callApi.mockImplementation(async () => {
        // A killed process leaves the database as it is at this point.
        const killed = await reopen();
        expect(await killed.getResults()).toHaveLength(provider.callApi.mock.calls.length - 1);
        await expect(createSarifLog(killed)).rejects.toThrow(/incomplete/i);
        return { output: 'answer' };
      });
      const { results } = await (
        await evaluate(suite, record, { maxConcurrency: 1 })
      ).toEvaluateSummary();

      expect(results).toMatchObject([{ success: true }, { success: true }]);
      expect((await createSarifLog(await reopen())).runs[0].results).toEqual([]);
    },
  );

  it('writes SARIF when the last planned row stops the run', async () => {
    const provider = createMockProvider({
      response: {
        error: 'Forbidden',
        metadata: { http: { status: 403, statusText: 'Forbidden' } },
      },
    });
    const record = await Eval.create({}, [toPrompt('Test prompt')]);
    await evaluate(singleStep(provider), record, {});
    const { results } = (await createSarifLog(record)).runs[0];
    expect(results).toMatchObject([{ ruleId: 'promptfoo/eval-error' }]);
  });

  it('clears the missing result marker only after a resume saves every row', async () => {
    const provider = createMockProvider({ response: { output: 'answer' } });
    const suite = { ...singleStep(provider), tests: [{}, {}, {}] };
    const record = await Eval.create({}, suite.prompts);
    const save = vi.spyOn(EvalResult, 'createFromEvaluateResult');
    save.mockRejectedValueOnce(new Error('save failed'));
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect((await Eval.findById(record.id))?.hasIncompleteResults).toBe(true);

    async function resume() {
      const reopened = (await Eval.findById(record.id))!;
      cliState.resume = true;
      await evaluate(suite, reopened, { maxConcurrency: 1 });
      return (await Eval.findById(record.id))!;
    }
    save.mockRejectedValueOnce(new Error('save failed again'));
    expect((await resume()).hasIncompleteResults).toBe(true);

    // An unrelated save cannot certify the rows, and a stale record cannot undo the repair.
    const stale = (await Eval.findById(record.id))!;
    await stale.save();
    expect((await Eval.findById(record.id))?.hasIncompleteResults).toBe(true);
    const repaired = await resume();
    expect(repaired.hasIncompleteResults).toBe(false);
    expect((await createSarifLog(repaired)).runs[0].results).toEqual([]);
    await stale.save();
    expect((await Eval.findById(record.id))?.hasIncompleteResults).toBe(false);
  });

  it('counts a provider error with partial output as an error and gives it no credit', async () => {
    const provider = createMockProvider({
      response: {
        output: 'Some output',
        error: 'API error occurred',
        tokenUsage: { total: 5, prompt: 5, completion: 0, cached: 0, numRequests: 1 },
      },
    });
    const record = await evaluateSuite({ ...singleStep(provider), tests: [] });
    expect(await record.toEvaluateSummary()).toMatchObject({
      stats: { successes: 0, errors: 1, failures: 0 },
      results: [
        {
          error: 'API error occurred',
          failureReason: ResultFailureReason.ERROR,
          success: false,
          score: 0,
        },
      ],
    });
    expect(provider.callApi).toHaveBeenCalledOnce();
  });

  it('preserves cost, tokenUsage, and metadata when provider returns error response', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-error-metrics'),
      callApi: vi.fn().mockResolvedValue({
        error: 'error_max_turns',
        cost: 0.05,
        tokenUsage: { total: 100, prompt: 80, completion: 20, cached: 0, numRequests: 1 },
        metadata: { numTurns: 5, toolCalls: ['search', 'read'] },
        raw: '{"subtype":"error_max_turns"}',
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [],
    };

    const evalRecord = await evaluateSuite(testSuite);
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary).toEqual(
      expect.objectContaining({
        results: expect.arrayContaining([
          expect.objectContaining({
            error: 'error_max_turns',
            cost: 0.05,
            metadata: expect.objectContaining({
              numTurns: 5,
              toolCalls: ['search', 'read'],
            }),
            response: expect.objectContaining({
              error: 'error_max_turns',
              cost: 0.05,
              tokenUsage: expect.objectContaining({ total: 100, prompt: 80, completion: 20 }),
              raw: '{"subtype":"error_max_turns"}',
            }),
          }),
        ]),
      }),
    );
  });

  it('preserves response metrics when post-provider processing throws', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-transform-error-metrics'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Untransformed provider output',
        raw: 'Sensitive raw provider response',
        cached: true,
        cost: 0.05,
        latencyMs: 321,
        sessionId: 'provider-response-session',
        tokenUsage: { total: 100, prompt: 80, completion: 20, cached: 7, numRequests: 1 },
        metadata: {
          numTurns: 5,
          sessionId: 'provider-session',
          tags: ['provider-tag'],
        },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          metadata: {
            numTurns: 1,
            sessionId: 'test-session',
            tags: ['test-tag'],
          },
          options: {
            transform: '(() => { throw new Error("transform failed"); })()',
          },
        },
      ],
    };

    // A cached response reports its whole total as cached, so `cached` is 100, not the 7 above.
    const expectedUsage = expect.objectContaining({
      total: 100,
      prompt: 80,
      completion: 20,
      cached: 100,
      numRequests: 1,
    });
    const evalRecord = await evaluateSuite(testSuite);
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats).toEqual(
      expect.objectContaining({
        successes: 0,
        failures: 0,
        errors: 1,
        tokenUsage: expectedUsage,
      }),
    );
    const result = summary.results[0];
    expect(result).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('transform failed'),
        success: false,
        failureReason: ResultFailureReason.ERROR,
        score: 0,
        namedScores: {},
        latencyMs: 321,
        cost: 0.05,
        tokenUsage: expectedUsage,
        metadata: expect.objectContaining({
          numTurns: 1,
          sessionId: 'test-session',
          tags: ['test-tag'],
          errorContext: expect.objectContaining({
            providerId: 'test-provider-transform-error-metrics',
          }),
        }),
        response: expect.objectContaining({
          cached: true,
          cost: 0.05,
          // A cache hit incurs nothing, even though it reports what the call cost.
          incurredCost: 0,
          latencyMs: 321,
          sessionId: 'provider-response-session',
          tokenUsage: expectedUsage,
        }),
      }),
    );
    expect(result.response).not.toHaveProperty('output');
    expect(result.response).not.toHaveProperty('raw');
    expect(result.response).not.toHaveProperty('metadata');
    expect(evalRecord.prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metrics: expect.objectContaining({
            testPassCount: 0,
            testFailCount: 0,
            testErrorCount: 1,
            totalLatencyMs: 321,
            cost: 0.05,
            incurredCost: 0,
            tokenUsage: expectedUsage,
          }),
        }),
      ]),
    );
  });

  it('aborts a hanging step and records one timeout even if its provider later settles', async () => {
    useEvaluationTimers();
    const response = createDeferred<ProviderResponse>();
    const provider = {
      id: () => 'slow-provider',
      callApi: vi.fn<ApiProvider['callApi']>(() => response.promise),
      cleanup: vi.fn(),
    };
    const record = new Eval({});
    const pending = evaluate(singleStep(provider), record, { timeoutMs: 50 });
    try {
      await vi.advanceTimersByTimeAsync(49);
      const signal = provider.callApi.mock.calls[0][2]?.abortSignal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(signal?.aborted).toBe(true);
      expect(provider.cleanup).not.toHaveBeenCalled();
      const timeout = {
        error: expect.stringContaining('Evaluation timed out after 50ms'),
        success: false,
        failureReason: ResultFailureReason.ERROR,
      };
      expect(record.results).toMatchObject([timeout]);
      response.resolve({ output: 'late response' });
      await vi.advanceTimersByTimeAsync(0);
      expect(record.results).toMatchObject([timeout]);
    } finally {
      response.resolve({ output: 'late response' });
    }
  });

  it.each([
    'none',
    'nested',
    'test transform',
    'postprocess',
    'provider transform',
    'extension',
    'late',
  ])('handles timeout rows (%s)', async (mode) => {
    useEvaluationTimers();

    const providerStarted = createDeferred<void>();
    const record = new Eval({});
    const addResult = vi.spyOn(record, 'addResult');

    const hangingProvider: ApiProvider = {
      id: () => 'hanging-provider',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (_prompt, context, options) => {
          if (mode === 'late') {
            await callTargetProvider(
              {
                id: () => 'late-fixture',
                callApi: async () =>
                  new Promise((resolve) => {
                    options?.abortSignal?.addEventListener(
                      'abort',
                      () => resolve({ output: 'Response delivered on abort' }),
                      { once: true },
                    );
                    providerStarted.resolve();
                  }),
              },
              'late',
              context,
              options,
            );
          } else if (mode !== 'none') {
            const target = {
              id: () => 'fixture',
              callApi: async (prompt: string) => ({
                output: prompt === 'first' ? 'one' : 'two',
                video: { id: 'sample-frame' },
                cost: 0.25,
                tokenUsage: { total: 5, numRequests: 1 },
                metadata: { privateContext: 'PRIVATE_FIXTURE' },
              }),
            };
            await callTargetProvider(target, 'first');
            await callTargetProvider(target, 'second');
          }
          return new Promise(() => {
            providerStarted.resolve();
            // Intentionally never resolves; timeout handling must still emit a row.
          });
        }),
      cleanup: vi.fn(),
    };

    const suite = singleStep(hangingProvider);
    // Anything able to rewrite a completed row's output keeps raw output off the timeout row.
    const redacted = !['none', 'nested', 'late'].includes(mode);
    if (mode === 'test transform') {
      suite.tests = [{ options: { transform: '"public"' } }];
    } else if (mode === 'postprocess') {
      suite.tests = [{ options: { postprocess: '"public"' } }];
    } else if (mode === 'provider transform') {
      hangingProvider.transform = '"public"';
    } else if (mode === 'extension') {
      vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach: () => undefined });
      suite.extensions = ['file://extension.js:afterEach'];
    }
    const evalPromise = evaluate(suite, record, { timeoutMs: 50 });
    await providerStarted.promise;
    await vi.advanceTimersByTimeAsync(50);
    await evalPromise;

    expect(addResult).toHaveBeenCalledOnce();
    const [row] = addResult.mock.calls[0];
    expect(row).toMatchObject({
      error: expect.stringContaining('Evaluation timed out after 50ms'),
      success: false,
      failureReason: ResultFailureReason.ERROR,
    });
    if (mode === 'none' || mode === 'late') {
      expect(row.response).toBeUndefined();
    } else {
      expect(row).toMatchObject({
        cost: 0.5,
        tokenUsage: { total: 10, numRequests: 2 },
        response: {
          metadata: { interruptedStrategy: true, completedTargetCount: 2 },
        },
      });
      expect(row.response?.output).toBe(redacted ? undefined : 'two');
      expect(row.response?.video?.id).toBe(redacted ? undefined : 'sample-frame');
      expect(JSON.stringify(row)).not.toContain('PRIVATE_FIXTURE');
    }
    expect(hangingProvider.cleanup).not.toHaveBeenCalled();
  });

  it('keeps a timed-out output out of select-best', async () => {
    useEvaluationTimers();
    const gradingStarted = createDeferred<void>();
    // Prefers the second column whenever its output is offered.
    const judge = createMockProvider({
      id: 'judge',
      callApi: async (prompt) => ({ output: prompt.includes('answer second') ? '1' : '0' }),
    });
    const record = new Eval({});
    const pending = evaluate(
      {
        providers: [
          { id: () => 'target', callApi: async (prompt) => ({ output: `answer ${prompt}` }) },
        ],
        prompts: [toPrompt('first'), toPrompt('second')],
        tests: [
          {
            assert: [
              {
                type: 'javascript',
                // The second column never finishes grading, so it times out after its target call.
                value: (output) =>
                  output === 'answer first' || new Promise<boolean>(() => gradingStarted.resolve()),
              },
              { type: 'select-best', value: 'best answer', provider: judge },
            ],
          },
        ],
      },
      record,
      { maxConcurrency: 1, timeoutMs: 50 },
    );
    await gradingStarted.promise;
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    const [first, second] = [...record.results].sort((a, b) => a.promptIdx - b.promptIdx);
    expect(first).toMatchObject({ success: true, response: { output: 'answer first' } });
    expect(second).toMatchObject({
      error: expect.stringContaining('Evaluation timed out after 50ms'),
      failureReason: ResultFailureReason.ERROR,
    });
    expect(second.response?.output).toBeUndefined();
    expect(judge.callApi).toHaveBeenCalledOnce();
  });

  it.each(['retry', 'nested retry', 'grading'] as const)(
    'retains completed attempt accounting when a timeout interrupts %s',
    async (phase) => {
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
      const waitForTimeout = (signal?: AbortSignal) =>
        new Promise<ProviderResponse>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      const firstResponse = {
        output: 'First target',
        cost: 0.25,
        tokenUsage: { total: 5, numRequests: 1 },
      };
      const target: ApiProvider = {
        id: () => 'retry-accounting-target',
        callApi: async (prompt) =>
          prompt === 'first'
            ? firstResponse
            : {
                output: 'Cached target',
                cached: true,
                cost: 0.5,
                tokenUsage: { total: 10, numRequests: 1 },
              },
      };
      const provider: ApiProvider = {
        // Use the same scheduler pool so the outer call owns the retry.
        id: target.id,
        config: { maxRetries: 1 },
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementationOnce(async () => ({
            ...(phase === 'nested retry'
              ? await callTargetProvider(target, 'first')
              : firstResponse),
            error: 'Target temporarily unavailable',
            metadata: {
              retryableErrorKind: 'transient_availability',
              headers: { 'retry-after-ms': '0' },
            },
          }))
          .mockImplementationOnce(async (_prompt, _context, options) => {
            if (phase === 'nested retry') {
              await callTargetProvider(target, 'second');
            }
            return phase === 'grading'
              ? { output: 'Final output', cost: 0.75, tokenUsage: { total: 15, numRequests: 1 } }
              : waitForTimeout(options?.abortSignal);
          }),
      };
      const judge: ApiProvider = {
        id: () => 'retry-accounting-judge',
        callApi: vi.fn((_prompt, _context, options) => waitForTimeout(options?.abortSignal)),
      };
      const suite: TestSuite = {
        ...singleStep(provider),
        tests: [{ assert: [{ type: 'llm-rubric', value: 'Judge output', provider: judge }] }],
      };
      const evalRecord = await Eval.create({}, suite.prompts);
      useEvaluationTimers();

      try {
        const pending = evaluate(suite, evalRecord, { maxConcurrency: 1, timeoutMs: 50 });
        await vi.advanceTimersByTimeAsync(50);
        await pending;
        const summary = await evalRecord.toEvaluateSummary();
        const rows = summary.results;
        const expected = {
          retry: { cost: 0.25, total: 5, requests: 1, output: 'First target' },
          'nested retry': { cost: 0.75, total: 15, requests: 2, output: 'Cached target' },
          grading: { cost: 1, total: 20, requests: 2, output: 'Final output' },
        }[phase];
        expect(provider.callApi).toHaveBeenCalledTimes(2);
        expect(judge.callApi).toHaveBeenCalledTimes(phase === 'grading' ? 1 : 0);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          failureReason: ResultFailureReason.ERROR,
          cost: expected.cost,
          response: { output: expected.output },
          tokenUsage: { total: expected.total, numRequests: expected.requests },
        });
        expect(rows[0].gradingResult).toBeFalsy();
        expect(summary.stats).toMatchObject({
          errors: 1,
          tokenUsage: { total: expected.total, numRequests: expected.requests },
        });
        expect(summary).toMatchObject({
          prompts: [
            {
              metrics: {
                cost: expected.cost,
                testErrorCount: 1,
                tokenUsage: { total: expected.total, numRequests: expected.requests },
              },
            },
          ],
        });
        if (phase === 'nested retry') {
          expect(rows[0]).toMatchObject({
            incurredCost: 0.25,
            tokenUsage: { incurredTokenUsage: { total: 5, numRequests: 1 } },
            response: { metadata: { interruptedStrategy: true, completedTargetCount: 2 } },
          });
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['caller', 'max duration'] as const)(
    'aborts the in-flight target on %s cancellation',
    async (cause) => {
      useEvaluationTimers();
      const controller = new AbortController();
      const provider = {
        id: () => 'slow-provider',
        callApi: vi.fn<ApiProvider['callApi']>(
          (_prompt, _context, options) =>
            new Promise((_resolve, reject) => {
              options?.abortSignal?.addEventListener(
                'abort',
                () => reject(new Error('target aborted')),
                { once: true },
              );
            }),
        ),
      };
      const options =
        cause === 'caller'
          ? { abortSignal: controller.signal, timeoutMs: 1000 }
          : { maxEvalTimeMs: 100 };
      const record = new Eval({});
      const pending = evaluate(singleStep(provider), record, options);
      await vi.advanceTimersByTimeAsync(99);
      const signal = provider.callApi.mock.calls[0][2]?.abortSignal;
      expect(signal?.aborted).toBe(false);
      if (cause === 'caller') {
        controller.abort();
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await pending;
      expect(record.results).toMatchObject([
        {
          error: expect.stringContaining('target aborted'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        },
      ]);
    },
  );

  it('appends resumed results to an existing JSONL output file', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const output = path.join(dir, 'results.jsonl');
    writeFileSync(output, `${JSON.stringify({ response: { output: 'previous' } })}\n`);
    const provider = createMockProvider({ response: { output: 'new' } });
    const suite = singleStep(provider);
    const record = await Eval.create({ outputPath: output }, suite.prompts);
    cliState.resume = true;
    await evaluate(suite, record, {});
    const rows = readFileSync(output, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
    expect(rows).toMatchObject([
      { response: { output: 'previous' } },
      { response: { output: 'new' } },
    ]);
  });

  it('keeps a grade that completes after the eval is paused', async () => {
    const controller = new AbortController();
    const provider = createMockProvider();
    const judge = createMockProvider({
      id: 'judge',
      callApi: async () => {
        controller.abort();
        return { output: '{"pass":true,"score":0.65,"reason":"late grade"}' };
      },
    });
    const suite: TestSuite = {
      ...singleStep(provider),
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Judge output', provider: judge }] }],
    };
    const record = await evaluateSuite(suite, {
      maxConcurrency: 1,
      abortSignal: controller.signal,
    });
    const { results } = await resume(suite, record);
    expect(judge.callApi).toHaveBeenCalledOnce();
    expect(results).toMatchObject([{ success: true, score: 0.65 }]);
  });

  const prompts = [toPrompt('first {{topic}}'), toPrompt('second {{topic}}')];

  function choose(topic: string, judge?: ApiProvider): TestCase {
    return {
      vars: { topic },
      options: { rubricPrompt: '{{ outputs | dump }}' },
      assert: [
        { type: 'contains', value: topic, metric: 'target-output' },
        { type: 'select-best', value: 'Choose a winner', provider: judge },
      ],
    };
  }

  const highest: TestCase = {
    vars: { topic: 'scored' },
    assert: [
      { type: 'contains', value: 'scored', metric: 'target-output' },
      { type: 'contains', value: 'first' },
      { type: 'max-score' },
    ],
  };

  async function vote(input: string) {
    const answers: string[] = JSON.parse(input);
    return { output: String(answers.findIndex((answer) => answer.startsWith('second '))) };
  }

  function comparisonProviders() {
    const target = createMockProvider({ callApi: async (output) => ({ output }) });
    const judge = createMockProvider({ id: 'judge', callApi: vote });
    return { target, judge };
  }

  async function readSummary(record: Eval) {
    const saved = (await Eval.findById(record.id))!;
    return saved.toEvaluateSummary();
  }

  async function resume(suite: TestSuite, record: Eval) {
    cliState.resume = true;
    const saved = (await Eval.findById(record.id))!;
    await evaluate(suite, saved, { maxConcurrency: 2 });
    return readSummary(saved);
  }

  function expectWinners(results: EvaluateResult[], winners: string[]) {
    expect(results).toHaveLength(2 * winners.length);
    expect(
      results
        .filter((row) => row.success)
        .map((row) => row.response?.output)
        .sort(),
    ).toEqual(winners);
    for (const row of results) {
      expect(row.failureReason).not.toBe(ResultFailureReason.ERROR);
      const comparison = row.gradingResult?.componentResults?.filter((component) =>
        ['select-best', 'max-score'].includes(component.assertion?.type ?? ''),
      );
      expect(comparison).toMatchObject([
        { assertion: { type: row.vars.topic === 'scored' ? 'max-score' : 'select-best' } },
      ]);
      expect(row.namedScores['target-output']).toBe(1);
      expect(row.metadata?.__promptfoo?.comparisonError).toBeUndefined();
    }
  }

  it('keeps finished comparisons and failed targets when resuming twice', async () => {
    const { target, judge } = comparisonProviders();
    target.callApi.mockImplementation(async (prompt) =>
      prompt === 'broken'
        ? { error: 'Target failed' }
        : { output: prompt, tokenUsage: { total: 3, prompt: 1, completion: 2 } },
    );
    const suite = {
      providers: [target],
      prompts: [...prompts, toPrompt('broken')],
      tests: [choose('compared', judge), highest],
    };
    const record = await evaluateSuite(suite, { maxConcurrency: 2 });
    const before = await readSummary(record);
    expect(before.stats).toMatchObject({
      successes: 2,
      failures: 2,
      errors: 2,
      tokenUsage: { total: 12 },
    });
    await resume(suite, record);
    const after = await resume(suite, record);
    expect(after.stats).toMatchObject({
      successes: 2,
      failures: 2,
      errors: 2,
      tokenUsage: before.stats.tokenUsage,
    });
    expect(target.callApi).toHaveBeenCalledTimes(6);
    expect(judge.callApi).toHaveBeenCalledOnce();
    const errors = after.results.filter((row) => row.failureReason === ResultFailureReason.ERROR);
    expect(errors.map((row) => row.error)).toEqual(['Target failed', 'Target failed']);
    expectWinners(
      after.results.filter((row) => row.failureReason !== ResultFailureReason.ERROR),
      ['first scored', 'second compared'],
    );
  });

  it.each(['caller', 'deadline'])(
    'regrades only unfinished comparisons after %s cancellation',
    async (cause) => {
      const { target, judge } = comparisonProviders();
      const controller = new AbortController();
      const delayed = createDeferred<ProviderResponse>();
      const started = createDeferred<AbortSignal | undefined>();
      judge.callApi
        .mockImplementationOnce(vote)
        .mockImplementationOnce((_prompt, _context, options) => {
          started.resolve(options?.abortSignal);
          return delayed.promise;
        });
      const defaults = await import('../../src/providers/defaults');
      const providers = await defaults.getDefaultProviders();
      const lookup = vi.spyOn(defaults, 'getDefaultProviders').mockResolvedValue({
        ...providers,
        gradingProvider: judge,
      });
      onTestFinished(() => {
        lookup.mockRestore();
      });
      const tests = ['finished', 'interrupted', 'queued'].map((topic) => choose(topic));
      const suite = { providers: [target], prompts, tests: [...tests, highest] };
      const record = await Eval.create({}, prompts);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = evaluate(suite, record, {
        maxConcurrency: 2,
        maxEvalTimeMs: 10_000,
        abortSignal: controller.signal,
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        const signal = await Promise.race([started.promise, pending.then(() => undefined)]);
        expect(signal?.aborted).toBe(false);
        if (cause === 'caller') {
          controller.abort();
        } else {
          await vi.advanceTimersByTimeAsync(10_000);
        }
        await pending;
        expect(signal?.aborted).toBe(true);
        expect(judge.callApi).toHaveBeenCalledTimes(2);
        const interrupted = await readSummary(record);
        expect(interrupted.results).toHaveLength(8);
        expect(interrupted.stats).toMatchObject({ successes: 1, failures: 1, errors: 6 });
        expectWinners(
          interrupted.results.filter((row) => row.testIdx === 0),
          ['second finished'],
        );
        for (const row of interrupted.results.filter((row) => row.testIdx !== 0)) {
          expect(row).toMatchObject({
            success: false,
            failureReason: ResultFailureReason.ERROR,
            error: expect.stringMatching(/^Aborted: /),
            namedScores: { 'target-output': 1 },
            response: { output: expect.stringContaining(row.vars.topic as string) },
          });
        }
        delayed.resolve({ output: '0' });
        const recovered = await resume(suite, record);
        expect(target.callApi).toHaveBeenCalledTimes(8);
        expect(judge.callApi).toHaveBeenCalledTimes(4);
        expect(recovered.stats).toMatchObject({ successes: 4, failures: 4, errors: 0 });
        expectWinners(recovered.results, [
          'first scored',
          'second finished',
          'second interrupted',
          'second queued',
        ]);
      } finally {
        controller.abort();
        delayed.resolve({ output: '0' });
        await Promise.allSettled([pending]);
      }
    },
  );

  it.each([
    ['select-best', 'caller'],
    ['max-score', 'deadline'],
  ] as const)(
    'keeps the finished %s verdict when the %s cancels first during its save',
    async (type, first) => {
      const { target, judge } = comparisonProviders();
      const afterAll = vi.fn();
      vi.spyOn(esm, 'importModule').mockResolvedValue({ afterAll });
      const suite = {
        providers: [target],
        prompts,
        extensions: ['file://extension.js:afterAll'],
        tests: [type === 'select-best' ? choose('compared', judge) : highest],
      };
      const winners = type === 'select-best' ? ['second compared'] : ['first scored'];
      const controller = new AbortController();
      const record = await Eval.create({}, prompts);
      const store = nodeEvaluatorRuntime.createEvaluationStore(record);
      const save = store.saveResult.bind(store);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(store, 'saveResult').mockImplementationOnce(async (row) => {
        if (first === 'caller') {
          controller.abort();
        }
        await vi.advanceTimersByTimeAsync(10_000);
        controller.abort();
        await save(row);
      });
      await evaluate(
        suite,
        record,
        { maxConcurrency: 2, maxEvalTimeMs: 10_000, abortSignal: controller.signal },
        {
          ...nodeEvaluatorRuntime,
          createEvaluationStore: () => store,
        },
      );
      expect(controller.signal.aborted).toBe(true);
      const summary = await readSummary(record);
      expect(summary.stats).toMatchObject({ successes: 1, failures: 1, errors: 0 });
      expectWinners(summary.results, winners);
      if (first === 'deadline') {
        expect(afterAll).toHaveBeenCalledOnce();
        expectWinners(afterAll.mock.calls[0][0].results, winners);
      } else {
        expect(afterAll).not.toHaveBeenCalled();
      }
      const recovered = await resume(suite, record);
      expectWinners(recovered.results, winners);
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(judge.callApi).toHaveBeenCalledTimes(type === 'select-best' ? 1 : 0);
    },
  );

  async function pause(suite: TestSuite, signal: AbortSignal, source: 'CLI' | 'caller' = 'CLI') {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    try {
      return await evaluateSuite(suite, {
        maxConcurrency: 1,
        abortSignal: signal,
        pauseSignal: source === 'CLI' ? signal : undefined,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it.each(['CLI', 'caller'] as const)(
    'resumes after %s cancellation before the first call',
    async (source) => {
      const controller = new AbortController();
      vi.spyOn(esm, 'importModule').mockResolvedValue({ beforeEach: () => controller.abort() });
      const target = createMockProvider({ response: { output: 'resumed' } });
      const suite = { ...singleStep(target), extensions: ['file://extension.js:beforeEach'] };
      const record = await pause(suite, controller.signal, source);
      expect(target.callApi).not.toHaveBeenCalled();
      const { results } = await resume(suite, record);
      expect(results).toHaveLength(1);
      const [first] = results;
      if (source === 'CLI') {
        expect(target.callApi).toHaveBeenCalledOnce();
        expect(first).toMatchObject({ success: true, response: { output: 'resumed' } });
      } else {
        expect(target.callApi).not.toHaveBeenCalled();
        expect(first).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          error: expect.stringContaining('This operation was aborted'),
        });
        expect(first.response).toBeFalsy();
      }
    },
  );

  const answer = {
    output: 'Completed answer',
    cost: 0.25,
    tokenUsage: { prompt: 2, completion: 3, total: 5 },
  };
  const toolFailure = {
    ...answer,
    error: 'Tool callback failed',
    metadata: { errorOrigin: 'tool' },
  };
  const sdkFailure = new DOMException('Independent SDK failure', 'AbortError');

  it.each([
    ['completed answer', answer, { success: true, cost: 0.25, response: answer }],
    [
      'tool failure',
      toolFailure,
      { success: false, cost: 0.25, response: toolFailure, error: toolFailure.error },
    ],
    [
      'independent SDK error',
      sdkFailure,
      {
        success: false,
        failureReason: ResultFailureReason.ERROR,
        error: expect.stringContaining(sdkFailure.message),
      },
    ],
  ] as const)('preserves the %s from a CLI pause across resume', async (_, outcome, expected) => {
    const controller = new AbortController();
    const target = createMockProvider();
    target.callApi.mockImplementationOnce(async () => {
      controller.abort();
      if (outcome instanceof DOMException) {
        throw outcome;
      }
      return outcome;
    });
    const suite = singleStep(target);
    suite.tests = [{ assert: [{ type: 'contains', value: 'Completed' }] }];
    const record = await pause(suite, controller.signal);
    const { results } = await resume(suite, record);
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(results).toMatchObject([expected]);
    if (outcome === sdkFailure) {
      expect(results[0].response).toBeFalsy();
    }
  });

  it('resumes an Echo case after CLI pause interrupts its delay', async () => {
    const controller = new AbortController();
    const target = new EchoProvider({ delay: 1000 });
    const echo = target.callApi.bind(target);
    const call = vi.spyOn(target, 'callApi').mockImplementationOnce((...args) => {
      const pending = echo(...args);
      controller.abort(new Error('CLI paused during Echo delay'));
      return pending;
    });
    const suite = singleStep(target);
    const record = await evaluateSuite(suite, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    expect(call).toHaveBeenCalledOnce();
    expect(await record.getResults()).toEqual([]);
    expect(await EvalResult.getCompletedIndexPairs(record.id)).toEqual(new Set());

    target.delay = 0;
    const { results } = await resume(suite, record);
    expect(call).toHaveBeenCalledTimes(2);
    expect(results).toMatchObject([{ success: true, response: { output: 'Test prompt' } }]);
  });

  it('retains completed nested target work when a CLI pause interrupts the strategy', async () => {
    const controller = new AbortController();
    const cached = {
      output: 'previous answer',
      cost: 0.125,
      cached: true,
      tokenUsage: { total: 2, numRequests: 1 },
    };
    const fresh = { ...answer, tokenUsage: { ...answer.tokenUsage, numRequests: 1 } };
    const target = createMockProvider({ id: 'billable-target' });
    target.callApi.mockResolvedValueOnce(cached).mockResolvedValueOnce(fresh);
    const strategy = createMockProvider({
      callApi: async () => {
        await callTargetProvider(target, 'previous');
        await callTargetProvider(target, 'follow-up');
        controller.abort();
        throw controller.signal.reason;
      },
    });
    const suite = singleStep(strategy);
    const record = await evaluateSuite(suite, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });
    const { results } = await resume(suite, record);
    expect(results).toMatchObject([
      {
        cost: 0.375,
        success: false,
        failureReason: ResultFailureReason.ERROR,
        error: expect.stringContaining('strategy completed'),
        response: {
          output: 'Completed answer',
          tokenUsage: { total: 7, numRequests: 2 },
          incurredCost: 0.25,
          metadata: {
            completedTargetResponses: [
              { prompt: 'previous', response: cached },
              { prompt: 'follow-up', response: fresh },
            ],
          },
        },
      },
    ]);
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(strategy.callApi).toHaveBeenCalledOnce();
  });

  it('leaves a retried call resumable when CLI pause interrupts its next attempt', async () => {
    const controller = new AbortController();
    const target = createMockProvider({ config: { maxRetries: 1 }, response: answer });
    target.callApi
      .mockResolvedValueOnce({
        error: 'Rate limit exceeded on the first attempt',
        metadata: { headers: { 'retry-after-ms': '0' } },
        cost: 0.25,
        tokenUsage: createEmptyTokenUsage(),
      })
      .mockImplementationOnce(async () => {
        controller.abort();
        throw controller.signal.reason;
      });
    const suite = singleStep(target);
    const record = await pause(suite, controller.signal);
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(await record.getResults()).toEqual([]);
    const { results } = await resume(suite, record);
    expect(target.callApi).toHaveBeenCalledTimes(3);
    expect(results).toMatchObject([{ success: true, response: answer }]);
  });

  it.each([
    { phase: 'queued', cause: 'caller' },
    { phase: 'queued', cause: 'deadline' },
    { phase: 'active', cause: 'caller' },
    { phase: 'active', cause: 'deadline' },
    { phase: 'uncooperative', cause: 'deadline' },
    { phase: 'immediate per-step', cause: 'caller' },
  ])('cancels $phase grading on $cause cancellation', async ({ phase, cause }) => {
    useEvaluationTimers();
    const controller = new AbortController();
    const metrics: { activeRequests: number; queueDepth: number }[] = [];
    const dispose = RateLimitRegistry.prototype.dispose;
    const disposeSpy = vi
      .spyOn(RateLimitRegistry.prototype, 'dispose')
      .mockImplementation(function (this: RateLimitRegistry) {
        metrics.push(...Object.values(this.getMetrics()));
        dispose.call(this);
      });
    const enqueued = vi.spyOn(ProviderGroupedCallQueue.prototype, 'enqueue');
    const queued = phase === 'queued';
    const topics = queued ? ['alpha', 'beta', 'gamma'] : ['alpha'];
    const target = {
      id: () => 'target',
      callApi: vi.fn<ApiProvider['callApi']>(async (prompt, _ctx, options) => {
        await sleepWithAbort(40, options?.abortSignal ?? new AbortController().signal);
        return { output: `Completed ${prompt}` };
      }),
    };
    const grade = createDeferred<ProviderResponse>();
    let activeJudge = false;
    let judgeSignal: AbortSignal | undefined;
    const judge = {
      id: () => 'judge',
      callApi: vi.fn<ApiProvider['callApi']>(async (_prompt, _ctx, options) => {
        judgeSignal = options?.abortSignal;
        if (phase !== 'uncooperative') {
          judgeSignal?.addEventListener('abort', () => grade.reject(judgeSignal?.reason), {
            once: true,
          });
        }
        activeJudge = true;
        try {
          return await grade.promise;
        } finally {
          activeJudge = false;
        }
      }),
    };
    const record = new Eval({});
    let settled = false;
    const pending = evaluate(
      {
        providers: [target],
        prompts: [toPrompt('{{topic}}')],
        tests: topics.map((topic) => ({
          vars: { topic },
          assert: [{ type: 'llm-rubric', value: 'Judge output', provider: judge }],
        })),
      },
      record,
      {
        maxConcurrency: 1,
        abortSignal: controller.signal,
        ...(phase === 'immediate per-step' ? { timeoutMs: 1000 } : { maxEvalTimeMs: 55 }),
      },
    ).finally(() => {
      settled = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(54);
      expect(settled).toBe(false);
      if (queued) {
        expect(target.callApi).toHaveBeenCalledTimes(2);
        expect(enqueued.mock.calls.some(([id]) => id === judge.id())).toBe(true);
        expect(judge.callApi).not.toHaveBeenCalled();
      } else {
        expect(judgeSignal?.aborted).toBe(false);
      }
      if (cause === 'caller') {
        controller.abort(new DOMException('caller cancelled grading', 'AbortError'));
      }
      await vi.advanceTimersByTimeAsync(cause === 'deadline' ? 1 : 0);
      expect(settled).toBe(true);
      await pending;
      expect(activeJudge).toBe(phase === 'uncooperative');
      if (!queued) {
        expect(judgeSignal?.aborted).toBe(true);
      }
      expect(metrics.length).toBeGreaterThan(0);
      if (phase !== 'uncooperative') {
        expect(metrics.every((m) => m.activeRequests === 0 && m.queueDepth === 0)).toBe(true);
      }
      if (cause === 'deadline') {
        expect(record.evaluationDurationMs).toBeDefined();
      }
      grade.resolve({ output: '{"pass":true,"score":1,"reason":"late"}' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(activeJudge).toBe(false);
      expect(target.callApi).toHaveBeenCalledTimes(queued ? 2 : 1);
      expect(judge.callApi).toHaveBeenCalledTimes(queued ? 0 : 1);
      const rows = await record.getResults();
      expect(rows.filter((row) => row.testIdx === 0)).toMatchObject([
        {
          success: false,
          failureReason: ResultFailureReason.ERROR,
          error: expect.stringMatching(/^Aborted: /),
          response: { output: 'Completed alpha' },
        },
      ]);
      if (queued && cause === 'deadline') {
        expect(rows.find((row) => row.testIdx === 2)?.error).toContain(
          'Evaluation exceeded max duration',
        );
      }
    } finally {
      controller.abort();
      grade.resolve({ output: 'late' });
      await vi.runAllTimersAsync();
      await Promise.allSettled([pending]);
      disposeSpy.mockRestore();
      enqueued.mockRestore();
    }
  });
});
