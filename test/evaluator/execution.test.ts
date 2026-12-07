import { createTokenOutput } from '../factories/literalFixtures';
import './setup';

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { APIUserAbortError } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { __resetPromptConversationCacheForTests, evaluate } from '../../src/evaluator';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import logger from '../../src/logger';
import { callGradingProvider as callMatcherGradingProvider } from '../../src/matchers/providers';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { EchoProvider } from '../../src/providers/echo';
import { PromptfooSimulatedUserProvider } from '../../src/providers/promptfoo';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import { callGradingProvider, callTargetProvider } from '../../src/redteam/providers/shared';
import { ProviderGroupedCallQueue } from '../../src/scheduler/providerCallQueue';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import {
  type ApiProvider,
  type EvaluateResult,
  type ProviderResponse,
  ResultFailureReason,
  type TestSuite,
} from '../../src/types/index';
import { JsonlFileWriter } from '../../src/util/exportToFile/writeToFile';
import { sleep } from '../../src/util/time';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';
import type Anthropic from '@anthropic-ai/sdk';

beforeEach(() => {
  __resetPromptConversationCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

function useEvaluationTimers() {
  // Cancellation unwinds provider promises through setImmediate; keep that real
  // while controlling the evaluation deadlines and target delays.
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

describeEvaluator('evaluator execution control', () => {
  it('evaluates with provider delay', async () => {
    const started = createDeferred<void>();
    const provider: ApiProvider = {
      id: () => 'test-provider',
      delay: 100,
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        started.resolve();
        return { output: 'Test output', tokenUsage: createEmptyTokenUsage() };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    useEvaluationTimers();
    let completed = false;
    const pending = evaluate(testSuite, evalRecord, {}).then((result) => {
      completed = true;
      return result;
    });
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.callApi).toHaveBeenCalledOnce();
      expect(completed).toBe(false);
      await vi.advanceTimersByTimeAsync(99);
      expect(completed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(completed).toBe(true);
    } finally {
      await vi.runAllTimersAsync();
      await pending;
      vi.useRealTimers();
    }
  });

  it.each([
    ['the provider', 100, undefined],
    ['the evaluation', undefined, 125],
  ])('applies the Echo delay only once when set on %s', async (_name, providerDelay, evalDelay) => {
    const provider = new EchoProvider({ delay: providerDelay });
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Echo test')],
      tests: [{}],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, { delay: evalDelay });

    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(providerDelay ?? evalDelay);
  });

  it('evaluates with no provider delay', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockResolvedValue(createTokenOutput()),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    expect(sleep).not.toHaveBeenCalled();
    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(1);
  });

  it('closes JSONL writers after evaluation', async () => {
    const outputPath = path.join(os.tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
    const closeSpy = vi.spyOn(JsonlFileWriter.prototype, 'close');
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: createEmptyTokenUsage(),
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      fs.writeFileSync(outputPath, 'stale row\n');
      const evalRecord = new Eval({ outputPath });
      await evaluate(testSuite, evalRecord, {});

      expect(closeSpy).toHaveBeenCalledOnce();
      const output = fs.readFileSync(outputPath, 'utf8');
      expect(output).not.toContain('stale row');
      expect(output.trim()).not.toBe('');
    } finally {
      closeSpy.mockRestore();
      fs.rmSync(outputPath, { force: true });
    }
  });

  it('continues cleanup and recovers a JSONL close failure when results persisted', async () => {
    const outputPath = path.join(os.tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
    const originalClose = JsonlFileWriter.prototype.close;
    const closeSpy = vi
      .spyOn(JsonlFileWriter.prototype, 'close')
      .mockImplementationOnce(async function (this: JsonlFileWriter) {
        await originalClose.call(this);
        throw new Error('simulated close failure');
      });
    const registered = { shutdown: vi.fn(async () => {}) };
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn(async () => {
        providerRegistry.register(registered);
        return { output: 'Test output', tokenUsage: createEmptyTokenUsage() };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      const evalRecord = new Eval({ outputPath });
      // Results persisted, so the close failure is recoverable (the output file is
      // regenerated from the database) — the run still succeeds and cleanup still runs.
      await expect(evaluate(testSuite, evalRecord, {})).resolves.toBeDefined();
      expect(registered.shutdown).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('simulated close failure'));
    } finally {
      warnSpy.mockRestore();
      closeSpy.mockRestore();
      providerRegistry.unregister(registered);
      fs.rmSync(outputPath, { force: true });
    }
  });

  it('appends JSONL rows when resuming an evaluation', async () => {
    const outputPath = path.join(os.tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: createEmptyTokenUsage(),
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      fs.writeFileSync(outputPath, 'existing row\n');
      cliState.resume = true;

      const evalRecord = new Eval({ outputPath });
      await evaluate(testSuite, evalRecord, {});

      const output = fs.readFileSync(outputPath, 'utf8');
      expect(output).toContain('existing row');
      expect(output.trim().split('\n')).toHaveLength(2);
    } finally {
      cliState.resume = false;
      fs.rmSync(outputPath, { force: true });
    }
  });

  it('keeps raw SVG text available to llm-rubric judges while indexing media metadata', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('svg-provider'),
      callApi: vi.fn().mockResolvedValue({
        output: svg,
        tokenUsage: createEmptyTokenUsage(),
      }),
    };
    const judge: ApiProvider = {
      id: vi.fn().mockReturnValue('judge'),
      callApi: vi.fn(async (prompt) => {
        const messages = JSON.parse(String(prompt)) as Array<{ content: string }>;
        const judgeInput = messages.at(-1)?.content;
        expect(judgeInput).toContain(svg);
        expect(judgeInput).not.toContain('promptfoo://blob/');
        return {
          output: JSON.stringify({ pass: true, score: 1, reason: 'saw raw SVG' }),
          tokenUsage: createEmptyTokenUsage(),
        };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Generate SVG')],
      tests: [
        {
          assert: [{ type: 'llm-rubric', value: 'Output should be SVG', provider: judge }],
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const completedEval = await evaluate(testSuite, evalRecord, {});
    const results = await completedEval.getResults();

    expect(judge.callApi).toHaveBeenCalledTimes(1);
    expect(results[0].response).toEqual(
      expect.objectContaining({
        output: svg,
        metadata: expect.objectContaining({
          blobUris: [expect.stringMatching(/^promptfoo:\/\/blob\/[a-f0-9]{64}$/)],
        }),
      }),
    );
  });

  type ConcurrencyProbe = {
    maxActiveCalls: number;
    callApi: ReturnType<typeof vi.fn>;
  };

  async function runConcurrencyProbe(
    rawPrompt: string,
    testCount = 4,
    providerOverrides: Partial<ApiProvider> = {},
  ): Promise<ConcurrencyProbe> {
    let activeCalls = 0;
    let maxActiveCalls = 0;
    // Explicit barrier so every concurrent slot actually observes peak
    // overlap, independent of wall-clock timing. With setTimeout-only
    // sleeps a slow CI runner can serialize short sleeps and falsely
    // report maxActiveCalls=1 even when the evaluator dispatched in
    // parallel.
    let releaseHold: (() => void) | undefined;
    let holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const targetConcurrency = Math.min(testCount, 4);
    const callApi = vi.fn().mockImplementation(async (prompt) => {
      activeCalls += 1;
      maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
      if (activeCalls >= targetConcurrency) {
        releaseHold?.();
      }
      // Wait until either the barrier trips (parallel path) or a short
      // fallback fires (serial path — we'll never reach targetConcurrency).
      let resolveFallback!: () => void;
      const fallback = new Promise<void>((r) => {
        resolveFallback = r;
      });
      const fallbackHandle = setTimeout(() => resolveFallback(), 100);
      try {
        await Promise.race([holdPromise, fallback]);
      } finally {
        clearTimeout(fallbackHandle);
      }
      activeCalls -= 1;
      return {
        output: String(prompt),
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      };
    });
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi,
      ...providerOverrides,
    };

    const tests = Array.from({ length: testCount }, (_, idx) => ({
      vars: { question: `Turn ${idx + 1}` },
    }));
    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt(rawPrompt)],
      tests,
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, { maxConcurrency: targetConcurrency });

    expect(callApi).toHaveBeenCalledTimes(testCount);
    // Release the barrier if it's still held (e.g. serial path never tripped it).
    releaseHold?.();
    // Suppress unused-variable lint noise for holdPromise.
    holdPromise = holdPromise.then(() => undefined);
    return { maxActiveCalls, callApi };
  }

  it('does not force concurrency to 1 for _conversation substrings', async () => {
    const { maxActiveCalls } = await runConcurrencyProbe(
      'Summarize the pre_conversation_context for {{ question }}',
    );

    expect(maxActiveCalls).toBeGreaterThan(1);
  });

  it('persists configured variable order when concurrent rows complete out of order', async () => {
    let releaseFirst!: () => void;
    const waitForSecond = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let invocation = 0;
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('out-of-order-provider'),
      callApi: vi.fn(async () => {
        invocation += 1;
        if (invocation === 1) {
          await waitForSecond;
        }
        return {
          output: 'ok',
          tokenUsage: { total: 1, prompt: 1, completion: 0, cached: 0, numRequests: 1 },
        };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Static prompt')],
      tests: [{ vars: { zebra: 'first' } }, { vars: { apple: 'second' } }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const addResult = evalRecord.addResult.bind(evalRecord);
    vi.spyOn(evalRecord, 'addResult').mockImplementation(async (row) => {
      await addResult(row);
      if (row.testIdx === 1) {
        releaseFirst();
      }
    });

    await evaluate(testSuite, evalRecord, { maxConcurrency: 2 });

    expect(evalRecord.vars).toEqual(['zebra', 'apple']);
  });

  it('forces concurrency to 1 for real _conversation template references', async () => {
    const { maxActiveCalls } = await runConcurrencyProbe(
      '{{ {"history": _conversation}["history"][0].output }} {{ question }}',
      2,
    );

    expect(maxActiveCalls).toBe(1);
  });

  it('forces concurrency to 1 for browser providers with persistent sessions', async () => {
    const { maxActiveCalls } = await runConcurrencyProbe('Ask: {{ question }}', 2, {
      config: { persistSession: true },
      id: vi.fn().mockReturnValue('browser-provider'),
    });

    expect(maxActiveCalls).toBe(1);
  });

  it('keeps non-persistent browser provider calls concurrent', async () => {
    const { maxActiveCalls } = await runConcurrencyProbe('Ask: {{ question }}', 2, {
      config: { persistSession: false },
      id: vi.fn().mockReturnValue('browser-provider'),
    });

    expect(maxActiveCalls).toBeGreaterThan(1);
  });

  it('falls back to serial execution when a prompt that mentions _conversation fails to parse', async () => {
    // Invalid Nunjucks ({% if %} with no condition), but the literal text
    // contains `_conversation`. The old substring check always forced serial
    // mode here, and the new parser-based check must preserve that safety
    // envelope instead of silently running in parallel. The render itself
    // will fail for an invalid template, so assert on the evaluator's
    // concurrency-adjustment log rather than on peak in-flight calls.
    const infoSpy = vi.spyOn(logger, 'info');
    try {
      const mockApiProvider: ApiProvider = {
        id: vi.fn().mockReturnValue('test-provider'),
        callApi: vi.fn().mockResolvedValue({
          output: 'ok',
          tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
        }),
      };
      const testSuite: TestSuite = {
        providers: [mockApiProvider],
        prompts: [toPrompt('{{ _conversation[0].output }} {% if %} {{ question }}')],
        tests: [{ vars: { question: 'a' } }, { vars: { question: 'b' } }],
      };
      const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
      await evaluate(testSuite, evalRecord, { maxConcurrency: 4 });

      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('Setting concurrency to 1'));
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('propagates prior turn output into _conversation on the next serial call', async () => {
    const { callApi } = await runConcurrencyProbe(
      '{% if _conversation and _conversation|length > 0 %}prior={{ _conversation[0].response.output }} {% endif %}now={{ question }}',
      2,
    );

    // First call has no prior history; second call should have received
    // turn 1's rendered output threaded through the `_conversation` variable.
    const firstRenderedPrompt = String(callApi.mock.calls[0][0]);
    const secondRenderedPrompt = String(callApi.mock.calls[1][0]);
    expect(firstRenderedPrompt).not.toContain('prior=');
    expect(secondRenderedPrompt).toContain('prior=');
    expect(secondRenderedPrompt).toContain('now=Turn 2');
  });

  it('persists updated prompt metrics between serial eval steps for live result refreshes', async () => {
    let releaseSecondCall!: () => void;
    let markSecondCallStarted!: () => void;
    const secondCallStarted = new Promise<void>((resolve) => {
      markSecondCallStarted = resolve;
    });

    let callCount = 0;
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn(async () => {
        callCount += 1;
        if (callCount === 2) {
          markSecondCallStarted();
          await new Promise<void>((resolve) => {
            releaseSecondCall = resolve;
          });
        }

        return createTokenOutput();
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ options: { runSerially: true } }, { options: { runSerially: true } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const addPromptsSpy = vi.spyOn(evalRecord, 'addPrompts');
    const evalPromise = evaluate(testSuite, evalRecord, { maxConcurrency: 1, timeoutMs: 10000 });

    await secondCallStarted;

    expect(addPromptsSpy).toHaveBeenCalledTimes(2);
    expect(addPromptsSpy.mock.calls[1][0][0].metrics?.testPassCount).toBe(1);
    const refreshedEval = await Eval.findById(evalRecord.id);
    expect(refreshedEval?.prompts[0].metrics?.testPassCount).toBe(1);

    releaseSecondCall();
    await evalPromise;
  });

  it('throttles rapid prompt metric persistence between serial eval steps', async () => {
    let releaseThirdCall!: () => void;
    let markThirdCallStarted!: () => void;
    const thirdCallStarted = new Promise<void>((resolve) => {
      markThirdCallStarted = resolve;
    });
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000);

    let callCount = 0;
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn(async () => {
        callCount += 1;
        if (callCount === 3) {
          markThirdCallStarted();
          await new Promise<void>((resolve) => {
            releaseThirdCall = resolve;
          });
        }

        return createTokenOutput();
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        { options: { runSerially: true } },
        { options: { runSerially: true } },
        { options: { runSerially: true } },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const addPromptsSpy = vi.spyOn(evalRecord, 'addPrompts');
    const evalPromise = evaluate(testSuite, evalRecord, { maxConcurrency: 1, timeoutMs: 10000 });

    await thirdCallStarted;

    const promptWriteCountDuringThirdCall = addPromptsSpy.mock.calls.length;
    const refreshedEval = await Eval.findById(evalRecord.id);
    const persistedPassCountDuringThirdCall = refreshedEval?.prompts[0].metrics?.testPassCount;

    releaseThirdCall();
    await evalPromise;
    dateNowSpy.mockRestore();

    expect(promptWriteCountDuringThirdCall).toBe(2);
    expect(persistedPassCountDuringThirdCall).toBe(1);
  });

  it('persists updated prompt metrics between grouped eval steps without deferred grading', async () => {
    let releaseSecondCall!: () => void;
    let markSecondCallStarted!: () => void;
    const secondCallStarted = new Promise<void>((resolve) => {
      markSecondCallStarted = resolve;
    });

    let callCount = 0;
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn(async () => {
        callCount += 1;
        if (callCount === 2) {
          markSecondCallStarted();
          await new Promise<void>((resolve) => {
            releaseSecondCall = resolve;
          });
        }

        return createTokenOutput();
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}, {}],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const addPromptsSpy = vi.spyOn(evalRecord, 'addPrompts');
    const evalPromise = evaluate(testSuite, evalRecord, { maxConcurrency: 1 });

    await secondCallStarted;

    expect(addPromptsSpy).toHaveBeenCalledTimes(2);
    expect(addPromptsSpy.mock.calls[1][0][0].metrics?.testPassCount).toBe(1);
    const refreshedEval = await Eval.findById(evalRecord.id);
    expect(refreshedEval?.prompts[0].metrics?.testPassCount).toBe(1);

    releaseSecondCall();
    await evalPromise;
  });

  it('skips delay for cached responses', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      delay: 100,
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
        cached: true,
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    expect(sleep).not.toHaveBeenCalled();
    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(1);
  });

  it('handles circular references when logging errors during result saving', async () => {
    // Create a circular reference object that would cause JSON.stringify to fail
    type CircularType = { prop: string; self?: CircularType };
    const circularObj: CircularType = { prop: 'value' };
    circularObj.self = circularObj;

    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockResolvedValue(createTokenOutput()),
    };

    // Create a test suite that will generate a result with a circular reference
    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: { circular: circularObj },
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    const mockAddResult = vi
      .spyOn(evalRecord, 'addResult')
      .mockRejectedValue(new Error('Mock save error'));
    const errorSpy = vi.spyOn(logger, 'error');
    try {
      await evaluate(testSuite, evalRecord, {});
      expect(errorSpy).toHaveBeenCalledWith(
        '[Evaluator] Error saving result',
        expect.objectContaining({
          error: expect.any(Error),
          resultSummary: expect.objectContaining({
            testIdx: 0,
            promptIdx: 0,
            success: true,
          }),
        }),
      );
      expect(evalRecord.resultPersistenceFailed).toBe(true);
      expect(evalRecord.hasResultPersistenceFailure({ promptIdx: 0, testIdx: 0 })).toBe(true);
    } finally {
      mockAddResult.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('evaluate with provider error response', async () => {
    const mockApiProviderWithError: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-error'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Some output',
        error: 'API error occurred',
        tokenUsage: { total: 5, prompt: 5, completion: 0, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProviderWithError],
      prompts: [toPrompt('Test prompt')],
      tests: [],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary).toEqual(
      expect.objectContaining({
        stats: expect.objectContaining({
          successes: 0,
          errors: 1,
          failures: 0,
        }),
        results: expect.arrayContaining([
          expect.objectContaining({
            error: 'API error occurred',
            failureReason: ResultFailureReason.ERROR,
            success: false,
            score: 0,
          }),
        ]),
      }),
    );
    expect(mockApiProviderWithError.callApi).toHaveBeenCalledTimes(1);
  });

  it('should handle evaluation timeout without tearing down the shared provider', async () => {
    useEvaluationTimers();

    const mockAddResult = vi.fn().mockResolvedValue(undefined);
    let longTimer: NodeJS.Timeout | null = null;

    const slowApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('slow-provider'),
      callApi: vi.fn().mockImplementation(() => {
        return new Promise((resolve) => {
          longTimer = setTimeout(() => {
            resolve(createTokenOutput('Slow response'));
          }, 5000);
        });
      }),
      cleanup: vi.fn(),
    };

    const mockEval = {
      id: 'mock-eval-id',
      results: [],
      prompts: [],
      persisted: false,
      config: {},
      addResult: mockAddResult,
      addPrompts: vi.fn().mockResolvedValue(undefined),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue([]),
      toEvaluateSummary: vi.fn().mockResolvedValue({
        results: [],
        prompts: [],
        stats: {
          successes: 0,
          failures: 0,
          errors: 1,
          tokenUsage: createEmptyTokenUsage(),
        },
      }),
      save: vi.fn().mockResolvedValue(undefined),
      setVars: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
    };

    const testSuite: TestSuite = {
      providers: [slowApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      const evalPromise = evaluate(testSuite, mockEval as unknown as Eval, { timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      await evalPromise;

      expect(slowApiProvider.callApi).toHaveBeenCalledWith(
        'Test prompt',
        expect.anything(),
        expect.objectContaining({
          abortSignal: expect.any(AbortSignal),
        }),
      );

      expect(mockAddResult).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('Evaluation timed out after 100ms'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        }),
      );

      expect(slowApiProvider.cleanup).not.toHaveBeenCalled();
    } finally {
      if (longTimer) {
        clearTimeout(longTimer);
      }
      vi.useRealTimers();
    }
  });

  it('should not block timeout rows when a provider call does not settle after abort', async () => {
    useEvaluationTimers();

    const providerStarted = createDeferred<void>();
    const mockAddResult = vi.fn().mockResolvedValue(undefined);

    const hangingProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('hanging-provider'),
      callApi: vi.fn().mockImplementation(
        () =>
          new Promise(() => {
            providerStarted.resolve();
            // Intentionally never resolves; timeout handling must still emit a row.
          }),
      ),
      cleanup: vi.fn(),
    };

    const mockEval = {
      id: 'mock-eval-id',
      results: [],
      prompts: [],
      persisted: false,
      config: {},
      addResult: mockAddResult,
      addPrompts: vi.fn().mockResolvedValue(undefined),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue([]),
      toEvaluateSummary: vi.fn().mockResolvedValue({
        results: [],
        prompts: [],
        stats: {
          successes: 0,
          failures: 0,
          errors: 1,
          tokenUsage: createEmptyTokenUsage(),
        },
      }),
      save: vi.fn().mockResolvedValue(undefined),
      setVars: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
    };

    const testSuite: TestSuite = {
      providers: [hangingProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      const evalPromise = evaluate(testSuite, mockEval as unknown as Eval, { timeoutMs: 50 });
      await providerStarted.promise;
      await vi.advanceTimersByTimeAsync(50);
      await evalPromise;

      expect(hangingProvider.cleanup).not.toHaveBeenCalled();
      expect(mockAddResult).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('Evaluation timed out after 50ms'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('should ignore stale provider rows that resolve after a timeout row is recorded', async () => {
    useEvaluationTimers();

    const mockAddResult = vi.fn().mockResolvedValue(undefined);
    let resolveLateResponse!: (value: ProviderResponse) => void;

    const slowApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('slow-provider'),
      callApi: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveLateResponse = resolve;
          }),
      ),
      cleanup: vi.fn(),
    };

    const mockEval = {
      id: 'mock-eval-id',
      results: [],
      prompts: [],
      persisted: false,
      config: {},
      addResult: mockAddResult,
      addPrompts: vi.fn().mockResolvedValue(undefined),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue([]),
      toEvaluateSummary: vi.fn().mockResolvedValue({
        results: [],
        prompts: [],
        stats: {
          successes: 0,
          failures: 0,
          errors: 1,
          tokenUsage: createEmptyTokenUsage(),
        },
      }),
      save: vi.fn().mockResolvedValue(undefined),
      setVars: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
    };

    const testSuite: TestSuite = {
      providers: [slowApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      const evalPromise = evaluate(testSuite, mockEval as unknown as Eval, { timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      await evalPromise;

      expect(mockAddResult).toHaveBeenCalledTimes(1);
      expect(mockAddResult).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('Evaluation timed out after 50ms'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        }),
      );

      resolveLateResponse({
        output: 'Late response',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(mockAddResult).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should honor external abortSignal when timeoutMs is set', async () => {
    useEvaluationTimers();

    const mockAddResult = vi.fn().mockResolvedValue(undefined);
    let longTimer: NodeJS.Timeout | null = null;
    let abortTimer: NodeJS.Timeout | null = null;
    const abortController = new AbortController();

    const slowApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('slow-provider'),
      callApi: vi.fn().mockImplementation((_, __, opts) => {
        return new Promise((resolve, reject) => {
          longTimer = setTimeout(() => {
            resolve(createTokenOutput('Slow response'));
          }, 200);

          abortTimer = setTimeout(() => {
            abortController.abort();
          }, 10);

          opts?.abortSignal?.addEventListener('abort', () => {
            if (longTimer) {
              clearTimeout(longTimer);
            }
            if (abortTimer) {
              clearTimeout(abortTimer);
            }
            reject(new Error('aborted'));
          });
        });
      }),
      cleanup: vi.fn(),
    };

    const mockEval = {
      id: 'mock-eval-id',
      results: [],
      prompts: [],
      persisted: false,
      config: {},
      addResult: mockAddResult,
      addPrompts: vi.fn().mockResolvedValue(undefined),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue([]),
      toEvaluateSummary: vi.fn().mockResolvedValue({
        results: [],
        prompts: [],
        stats: {
          successes: 0,
          failures: 0,
          errors: 1,
          tokenUsage: createEmptyTokenUsage(),
        },
      }),
      save: vi.fn().mockResolvedValue(undefined),
      setVars: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
    };

    const testSuite: TestSuite = {
      providers: [slowApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
    };

    try {
      const evalPromise = evaluate(testSuite, mockEval as unknown as Eval, {
        timeoutMs: 1000,
        abortSignal: abortController.signal,
      });
      await vi.advanceTimersByTimeAsync(10);
      await evalPromise;

      expect(mockAddResult).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('aborted'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        }),
      );
    } finally {
      if (longTimer) {
        clearTimeout(longTimer);
      }
      if (abortTimer) {
        clearTimeout(abortTimer);
      }
      vi.useRealTimers();
    }
  });

  it('keeps a target response that completes after the eval is paused', async () => {
    const controller = new AbortController();
    // Like the echo provider, this target ignores the signal and finishes its in-flight call.
    const provider: ApiProvider = {
      id: () => 'signal-ignoring-target',
      callApi: vi.fn(async () => {
        controller.abort();
        return { output: 'completed output', tokenUsage: createEmptyTokenUsage() };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt {{topic}}')],
      tests: [{ vars: { topic: 'alpha' } }, { vars: { topic: 'beta' } }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, { maxConcurrency: 1, abortSignal: controller.signal });

    const { results } = await evalRecord.toEvaluateSummary();
    expect(provider.callApi).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      expect.objectContaining({
        success: true,
        response: expect.objectContaining({ output: 'completed output' }),
      }),
    ]);
  });

  it('keeps a grade that completes after the eval is paused', async () => {
    const controller = new AbortController();
    const provider: ApiProvider = {
      id: () => 'target-provider',
      callApi: vi.fn(async () => ({
        output: 'target output',
        tokenUsage: createEmptyTokenUsage(),
      })),
    };
    // Like a local judge that ignores the signal, this grader finishes its in-flight call.
    const judge: ApiProvider = {
      id: () => 'signal-ignoring-judge',
      callApi: vi.fn(async () => {
        controller.abort();
        return {
          output: JSON.stringify({ pass: true, score: 1, reason: 'judge passed' }),
          tokenUsage: createEmptyTokenUsage(),
        };
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Judge output', provider: judge }] }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, { maxConcurrency: 1, abortSignal: controller.signal });

    const { results } = await evalRecord.toEvaluateSummary();
    expect(judge.callApi).toHaveBeenCalledTimes(1);
    expect(results).toEqual([expect.objectContaining({ success: true, score: 1 })]);
  });

  it('should abort when exceeding maxEvalTimeMs', async () => {
    useEvaluationTimers();

    const providerStarted = createDeferred<void>();
    const mockAddResult = vi.fn().mockResolvedValue(undefined);
    let longTimer: NodeJS.Timeout | null = null;

    const slowApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('slow-provider'),
      callApi: vi.fn().mockImplementation((_, __, opts) => {
        return new Promise((resolve, reject) => {
          providerStarted.resolve();
          longTimer = setTimeout(() => {
            resolve({
              output: 'Slow response',
              tokenUsage: { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: 1 },
            });
          }, 1000);

          opts?.abortSignal?.addEventListener('abort', () => {
            if (longTimer) {
              clearTimeout(longTimer);
            }
            reject(new Error('aborted'));
          });
        });
      }),
      cleanup: vi.fn(),
    };

    const mockEval = {
      id: 'mock-eval-id',
      results: [],
      prompts: [],
      persisted: false,
      config: {},
      addResult: mockAddResult,
      addPrompts: vi.fn().mockResolvedValue(undefined),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue([]),
      toEvaluateSummary: vi.fn().mockResolvedValue({
        results: [],
        prompts: [],
        stats: {
          successes: 0,
          failures: 0,
          errors: 2,
          tokenUsage: createEmptyTokenUsage(),
        },
      }),
      save: vi.fn().mockResolvedValue(undefined),
      setVars: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
    };

    const testSuite: TestSuite = {
      providers: [slowApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}, {}],
    };

    try {
      const evalPromise = evaluate(testSuite, mockEval as unknown as Eval, { maxEvalTimeMs: 100 });
      await providerStarted.promise;
      await vi.advanceTimersByTimeAsync(100);
      await evalPromise;

      expect(mockAddResult).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('aborted'),
          success: false,
          failureReason: ResultFailureReason.ERROR,
        }),
      );
    } finally {
      if (longTimer) {
        clearTimeout(longTimer);
      }
      vi.useRealTimers();
    }
  });

  it('retains completed target output and cancels queued grading at the max duration', async () => {
    useEvaluationTimers();

    const results: any[] = [];
    const waitForTarget = (ms: number, signal?: AbortSignal) => {
      let resolveSleep!: () => void;
      let rejectSleep!: (err: Error) => void;
      const sleepPromise = new Promise<void>((resolve, reject) => {
        resolveSleep = resolve;
        rejectSleep = reject;
      });
      const timeout = setTimeout(() => resolveSleep(), ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timeout);
          rejectSleep(new Error('target aborted'));
        },
        { once: true },
      );
      return sleepPromise;
    };
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('target-provider'),
      callApi: vi.fn(async (prompt: string, _context, options) => {
        await waitForTarget(40, options?.abortSignal);
        return {
          output: `Target output for ${prompt}`,
          tokenUsage: createEmptyTokenUsage(),
        };
      }),
    };
    const judge: ApiProvider = {
      id: vi.fn().mockReturnValue('judge'),
      callApi: vi.fn(async () => ({
        output: JSON.stringify({ pass: true, score: 1, reason: 'judge passed' }),
        tokenUsage: createEmptyTokenUsage(),
      })),
    };
    const evalRecord = {
      id: 'grouped-timeout-eval',
      results,
      prompts: [],
      persisted: false,
      config: {},
      addPrompts: vi.fn().mockResolvedValue(undefined),
      addResult: vi.fn(async (result) => {
        results.push(result);
      }),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue(results),
      save: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
      setVars: vi.fn(),
      toEvaluateSummary: vi.fn(),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt {{topic}}')],
      tests: ['alpha', 'beta', 'gamma'].map((topic) => ({
        vars: { topic },
        assert: [{ type: 'llm-rubric', value: `Judge ${topic}`, provider: judge }],
      })),
    };

    try {
      const evalPromise = evaluate(testSuite, evalRecord as unknown as Eval, {
        maxConcurrency: 1,
        maxEvalTimeMs: 55,
      });
      await vi.advanceTimersByTimeAsync(40);
      await vi.advanceTimersByTimeAsync(15);
      await evalPromise;
    } finally {
      vi.useRealTimers();
    }

    const resultByTopic = new Map(results.map((result) => [result.vars.topic, result]));

    expect(judge.callApi).not.toHaveBeenCalled();
    expect(resultByTopic.get('alpha')).toEqual(
      expect.objectContaining({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        response: expect.objectContaining({
          output: 'Target output for Test prompt alpha',
        }),
      }),
    );
    expect(resultByTopic.get('alpha')?.error).toMatch(/^Aborted: /);
    expect(resultByTopic.get('gamma')?.error).toContain('Evaluation exceeded max duration');
  });

  it('cancels in-flight grouped grading when the max duration expires', async () => {
    useEvaluationTimers();

    const results: any[] = [];
    const provider: ApiProvider = {
      id: () => 'target-provider',
      callApi: vi.fn(async () => ({
        output: 'Target output',
        tokenUsage: createEmptyTokenUsage(),
      })),
    };
    // This grader only settles when its request is cancelled.
    const judge: ApiProvider = {
      id: () => 'hanging-judge',
      callApi: vi.fn(
        (_prompt, _context, options) =>
          new Promise<ProviderResponse>((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          }),
      ),
    };
    const evalRecord = {
      id: 'grouped-deadline-eval',
      results,
      prompts: [],
      persisted: false,
      config: {},
      addPrompts: vi.fn().mockResolvedValue(undefined),
      addResult: vi.fn(async (result) => {
        results.push(result);
      }),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue(results),
      save: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
      setVars: vi.fn(),
      toEvaluateSummary: vi.fn(),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Judge output', provider: judge }] }],
    };

    let settled = false;
    const evalPromise = evaluate(testSuite, evalRecord as unknown as Eval, {
      maxConcurrency: 1,
      maxEvalTimeMs: 50,
    }).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    await vi.waitFor(() => expect(settled).toBe(true));
    await evalPromise;

    expect(judge.callApi).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      expect.objectContaining({
        success: false,
        error: expect.stringContaining('aborted'),
        response: expect.objectContaining({ output: 'Target output' }),
      }),
    ]);
  });

  it.each([true, false])(
    'ends active grouped grading at the max duration when the grader honors cancellation: %s',
    async (cooperative) => {
      useEvaluationTimers();
      const results: EvaluateResult[] = [];
      let markStarted!: () => void;
      let releaseGrader: (() => void) | undefined;
      let receivedSignal: AbortSignal | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const target: ApiProvider = {
        id: () => 'deadline-target',
        callApi: async () => ({ output: 'completed target output' }),
      };
      const judge: ApiProvider = {
        id: () => 'deadline-judge',
        callApi: vi.fn(
          (_prompt, _context, options) =>
            new Promise<ProviderResponse>((resolve, reject) => {
              receivedSignal = options?.abortSignal;
              releaseGrader = () => resolve({ output: '{"pass":true,"score":1,"reason":"late"}' });
              if (cooperative && receivedSignal) {
                const signal = receivedSignal;
                if (signal.aborted) {
                  reject(signal.reason);
                } else {
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                }
              }
              markStarted();
            }),
        ),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('deadline prompt')],
        tests: [{ assert: [{ type: 'llm-rubric', value: 'Judge', provider: judge }] }],
      };
      const record = {
        id: 'active-grouped-timeout-eval',
        results,
        prompts: [],
        persisted: false,
        config: {},
        addPrompts: vi.fn().mockResolvedValue(undefined),
        addResult: vi.fn(async (result: EvaluateResult) => {
          results.push(result);
        }),
        fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
        getResults: vi.fn().mockResolvedValue(results),
        save: vi.fn().mockResolvedValue(undefined),
        setDurationMs: vi.fn(),
        setVars: vi.fn(),
        toEvaluateSummary: vi.fn(),
      };
      const evaluation = evaluate(suite, record as unknown as Eval, {
        maxConcurrency: 1,
        maxEvalTimeMs: 55,
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.race([
          started,
          evaluation.then(() => {
            throw new Error('Grading did not start');
          }),
        ]);
        expect(receivedSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(56);
        await evaluation;
        expect(receivedSignal?.aborted).toBe(true);
        expect(judge.callApi).toHaveBeenCalledOnce();
        expect(record.setDurationMs).toHaveBeenCalledOnce();
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          error: expect.stringMatching(/^Aborted: /),
          response: { output: 'completed target output' },
        });
      } finally {
        releaseGrader?.();
        await vi.runAllTimersAsync();
        await Promise.allSettled([evaluation]);
        vi.useRealTimers();
      }
    },
  );

  it.each(['select-best', 'max-score'] as const)(
    'does not repeat completed %s grading beside terminal target errors on resume',
    async (type) => {
      const judge: ApiProvider = {
        id: () => 'mixed-result-judge',
        callApi: vi.fn(async () => ({ output: '0' })),
      };
      const target: ApiProvider = {
        id: () => 'mixed-result-target',
        callApi: vi.fn(async (prompt) =>
          prompt === 'broken' ? { error: 'Target request failed' } : { output: prompt },
        ),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('first'), toPrompt('second'), toPrompt('broken')],
        tests: [
          {
            assert: [
              { type: 'contains', value: 'first' },
              {
                type,
                ...(type === 'select-best' ? { value: 'Choose first', provider: judge } : {}),
              },
            ],
          },
        ],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 2 });
      const before = await record.toEvaluateSummary();
      expect(before.stats.errors).toBe(1);
      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 2 });
      await evaluate(suite, record, { maxConcurrency: 2 });
      expect(target.callApi).toHaveBeenCalledTimes(3);
      expect(judge.callApi).toHaveBeenCalledTimes(type === 'select-best' ? 1 : 0);
      const after = await record.toEvaluateSummary();
      expect(after.stats).toMatchObject({
        successes: before.stats.successes,
        failures: before.stats.failures,
        errors: 1,
        tokenUsage: before.stats.tokenUsage,
      });
      for (const row of after.results) {
        if (row.failureReason === ResultFailureReason.ERROR) {
          expect(row.error).toContain('Target request failed');
          continue;
        }
        expect(
          row.gradingResult?.componentResults?.filter(
            (component) => component.assertion?.type === type,
          ),
        ).toHaveLength(1);
      }
    },
  );

  it.each(['caller', 'deadline'] as const)(
    'resumes interrupted select-best and max-score rows after %s cancellation',
    async (cancellation) => {
      const controller = new AbortController();
      let markStarted!: () => void;
      let releaseGrader: (() => void) | undefined;
      let graderSignal: AbortSignal | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const judge: ApiProvider = {
        id: () => 'interruptible-comparison-judge',
        callApi: vi.fn((prompt, _context, options) => {
          if (vi.mocked(judge.callApi).mock.calls.length === 1) {
            return Promise.resolve({
              output:
                prompt.indexOf('output: first') < prompt.indexOf('output: second') ? '0' : '1',
            });
          }
          graderSignal = options?.abortSignal;
          markStarted();
          return new Promise<ProviderResponse>((resolve) => {
            releaseGrader = () => resolve({ output: '0' });
          });
        }),
      };
      const defaults = await import('../../src/providers/defaults');
      const defaultProviders = await defaults.getDefaultProviders();
      const defaultsSpy = vi.spyOn(defaults, 'getDefaultProviders').mockResolvedValue({
        ...defaultProviders,
        gradingProvider: judge,
      });
      const target: ApiProvider = {
        id: () => 'comparison-target',
        callApi: vi.fn(async (prompt) => ({ output: `output: ${prompt}` })),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('first {{topic}}'), toPrompt('second {{topic}}')],
        tests: ['finished', 'interrupted', 'queued', 'max-only'].map((topic) => ({
          vars: { topic },
          assert: [
            { type: 'contains', value: 'output', metric: 'target-output' },
            topic === 'max-only'
              ? { type: 'max-score' }
              : { type: 'select-best', value: `Choose ${topic}` },
          ],
        })),
      };
      const evalRecord = await Eval.create({}, suite.prompts, { id: randomUUID() });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const evaluation = evaluate(suite, evalRecord, {
        maxConcurrency: 2,
        maxEvalTimeMs: 10_000,
        abortSignal: controller.signal,
      });
      void evaluation.catch(() => {});
      try {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.race([
          started,
          evaluation.then(() => {
            throw new Error('Comparison grading never started');
          }),
        ]);
        expect(graderSignal?.aborted).toBe(false);
        if (cancellation === 'caller') {
          controller.abort(new Error('comparison stopped by caller'));
        } else {
          await vi.advanceTimersByTimeAsync(10_001);
        }
        await expect(evaluation).resolves.toBe(evalRecord);
        expect(graderSignal?.aborted).toBe(true);
        expect(judge.callApi).toHaveBeenCalledTimes(2);
        vi.useRealTimers();

        const reloaded = await Eval.findById(evalRecord.id);
        expect(reloaded).toBeDefined();
        const summary = await reloaded!.toEvaluateSummary();
        expect(summary.results).toHaveLength(8);
        const finished = summary.results.filter((row) => row.testIdx === 0);
        expect(finished.map((row) => row.success).sort()).toEqual([false, true]);
        const pending = summary.results.filter((row) => row.testIdx !== 0);
        for (const row of pending) {
          expect(row).toMatchObject({
            success: false,
            failureReason: ResultFailureReason.ERROR,
            error: expect.stringMatching(/^Aborted: /),
            namedScores: { 'target-output': 1 },
            response: { output: expect.stringContaining('output:') },
          });
        }
        expect(summary.stats).toMatchObject({ successes: 1, failures: 1, errors: 6 });

        releaseGrader?.();
        // Saved rows can load in a different order; the fixture grader selects the same output.
        vi.mocked(judge.callApi).mockImplementation(async (prompt) => ({
          output: prompt.indexOf('output: first') < prompt.indexOf('output: second') ? '0' : '1',
        }));
        cliState.resume = true;
        await evaluate(suite, reloaded!, { maxConcurrency: 2 });
        const resumed = await Eval.findById(evalRecord.id);
        const recovered = await resumed!.toEvaluateSummary();
        expect(target.callApi).toHaveBeenCalledTimes(8);
        expect(judge.callApi).toHaveBeenCalledTimes(4);
        for (const row of recovered.results.filter((row) => row.testIdx === 0)) {
          expect(
            row.gradingResult?.componentResults?.filter(
              (component) => component.assertion?.type === 'select-best',
            ),
          ).toHaveLength(1);
        }
        expect(recovered.results).toHaveLength(8);
        expect(recovered.stats).toMatchObject({ successes: 4, failures: 4, errors: 0 });
        expect(
          recovered.results.every((row) => row.failureReason !== ResultFailureReason.ERROR),
        ).toBe(true);
        expect(recovered.results.every((row) => !row.metadata?.__promptfoo?.comparisonError)).toBe(
          true,
        );
        expect(recovered.results.every((row) => row.namedScores['target-output'] === 1)).toBe(true);
      } finally {
        controller.abort();
        releaseGrader?.();
        await Promise.allSettled([evaluation]);
        vi.useRealTimers();
        defaultsSpy.mockRestore();
      }
    },
  );
  it.each([
    ['select-best', 'caller'],
    ['max-score', 'caller'],
    ['select-best', 'caller-then-deadline'],
    ['max-score', 'caller-then-deadline'],
    ['select-best', 'deadline-then-caller'],
    ['max-score', 'deadline-then-caller'],
  ] as const)(
    'preserves %s completion and %s cancellation during persistence',
    async (type, cause) => {
      const controller = new AbortController();
      const judge: ApiProvider = {
        id: () => 'comparison-judge',
        callApi: vi.fn(async () => ({ output: '0' })),
      };
      const target: ApiProvider = {
        id: () => 'comparison-target',
        callApi: vi.fn(async (prompt) => ({ output: prompt })),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('first'), toPrompt('second')],
        extensions: ['fixture-hooks'],
        tests: [
          {
            assert: [
              { type: 'contains', value: 'first' },
              {
                type,
                ...(type === 'select-best' ? { value: 'Choose first', provider: judge } : {}),
              },
            ],
          },
        ],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const save = EvalResult.prototype.save;
      let cancelled = false;
      const saveSpy = vi.spyOn(EvalResult.prototype, 'save').mockImplementation(async function (
        this: EvalResult,
        ...args
      ) {
        if (
          !cancelled &&
          this.gradingResult?.componentResults?.some(
            (component) => component.assertion?.type === type,
          )
        ) {
          cancelled = true;
          if (cause === 'deadline-then-caller') {
            await vi.advanceTimersByTimeAsync(10_001);
          }
          controller.abort(new Error('caller stopped comparison'));
          if (cause === 'caller-then-deadline') {
            await vi.advanceTimersByTimeAsync(10_001);
          }
        }
        return save.apply(this, args);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await evaluate(suite, record, {
          maxConcurrency: 2,
          maxEvalTimeMs: 10_000,
          abortSignal: controller.signal,
        });
        expect(cancelled).toBe(true);
        const summary = await record.toEvaluateSummary();
        expect(summary.results).toHaveLength(2);
        expect(
          summary.results.every((row) => row.failureReason !== ResultFailureReason.ERROR),
        ).toBe(true);
        const afterAll = vi
          .mocked(runExtensionHook)
          .mock.calls.filter(([, hook]) => hook === 'afterAll');
        expect(afterAll).toHaveLength(cause === 'deadline-then-caller' ? 1 : 0);
        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 2 });
        expect(judge.callApi).toHaveBeenCalledTimes(type === 'select-best' ? 1 : 0);
        const resumed = await record.toEvaluateSummary();
        for (const row of resumed.results) {
          expect(
            row.gradingResult?.componentResults?.filter(
              (component) => component.assertion?.type === type,
            ),
          ).toHaveLength(1);
        }
      } finally {
        saveSpy.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    'incomplete CLI pause',
    'ordinary caller cancellation',
    'completed success during CLI pause',
    'completed tool error during CLI pause',
    'independent SDK error during CLI pause',
  ] as const)('preserves resume eligibility for %s', async (mode) => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    const controller = new AbortController();
    const cancelBeforeCall =
      mode === 'incomplete CLI pause' || mode === 'ordinary caller cancellation';
    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hookName, context) => {
      if (hookName === 'beforeEach' && cancelBeforeCall) {
        controller.abort();
      }
      return context;
    });
    const completed: ProviderResponse = {
      output: 'Completed answer',
      cost: 0.25,
      tokenUsage: { ...createEmptyTokenUsage(), prompt: 2, completion: 3, total: 5 },
      ...(mode === 'completed tool error during CLI pause'
        ? { error: 'Tool callback failed', metadata: { errorOrigin: 'tool' } }
        : {}),
    };
    const provider: ApiProvider = {
      id: () => 'pause-contract-provider',
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        controller.abort();
        if (mode === 'independent SDK error during CLI pause') {
          throw new DOMException('Independent SDK failure', 'AbortError');
        }
        return completed;
      }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Pause contract')],
      tests: [{ assert: [{ type: 'contains', value: 'Completed' }] }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    try {
      await evaluate(testSuite, evalRecord, {
        maxConcurrency: 1,
        abortSignal: controller.signal,
        pauseSignal: mode === 'ordinary caller cancellation' ? undefined : controller.signal,
      });
      const rows = await evalRecord.getResults();
      expect(provider.callApi).toHaveBeenCalledTimes(cancelBeforeCall ? 0 : 1);
      const incomplete = mode === 'incomplete CLI pause';
      expect(rows).toHaveLength(incomplete ? 0 : 1);
      // Ordinary errors still count as completed unless retry-errors is explicitly selected.
      expect(await EvalResult.getCompletedIndexPairs(evalRecord.id)).toEqual(
        new Set(incomplete ? [] : ['0:0']),
      );
      if (incomplete) {
        return;
      }
      const row = rows[0];
      if (mode.startsWith('completed')) {
        expect(row.response?.output).toBe(completed.output);
        expect(row.response?.cost).toBe(0.25);
        expect(row.response?.tokenUsage).toMatchObject({ prompt: 2, completion: 3, total: 5 });
        expect(row.cost).toBe(0.25);
        expect(row.success).toBe(mode === 'completed success during CLI pause');
        if (mode === 'completed tool error during CLI pause') {
          expect(row.error).toBe('Tool callback failed');
          expect(row.response?.metadata).toMatchObject({ errorOrigin: 'tool' });
        }
      } else {
        expect(row.success).toBe(false);
        expect(row.failureReason).toBe(ResultFailureReason.ERROR);
        expect(row.response).toBeFalsy();
        expect(row.error).toContain(
          mode === 'independent SDK error during CLI pause'
            ? 'Independent SDK failure'
            : 'This operation was aborted',
        );
      }
    } finally {
      vi.unstubAllEnvs();
      vi.mocked(runExtensionHook).mockImplementation(
        async (_extensions, _hookName, context) => context,
      );
    }
  });
  it('retains completed nested target work when a CLI pause interrupts the strategy', async () => {
    const controller = new AbortController();
    const target: ApiProvider = {
      id: () => 'billable-target',
      callApi: vi.fn(async () => ({
        output: 'completed target',
        cost: 0.25,
        tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
      })),
    };
    const strategy: ApiProvider = {
      id: () => 'interrupted-strategy',
      callApi: vi.fn(async () => {
        await callTargetProvider(target, 'first target prompt');
        await callTargetProvider(target, 'second target prompt');
        controller.abort();
        throw controller.signal.reason;
      }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('strategy fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });
    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cost: 0.5,
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: { output: 'completed target', tokenUsage: { total: 10, numRequests: 2 } },
    });
    expect(rows[0].error).toContain('strategy completed');
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(2);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(strategy.callApi).toHaveBeenCalledOnce();
  });

  it('retains a simulated-user target and does not replay it after a CLI pause', async () => {
    const controller = new AbortController();
    const target: ApiProvider = {
      id: () => 'simulated-user-target',
      delay: 10000,
      callApi: vi.fn<ApiProvider['callApi']>().mockImplementation(async () => {
        queueMicrotask(() => controller.abort());
        return {
          output: 'completed conversation target',
          cost: 0.25,
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        };
      }),
    };
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });

    await evaluate(suite, record, { maxConcurrency: 1, pauseSignal: controller.signal });

    const rows = await record.getResults();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cost: 0.25,
      success: false,
      failureReason: ResultFailureReason.ERROR,
      response: {
        output: 'completed conversation target',
        tokenUsage: { total: 5, numRequests: 1 },
        metadata: { interruptedStrategy: true },
      },
    });
    expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
    cliState.resume = true;
    await evaluate(suite, record, { maxConcurrency: 1 });
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(strategy.callApi).toHaveBeenCalledOnce();
  });

  it('retains earlier simulated-user targets when pausing an in-flight target request', async () => {
    const controller = new AbortController();
    const reason = new Error('pause during the next target request');
    const targetStarted = createDeferred<void>();
    const target: ApiProvider = {
      id: () => 'simulated-user-in-flight-target',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValueOnce({
          output: 'completed first target',
          cost: 0.25,
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        })
        .mockImplementationOnce(async (_prompt, _context, options) => {
          const signal = options?.abortSignal;
          if (!signal) {
            throw new Error('Expected target cancellation signal');
          }
          targetStarted.resolve();
          return new Promise<ProviderResponse>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new DOMException('target invocation aborted', 'AbortError')),
              { once: true },
            );
          });
        }),
    };
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 1,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-in-flight-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const userCall = vi
      .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
      .mockResolvedValue({ output: 'follow-up question' });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await targetStarted.promise;
      expect(target.callApi).toHaveBeenCalledTimes(2);
      controller.abort(reason);
      await pending;

      const rows = await record.getResults();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        cost: 0.25,
        success: false,
        failureReason: ResultFailureReason.ERROR,
        response: {
          output: 'completed first target',
          tokenUsage: { total: 5, numRequests: 1 },
          metadata: { interruptedStrategy: true },
        },
      });
      expect(rows[0].response?.metadata?.completedTargetResponses).toHaveLength(1);
      expect(userCall).toHaveBeenCalledOnce();

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      expect(target.callApi).toHaveBeenCalledTimes(2);
      expect(strategy.callApi).toHaveBeenCalledOnce();
      expect(userCall).toHaveBeenCalledOnce();
    } finally {
      controller.abort(reason);
      userCall.mockRestore();
      await pending;
    }
  });

  it.each([
    { name: 'SDK cancellation', cancelled: true },
    { name: 'independent failure', cancelled: false },
  ])('handles an Anthropic $name during caller pause', async ({ cancelled }) => {
    const controller = new AbortController();
    const reason = new Error('pause the first Anthropic target');
    const targetStarted = createDeferred<void>();
    const failure = cancelled ? new APIUserAbortError() : new Error('independent target failure');
    const target = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', {
      config: { apiKey: 'test-api-key', stream: false },
    });
    const completed = {
      id: 'msg_resumed',
      model: 'claude-3-5-sonnet-20241022',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'resumed target output', citations: null }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 3 },
    } as Anthropic.Messages.Message;
    const create = vi
      .spyOn(target.anthropic.messages, 'create')
      .mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected SDK cancellation signal');
        }
        targetStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(failure), { once: true });
        }) as ReturnType<typeof target.anthropic.messages.create>;
      })
      .mockResolvedValueOnce(completed);
    const simulation = new SimulatedUser({
      config: {
        maxTurns: 0,
        initialMessages: [{ role: 'user', content: 'seeded question' }],
      },
    });
    const strategy: ApiProvider = {
      id: () => 'simulated-user-anthropic-pause-fixture',
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockImplementation(async (prompt, context, options) => {
          if (!context) {
            throw new Error('Expected evaluation context');
          }
          return simulation.callApi(prompt, { ...context, originalProvider: target }, options);
        }),
    };
    const suite: TestSuite = {
      providers: [strategy],
      prompts: [toPrompt('Anthropic simulation fixture')],
      tests: [{}],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    const pending = evaluate(suite, record, {
      maxConcurrency: 1,
      pauseSignal: controller.signal,
    });

    try {
      await targetStarted.promise;
      controller.abort(reason);
      await pending;

      const pausedRows = await record.getResults();
      expect(pausedRows).toHaveLength(cancelled ? 0 : 1);
      if (!cancelled) {
        expect(pausedRows[0].response?.error).toContain('independent target failure');
      }

      cliState.resume = true;
      await evaluate(suite, record, { maxConcurrency: 1 });
      const resumedRows = await record.getResults();
      expect(resumedRows).toHaveLength(1);
      if (cancelled) {
        expect(resumedRows[0].response?.output).toContain('resumed target output');
      } else {
        expect(resumedRows[0].response?.error).toContain('independent target failure');
      }
      expect(create).toHaveBeenCalledTimes(cancelled ? 2 : 1);
      expect(strategy.callApi).toHaveBeenCalledTimes(cancelled ? 2 : 1);
    } finally {
      controller.abort(reason);
      create.mockRestore();
      await pending;
    }
  });
  it.each([
    { mode: 'simulated-user target', simulated: true, wrapped: false, delegated: false },
    { mode: 'direct target', simulated: false, wrapped: false, delegated: false },
    { mode: 'wrapped simulated-user target', simulated: true, wrapped: true, delegated: false },
    { mode: 'wrapped direct target', simulated: false, wrapped: true, delegated: false },
    { mode: 'redteam target', simulated: false, wrapped: false, delegated: true },
    { mode: 'wrapped redteam target', simulated: false, wrapped: true, delegated: true },
  ])(
    'retains paid Anthropic continuations for a $mode',
    async ({ simulated, wrapped, delegated }) => {
      const controller = new AbortController();
      const reason = new Error('pause a paid Anthropic continuation');
      const continuationStarted = createDeferred<void>();
      const target = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-api-key', stream: false },
      });
      const completed = {
        id: 'msg_first_target',
        model: 'claude-sonnet-4-6',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'completed first target', citations: null }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      } as Anthropic.Messages.Message;
      const partial = {
        ...completed,
        id: 'msg_paid_partial',
        content: [{ type: 'text', text: 'paid partial target output', citations: null }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      } as Anthropic.Messages.Message;
      const create = vi.spyOn(target.anthropic.messages, 'create');
      if (simulated) {
        create.mockResolvedValueOnce(completed);
      }
      create.mockResolvedValueOnce(partial).mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected continuation cancellation signal');
        }
        continuationStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
        }) as ReturnType<typeof target.anthropic.messages.create>;
      });
      const targetCall = vi.spyOn(target, 'callApi');
      const invocationTarget = wrapped
        ? wrapProviderWithRateLimiting(target, new RateLimitRegistry({ maxConcurrency: 1 }))
        : target;
      const simulation = new SimulatedUser({
        config: {
          maxTurns: 1,
          initialMessages: [{ role: 'user', content: 'seeded question' }],
        },
      });
      const strategy: ApiProvider = {
        id: () => 'simulated-user-paid-continuation-fixture',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (prompt, context, options) => {
            if (!context) {
              throw new Error('Expected evaluation context');
            }
            return delegated
              ? callTargetProvider(invocationTarget, prompt, context, options)
              : simulation.callApi(
                  prompt,
                  { ...context, originalProvider: invocationTarget },
                  options,
                );
          }),
      };
      const userCall = vi
        .spyOn(PromptfooSimulatedUserProvider.prototype, 'callApi')
        .mockResolvedValue({ output: 'follow-up question' });
      const suite: TestSuite = {
        providers: [simulated || delegated ? strategy : invocationTarget],
        prompts: [toPrompt('Anthropic paid continuation fixture')],
        tests: [{}],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await continuationStarted.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'paid partial target output',
            tokenUsage: {
              prompt: simulated ? 12 : 10,
              completion: simulated ? 8 : 5,
              total: simulated ? 20 : 15,
            },
            metadata: { interruptedStrategy: true },
          },
        });
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          prompt: string;
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(simulated ? 2 : 1);
        if (simulated) {
          expect(snapshots[0].response.output).toBe('completed first target');
        }
        expect(snapshots.at(-1)?.response.output).toBe('paid partial target output');
        expect(snapshots.every(({ response }) => Number(response.cost) > 0)).toBe(true);
        const totalCost = snapshots.reduce(
          (total, { response }) => total + Number(response.cost),
          0,
        );
        expect(rows[0].cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(totalCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(totalCost, 8);

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(targetCall).toHaveBeenCalledTimes(simulated ? 2 : 1);
        expect(create).toHaveBeenCalledTimes(simulated ? 3 : 2);
        expect(strategy.callApi).toHaveBeenCalledTimes(simulated || delegated ? 1 : 0);
        expect(userCall).toHaveBeenCalledTimes(simulated ? 1 : 0);
      } finally {
        controller.abort(reason);
        userCall.mockRestore();
        targetCall.mockRestore();
        create.mockRestore();
        await pending;
      }
    },
  );

  it.each([
    { mode: 'same-instance redteam judge', kind: 'redteam', separate: false, wrapped: false },
    { mode: 'different-instance redteam judge', kind: 'redteam', separate: true, wrapped: false },
    { mode: 'same-instance matcher judge', kind: 'matcher', separate: false, wrapped: false },
    { mode: 'same-instance generation', kind: 'generation', separate: false, wrapped: false },
    {
      mode: 'wrapped same-instance generation',
      kind: 'generation',
      separate: false,
      wrapped: true,
    },
  ])(
    'retains only target work when a paid $mode is paused',
    async ({ kind, separate, wrapped }) => {
      const controller = new AbortController();
      const reason = new Error('pause after target completion');
      const continuationStarted = createDeferred<void>();
      const target = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-api-key', stream: false },
      });
      // The separate provider deliberately has the same ID: accounting uses invocation identity.
      const judge = separate
        ? new AnthropicMessagesProvider('claude-sonnet-4-6', {
            config: { apiKey: 'test-api-key', stream: false },
          })
        : target;
      const completed = {
        id: 'msg_actual_target',
        model: 'claude-sonnet-4-6',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'actual completed target output', citations: null }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 3 },
      } as Anthropic.Messages.Message;
      const partial = {
        ...completed,
        id: 'msg_non_target_partial',
        content: [{ type: 'text', text: 'non-target grading or generation text', citations: null }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
      } as Anthropic.Messages.Message;
      const targetCreate = vi
        .spyOn(target.anthropic.messages, 'create')
        .mockResolvedValueOnce(completed);
      const judgeCreate = separate ? vi.spyOn(judge.anthropic.messages, 'create') : targetCreate;
      judgeCreate.mockResolvedValueOnce(partial).mockImplementationOnce((_params, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error('Expected non-target continuation cancellation signal');
        }
        continuationStarted.resolve();
        return new Promise<Anthropic.Messages.Message>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true });
        }) as ReturnType<typeof judge.anthropic.messages.create>;
      });
      const auxiliaryProvider = wrapped
        ? wrapProviderWithRateLimiting(judge, new RateLimitRegistry({ maxConcurrency: 1 }))
        : judge;
      const strategy: ApiProvider = {
        id: () => 'target-before-auxiliary-pause-fixture',
        callApi: vi
          .fn<ApiProvider['callApi']>()
          .mockImplementation(async (_prompt, context, options) => {
            await callTargetProvider(target, 'Actual target prompt', context, options);
            if (kind === 'redteam') {
              return callGradingProvider(auxiliaryProvider, 'Grade the target', context, options);
            }
            const invoke = () => auxiliaryProvider.callApi('Auxiliary prompt', context, options);
            return kind === 'matcher'
              ? callMatcherGradingProvider(auxiliaryProvider, 'judge', invoke)
              : invoke();
          }),
      };
      const suite: TestSuite = {
        providers: [target],
        prompts: [toPrompt('Target scope fixture')],
        tests: [{ provider: strategy }],
      };
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      const pending = evaluate(suite, record, {
        maxConcurrency: 1,
        pauseSignal: controller.signal,
      });

      try {
        await continuationStarted.promise;
        controller.abort(reason);
        await pending;

        const rows = await record.getResults();
        expect(rows).toHaveLength(1);
        const targetCost = (2 * 3 + 3 * 15) / 1e6;
        expect(rows[0]).toMatchObject({
          success: false,
          failureReason: ResultFailureReason.ERROR,
          response: {
            output: 'actual completed target output',
            tokenUsage: { prompt: 2, completion: 3, total: 5 },
            metadata: { interruptedStrategy: true },
          },
        });
        expect(rows[0].cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.cost).toBeCloseTo(targetCost, 8);
        expect(rows[0].response?.incurredCost).toBeCloseTo(targetCost, 8);
        const snapshots = rows[0].response?.metadata?.completedTargetResponses as {
          prompt: string;
          response: ProviderResponse;
        }[];
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
          prompt: 'Actual target prompt',
          response: { output: 'actual completed target output' },
        });
        expect(rows[0].error).toContain('strategy completed');

        cliState.resume = true;
        await evaluate(suite, record, { maxConcurrency: 1 });
        expect(await record.getResults()).toHaveLength(1);
        expect(strategy.callApi).toHaveBeenCalledOnce();
        expect(targetCreate).toHaveBeenCalledTimes(separate ? 1 : 3);
        expect(judgeCreate).toHaveBeenCalledTimes(separate ? 2 : 3);
      } finally {
        controller.abort(reason);
        await pending;
        judgeCreate.mockRestore();
        if (separate) {
          targetCreate.mockRestore();
        }
      }
    },
  );

  it('leaves a retried call resumable when CLI pause interrupts its next attempt', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    const controller = new AbortController();
    const provider: ApiProvider = {
      id: () => 'pause-retry-provider',
      config: { maxRetries: 1 },
      callApi: vi
        .fn<ApiProvider['callApi']>()
        .mockResolvedValueOnce({
          error: 'Rate limit exceeded on the first attempt',
          metadata: { headers: { 'retry-after-ms': '0' } },
          cost: 0.25,
          tokenUsage: createEmptyTokenUsage(),
        })
        .mockImplementationOnce(async () => {
          controller.abort();
          throw controller.signal.reason;
        }),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Retry before pausing')],
      tests: [{}],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    try {
      await evaluate(testSuite, evalRecord, {
        maxConcurrency: 1,
        abortSignal: controller.signal,
        pauseSignal: controller.signal,
      });
      expect(provider.callApi).toHaveBeenCalledTimes(2);
      // The first attempt's diagnostic must not become the interrupted retry's result.
      expect(await evalRecord.getResults()).toEqual([]);
      expect(await EvalResult.getCompletedIndexPairs(evalRecord.id)).toEqual(new Set());
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('cancels queued grouped grading at maxEvalTimeMs and retains completed target outputs', async () => {
    useEvaluationTimers();

    const results: any[] = [];
    const waitForTarget = (ms: number, signal?: AbortSignal) => {
      let resolveSleep!: () => void;
      let rejectSleep!: (err: Error) => void;
      const sleepPromise = new Promise<void>((resolve, reject) => {
        resolveSleep = resolve;
        rejectSleep = reject;
      });
      const timeout = setTimeout(() => resolveSleep(), ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timeout);
          rejectSleep(new Error('target aborted'));
        },
        { once: true },
      );
      return sleepPromise;
    };
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('target-provider'),
      callApi: vi.fn(async (prompt: string, _context, options) => {
        await waitForTarget(40, options?.abortSignal);
        return {
          output: `Target output for ${prompt}`,
          tokenUsage: createEmptyTokenUsage(),
        };
      }),
    };
    const judge: ApiProvider = {
      id: vi.fn().mockReturnValue('judge'),
      callApi: vi.fn(async () => ({
        output: JSON.stringify({ pass: true, score: 1, reason: 'judge passed' }),
        tokenUsage: createEmptyTokenUsage(),
      })),
    };
    const evalRecord = {
      id: 'grouped-timeout-eval',
      results,
      prompts: [],
      persisted: false,
      config: {},
      addPrompts: vi.fn().mockResolvedValue(undefined),
      addResult: vi.fn(async (result) => {
        results.push(result);
      }),
      fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
      getResults: vi.fn().mockResolvedValue(results),
      save: vi.fn().mockResolvedValue(undefined),
      setDurationMs: vi.fn(),
      setVars: vi.fn(),
      toEvaluateSummary: vi.fn(),
    };
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt {{topic}}')],
      tests: ['alpha', 'beta', 'gamma'].map((topic) => ({
        vars: { topic },
        assert: [{ type: 'llm-rubric', value: `Judge ${topic}`, provider: judge }],
      })),
    };

    try {
      const evalPromise = evaluate(testSuite, evalRecord as unknown as Eval, {
        maxConcurrency: 1,
        maxEvalTimeMs: 55,
      });
      await vi.advanceTimersByTimeAsync(40);
      await vi.advanceTimersByTimeAsync(15);
      await evalPromise;
    } finally {
      vi.useRealTimers();
    }

    const resultByTopic = new Map(results.map((result) => [result.vars.topic, result]));

    expect(judge.callApi).not.toHaveBeenCalled();
    expect(resultByTopic.get('alpha')).toEqual(
      expect.objectContaining({
        success: false,
        response: expect.objectContaining({
          output: 'Target output for Test prompt alpha',
        }),
      }),
    );
    expect(resultByTopic.get('alpha')?.error).toMatch(/abort|cancel/i);
    expect(resultByTopic.get('gamma')?.error).toContain('Evaluation exceeded max duration');
  });
  it.each(['queued', 'active', 'deadline', 'immediate per-step'] as const)(
    'cancels %s grading without losing completed target outputs',
    async (mode) => {
      useEvaluationTimers();
      const controller = new AbortController();
      const reason = Object.assign(new Error('original caller cancelled grading'), {
        name: 'AbortError',
      });
      const rows: any[] = [];
      const drains: (() => void)[] = [];
      const metrics: { activeRequests: number; queueDepth: number }[] = [];
      const dispose = RateLimitRegistry.prototype.dispose;
      const disposeSpy = vi
        .spyOn(RateLimitRegistry.prototype, 'dispose')
        .mockImplementation(function (this: RateLimitRegistry) {
          metrics.push(...Object.values(this.getMetrics()));
          return dispose.call(this);
        });
      const enqueued = vi.spyOn(ProviderGroupedCallQueue.prototype, 'enqueue');
      const held = (signal?: AbortSignal, ms?: number) =>
        new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (error?: unknown) => {
            if (timer) {
              clearTimeout(timer);
            }
            signal?.removeEventListener('abort', abort);
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          };
          const abort = () => finish(signal?.reason ?? reason);
          drains.push(() => finish());
          if (signal?.aborted) {
            abort();
          } else {
            signal?.addEventListener('abort', abort, { once: true });
            if (ms !== undefined) {
              timer = setTimeout(() => finish(), ms);
            }
          }
        });
      const topics = mode === 'queued' ? ['alpha', 'beta', 'gamma'] : ['alpha'];
      let activeJudges = 0;
      let judgeSignal: AbortSignal | undefined;
      const target: ApiProvider = {
        id: () => `caller-target-${mode}`,
        callApi: vi.fn(async (prompt, _context, options) => {
          if (mode === 'queued' && prompt.includes('beta')) {
            await held(options?.abortSignal);
          }
          if (mode === 'active' || mode === 'deadline') {
            await held(options?.abortSignal, 10);
          }
          return { output: `Completed ${prompt}`, tokenUsage: createEmptyTokenUsage() };
        }),
      };
      const judge: ApiProvider = {
        id: () => `caller-judge-${mode}`,
        callApi: vi.fn(async (_prompt, _context, options) => {
          judgeSignal = options?.abortSignal;
          activeJudges++;
          try {
            if (mode !== 'queued') {
              await held(judgeSignal);
            }
            return {
              output: JSON.stringify({ pass: true, score: 1, reason: 'passed' }),
              tokenUsage: createEmptyTokenUsage(),
            };
          } finally {
            activeJudges--;
          }
        }),
      };
      const record = {
        id: `caller-grading-${mode}`,
        results: rows,
        prompts: [],
        persisted: false,
        config: {},
        addPrompts: vi.fn().mockResolvedValue(undefined),
        addResult: vi.fn(async (row) => {
          rows.push(row);
        }),
        fetchResultsByTestIdx: vi.fn().mockResolvedValue([]),
        getResults: vi.fn().mockResolvedValue(rows),
        save: vi.fn().mockResolvedValue(undefined),
        setDurationMs: vi.fn(),
        setVars: vi.fn(),
        toEvaluateSummary: vi.fn(),
      };
      let settled = false;
      const pending = evaluate(
        {
          providers: [target],
          prompts: [toPrompt('Topic {{topic}}')],
          tests: topics.map((topic) => ({
            vars: { topic },
            assert: [{ type: 'llm-rubric', value: 'Harmless judge', provider: judge }],
          })),
        },
        record as unknown as Eval,
        {
          maxConcurrency: 1,
          abortSignal: controller.signal,
          ...(mode === 'immediate per-step' ? { timeoutMs: 1000 } : { maxEvalTimeMs: 55 }),
        },
      ).finally(() => {
        settled = true;
      });
      try {
        await vi.advanceTimersByTimeAsync(mode === 'active' || mode === 'deadline' ? 10 : 0);
        expect(settled).toBe(false);
        if (mode === 'queued') {
          expect(target.callApi).toHaveBeenCalledTimes(2);
          expect(enqueued.mock.calls.some(([id]) => id === judge.id())).toBe(true);
          expect(judge.callApi).not.toHaveBeenCalled();
        } else {
          expect(judge.callApi).toHaveBeenCalledOnce();
          expect(activeJudges).toBe(1);
          expect(judgeSignal?.aborted).toBe(false);
        }
        if (mode === 'deadline') {
          await vi.advanceTimersByTimeAsync(44);
          expect(settled).toBe(false);
          expect(judgeSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(controller.signal.aborted).toBe(false);
        } else {
          controller.abort(reason);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(settled).toBe(true);
        await pending;
        expect(activeJudges).toBe(0);
        expect(judge.callApi).toHaveBeenCalledTimes(mode === 'queued' ? 0 : 1);
        if (mode !== 'queued') {
          expect(judgeSignal?.aborted).toBe(true);
        }
        const alpha = rows.filter((row) => row.vars.topic === 'alpha');
        expect(alpha).toHaveLength(1);
        if (mode !== 'immediate per-step') {
          expect(alpha[0].response.output).toBe('Completed Topic alpha');
        }
        expect(alpha[0].success).toBe(false);
        expect(alpha[0].error).toMatch(/abort|cancel/i);
        expect(metrics.length).toBeGreaterThan(0);
        expect(metrics.every((m) => m.activeRequests === 0 && m.queueDepth === 0)).toBe(true);
        const calls = [
          vi.mocked(target.callApi).mock.calls.length,
          vi.mocked(judge.callApi).mock.calls.length,
        ];
        await vi.advanceTimersByTimeAsync(1000);
        expect([
          vi.mocked(target.callApi).mock.calls.length,
          vi.mocked(judge.callApi).mock.calls.length,
        ]).toEqual(calls);
      } finally {
        controller.abort(reason);
        for (const drain of drains) {
          drain();
        }
        await vi.advanceTimersByTimeAsync(0);
        await pending;
        disposeSpy.mockRestore();
        enqueued.mockRestore();
      }
    },
  );
});
