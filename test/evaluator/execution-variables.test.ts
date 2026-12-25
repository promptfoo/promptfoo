import { randomUUID } from 'crypto';

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe as describeEvaluator,
  expect,
  it,
  vi,
} from 'vitest';
import { __resetPromptConversationCacheForTests, evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { type ApiProvider, type TestSuite } from '../../src/types/index';
import { toPrompt } from './helpers';

beforeAll(async () => {
  await runDbMigrations();
});

beforeEach(() => {
  __resetPromptConversationCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describeEvaluator('evaluator execution control', () => {
  type ConcurrencyProbe = {
    maxActiveCalls: number;
    callApi: ReturnType<typeof vi.fn>;
  };

  async function runConcurrencyProbe(
    rawPrompt: string,
    testCount = 4,
    providerOverrides: Partial<ApiProvider> = {},
    nunjucksFilters?: TestSuite['nunjucksFilters'],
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
      nunjucksFilters,
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    // Advance the fallback deterministically instead of relying on wall-clock
    // scheduling, so a slow CI runner cannot serialize parallel calls.
    vi.useFakeTimers();
    const evaluation = evaluate(testSuite, evalRecord, { maxConcurrency: targetConcurrency });
    await vi.advanceTimersByTimeAsync(1000);
    await evaluation;

    expect(callApi).toHaveBeenCalledTimes(testCount);
    // Release the barrier if it's still held (e.g. serial path never tripped it).
    releaseHold?.();
    // Suppress unused-variable lint noise for holdPromise.
    holdPromise = holdPromise.then(() => undefined);
    return { maxActiveCalls, callApi };
  }

  it('forces concurrency to 1 when a configured built-in filter override reads history', async () => {
    const prompt = "{% macro h(x=_conversation) %}{{x}}{% endmacro %}{{h('warmup')}}{{h|upper}}";
    const { maxActiveCalls } = await runConcurrencyProbe(
      prompt,
      4,
      {},
      {
        upper: (f: () => string) => f(),
      },
    );

    expect(maxActiveCalls).toBe(1);
  });

  it('keeps JSON string scopes separate when detecting conversation references', async () => {
    const prompt = JSON.stringify({
      a: '{% if true %}{% set _conversation=0 %}{% else %}{% set _conversation=0 %}{% endif %}',
      b: '{{_conversation}}',
    });
    const { maxActiveCalls } = await runConcurrencyProbe(prompt, 2);

    expect(maxActiveCalls).toBe(1);
  });

  it('detects conversation references in serialized JSON leaf strings', async () => {
    const prompt = JSON.stringify({ content: '{"{{_conversation|length}}":"x"}' });
    const { maxActiveCalls } = await runConcurrencyProbe(prompt, 2);

    expect(maxActiveCalls).toBe(1);
  });
});
