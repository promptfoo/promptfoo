import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluate, PromptSuggestionsRejectedError } from '../src/evaluator';
import logger from '../src/logger';
import Eval from '../src/models/eval';
import { getDefaultProviders } from '../src/providers/defaults';
import { EchoProvider } from '../src/providers/echo';
import { providerRegistry } from '../src/providers/providerRegistry';
import { generatePrompts } from '../src/suggestions';
import { promptYesNo } from '../src/util/readline';
import { createMockProvider } from './factories/provider';
import { createDeferred } from './util/utils';

import type { InternalEvaluateOptions } from '../src/types/internal';

vi.mock('../src/providers/defaults', () => ({ getDefaultProviders: vi.fn() }));
vi.mock('../src/util/readline', () => ({ promptYesNo: vi.fn() }));

let provider: ReturnType<typeof createMockProvider>;
beforeEach(() => {
  provider = createMockProvider({ id: 'suggestions' });
  const decoy = createMockProvider({ response: { error: 'wrong role' } });
  vi.mocked(getDefaultProviders).mockResolvedValue({
    embeddingProvider: decoy,
    gradingJsonProvider: decoy,
    gradingProvider: decoy,
    moderationProvider: decoy,
    suggestionsProvider: provider,
    synthesizeProvider: decoy,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('generatePrompts', () => {
  it('derives totals from partial usage and retains usage from thrown failures', async () => {
    vi.mocked(provider.callApi)
      .mockResolvedValueOnce({
        output: 'Variant',
        tokenUsage: { prompt: 7, completion: 3 },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('generation failed'), {
          tokenUsage: { prompt: 4, completion: 2 },
        }),
      );

    const result = await generatePrompts('Original', 2);

    expect(result.prompts).toEqual(['Variant']);
    expect(result.tokensUsed).toMatchObject({
      total: 16,
      prompt: 11,
      completion: 5,
      numRequests: 2,
    });
  });

  it('keeps cached suggestion usage separate from newly incurred usage', async () => {
    vi.mocked(provider.callApi)
      .mockResolvedValueOnce({
        output: 'Cached variant',
        cached: true,
        tokenUsage: { cached: 10, total: 0, numRequests: 0 },
      })
      .mockResolvedValueOnce({
        output: 'Fresh variant',
        tokenUsage: { prompt: 4, completion: 1 },
      });

    const result = await generatePrompts('Original', 2);

    expect(result.tokensUsed).toMatchObject({
      total: 15,
      cached: 10,
      numRequests: 2,
      incurredTokenUsage: { total: 5, cached: 0, numRequests: 1 },
    });
  });

  it('retains billed usage when every suggestion throws', async () => {
    vi.mocked(provider.callApi).mockRejectedValue(
      Object.assign(new Error('failed after generation'), {
        tokenUsage: { total: 6, prompt: 4, completion: 2 },
      }),
    );

    const result = await generatePrompts('Original', 2);

    expect(result.prompts).toBeUndefined();
    expect(result.error).toContain('failed after generation');
    expect(result.tokensUsed).toMatchObject({ total: 12, numRequests: 2 });
  });

  it('counts completed suggestion requests when the provider omits token counts', async () => {
    provider.callApi.mockResolvedValue({ output: 'Variant' });

    const result = await generatePrompts('Original', 2);

    expect(result.tokensUsed).toMatchObject({ total: 0, numRequests: 2 });
  });

  it('skips provider resolution for an already-cancelled request', async () => {
    const reason = new Error('stop suggestions');
    await expect(generatePrompts('Original prompt', 1, AbortSignal.abort(reason))).rejects.toBe(
      reason,
    );
    expect(getDefaultProviders).not.toHaveBeenCalled();
  });

  it('keeps a standalone suggestions provider open when a concurrent evaluation finishes', async () => {
    const started = createDeferred<void>();
    const finish = createDeferred<void>();
    const resource = Object.assign(provider, { shutdown: vi.fn(async () => {}) });
    provider.callApi.mockImplementation(async () => {
      started.resolve();
      await finish.promise;
      return { output: 'variant' };
    });
    providerRegistry.register(resource);
    const generating = generatePrompts('original', 1);
    try {
      await started.promise;
      await providerRegistry.withEvaluation(() =>
        providerRegistry.withProvider(provider, async () => {}),
      );
      expect(resource.shutdown).not.toHaveBeenCalled();
      finish.resolve();
      await expect(generating).resolves.toMatchObject({ prompts: ['variant'] });
      await nextTurn();
      expect(resource.shutdown).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      await Promise.allSettled([generating]);
      providerRegistry.unregister(resource);
    }
  });

  it('cancels a request waiting for a reused provider without dispatching after cleanup', async () => {
    const cleanupStarted = createDeferred<void>();
    const finish = createDeferred<void>();
    provider.cleanupAfterEvaluation = async () => {
      cleanupStarted.resolve();
      await finish.promise;
    };
    const preceding = providerRegistry.withEvaluation(() =>
      providerRegistry.cleanupWhenIdle([provider]),
    );
    await cleanupStarted.promise;
    const controller = new AbortController();
    const reason = new Error('stop queued suggestions');
    const generating = providerRegistry.withEvaluation(() =>
      generatePrompts('Original prompt', 2, controller.signal),
    );
    try {
      await nextTurn();
      expect(getDefaultProviders).toHaveBeenCalledOnce();
      controller.abort(reason);
      await expect(generating).rejects.toBe(reason);
      finish.resolve();
      await preceding;
      await nextTurn();
      expect(provider.callApi).not.toHaveBeenCalled();
    } finally {
      controller.abort(reason);
      finish.resolve();
      await Promise.allSettled([preceding, generating]);
    }
  });

  it.each([0, 1.5, Number.NaN, 51])(
    'rejects invalid count %s before requesting a provider',
    async (num) => {
      const result = await generatePrompts('seed', num);
      expect(result.error).toContain('integer between 1 and 50');
      expect(result.prompts).toBeUndefined();
      expect(result.tokensUsed.total).toBe(0);
      expect(getDefaultProviders).not.toHaveBeenCalled();
    },
  );

  it('preserves request order and charges for partial failures', async () => {
    const first = createDeferred<void>();
    provider.callApi
      .mockImplementationOnce(async () => {
        await first.promise;
        return { output: 'first', tokenUsage: { prompt: 2, completion: 1, total: 3 } };
      })
      .mockResolvedValueOnce({ error: 'billed rejection', tokenUsage: { prompt: 5, total: 5 } })
      .mockRejectedValueOnce(new Error('transport lost'))
      .mockImplementationOnce(async () => {
        first.resolve();
        return { output: 'last', tokenUsage: { prompt: 7, completion: 3, total: 10 } };
      });
    const log = vi.spyOn(logger, 'warn');
    const result = await generatePrompts('seed {{text}}', 4);
    expect(result.prompts).toEqual(['first', 'last']);
    expect(result.error).toBeUndefined();
    expect(result.tokensUsed).toMatchObject({ prompt: 14, completion: 4, total: 18 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Generated 2/4 prompt variants'));
  });

  it('attributes each returned, thrown or empty failure to its variant', async () => {
    provider.callApi
      .mockResolvedValueOnce({ error: 'denied', tokenUsage: { prompt: 2, total: 2 } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ output: '' });
    const result = await generatePrompts('seed', 3);
    expect(result.prompts).toBeUndefined();
    expect(result.error).toBe('Variant 1: denied; Variant 2: offline; Variant 3: Unknown error');
    expect(result.tokensUsed.total).toBe(2);
  });
});

describe('evaluation with suggested prompts', () => {
  const target = new EchoProvider();
  const ask = vi.mocked(promptYesNo);
  function run(options: InternalEvaluateOptions = {}) {
    return evaluate(
      {
        providers: [target],
        prompts: [
          { raw: 'seed {{text}}', label: 'original' },
          { raw: 'other', label: 'other' },
        ],
        tests: [{ vars: { text: 'green' } }],
      },
      new Eval({}, { persisted: false }),
      { eventSource: 'library', maxConcurrency: 1, generateSuggestions: true, ...options },
    );
  }
  beforeEach(() => {
    const previous = process.exitCode;
    process.exitCode = 7;
    vi.spyOn(target, 'callApi');
    ask.mockReset().mockResolvedValue(false);
    return () => {
      process.exitCode = previous;
    };
  });

  it.each([
    [undefined, 1],
    [51, 50],
  ] as const)(
    'preserves the host exit code after declining all suggestions (requested %s)',
    async (suggestionsCount, count) => {
      await expect(run({ suggestionsCount })).rejects.toBeInstanceOf(
        PromptSuggestionsRejectedError,
      );
      expect(provider.callApi).toHaveBeenCalledTimes(count);
      expect(ask).toHaveBeenCalledTimes(count);
      expect(target.callApi).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(7);
    },
  );

  it('fails the CLI after declining the one fallback variation for a count of zero', async () => {
    await run({ eventSource: 'cli', suggestionsCount: 0 });
    expect(provider.callApi).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
    expect(target.callApi).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each(['caller', 'deadline'] as const)(
    'stops active and queued requests on %s before asking for approval',
    async (source) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const controller = new AbortController();
      const reason = new Error('stop active suggestions');
      provider.callApi.mockImplementation(async () => {
        started.resolve();
        await release.promise;
        return { output: 'late' };
      });
      const options =
        source === 'caller' ? { abortSignal: controller.signal } : { maxEvalTimeMs: 100 };
      const generating = run({ suggestionsCount: 8, ...options }).catch((error) => error);
      try {
        await started.promise;
        await vi.advanceTimersByTimeAsync(99);
        const signals = provider.callApi.mock.calls.map((call) => call[2]?.abortSignal);
        expect(signals.map((signal) => signal?.aborted)).toEqual([false, false, false, false]);
        if (source === 'caller') {
          controller.abort(reason);
        } else {
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(signals.every((signal) => signal?.aborted)).toBe(true);
        expect(await generating).toEqual(
          source === 'caller' ? reason : expect.objectContaining({ name: 'AbortError' }),
        );
      } finally {
        release.resolve();
        await generating;
      }
      await nextTurn();
      expect(provider.callApi).toHaveBeenCalledTimes(4);
      expect(ask).not.toHaveBeenCalled();
      expect(target.callApi).not.toHaveBeenCalled();
    },
  );
});
