import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluate, PromptSuggestionsRejectedError } from '../../src/evaluator';
import { evaluate as evaluateLibrary } from '../../src/index';
import Eval from '../../src/models/eval';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import { generatePrompts } from '../../src/suggestions';
import { promptYesNo } from '../../src/util/readline';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createMockProvider } from '../factories/provider';

import type { TestSuite } from '../../src/types';

vi.mock('../../src/suggestions', () => ({
  generatePrompts: vi.fn(),
}));

vi.mock('../../src/util/readline', () => ({
  promptYesNo: vi.fn(),
}));

describe('generated prompt selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generatePrompts).mockResolvedValue({
      prompts: ['Generated prompt'],
      tokensUsed: createEmptyTokenUsage(),
    });
    vi.mocked(promptYesNo).mockResolvedValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  function createTestSuite(): TestSuite {
    return {
      providers: [createMockProvider()],
      prompts: [{ raw: 'Original prompt', label: 'Original prompt' }],
      tests: [{}],
    };
  }

  it.each(['generation', 'approval'])('cancels while waiting for %s', async (stage) => {
    const controller = new AbortController();
    const reason = new Error('cancel approval');
    const selectPrompt = () =>
      new Promise<never>(() => queueMicrotask(() => controller.abort(reason)));
    if (stage === 'generation') {
      vi.mocked(generatePrompts).mockImplementationOnce(selectPrompt);
    }
    await expect(
      evaluate(
        createTestSuite(),
        new Eval({}),
        {
          abortSignal: controller.signal,
          generateSuggestions: true,
        },
        { ...nodeEvaluatorRuntime, selectPrompt },
      ),
    ).rejects.toBe(reason);
  });

  it.each(['library', 'web', 'mcp'] as const)(
    'rejects generated prompts without an approval hook for %s callers',
    async (eventSource) => {
      const previousExitCode = process.exitCode;
      const testSuite = createTestSuite();
      const record = new Eval({});
      await expect(
        evaluate(testSuite, record, {
          eventSource,
          generateSuggestions: true,
        }),
      ).rejects.toBeInstanceOf(PromptSuggestionsRejectedError);
      expect(testSuite.prompts.map((prompt) => prompt.raw)).toEqual(['Original prompt']);
      expect(record.results).toHaveLength(0);
      expect(generatePrompts).not.toHaveBeenCalled();
      expect(promptYesNo).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(previousExitCode);
    },
  );

  it('lets the public library API evaluate only the variants its caller approves', async () => {
    const previousExitCode = process.exitCode;
    const suite = {
      providers: ['echo'],
      prompts: ['Original prompt'],
      tests: [{ assert: [{ type: 'contains' as const, value: 'prompt' }] }],
    };
    const options = { cache: false, generateSuggestions: true, suggestionsCount: 2 };
    await expect(evaluateLibrary(suite, options)).rejects.toBeInstanceOf(
      PromptSuggestionsRejectedError,
    );
    expect(generatePrompts).not.toHaveBeenCalled();

    vi.mocked(generatePrompts).mockResolvedValueOnce({
      prompts: ['Rejected prompt', 'Approved prompt'],
      tokensUsed: createEmptyTokenUsage(),
    });
    const selectPrompt = vi.fn((prompt: string) => Promise.resolve(prompt === 'Approved prompt'));
    const record = await evaluateLibrary(suite, { ...options, selectPrompt });

    expect(selectPrompt.mock.calls).toEqual([['Rejected prompt'], ['Approved prompt']]);
    expect(record.prompts.map((prompt) => prompt.raw)).toEqual([
      'Original prompt',
      'Approved prompt',
    ]);
    expect(record.results).toHaveLength(2);
    expect(record.results.every((result) => result.success)).toBe(true);
    expect(promptYesNo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(previousExitCode);
  });

  it('keeps the original prompt list when approval fails partway through', async () => {
    const testSuite = createTestSuite();
    const failure = new Error('selector failed');
    vi.mocked(generatePrompts).mockResolvedValueOnce({
      prompts: ['Approved prompt', 'Next prompt'],
      tokensUsed: createEmptyTokenUsage(),
    });
    const selectPrompt = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(failure);

    await expect(
      evaluate(
        testSuite,
        new Eval({}),
        { generateSuggestions: true, suggestionsCount: 2 },
        {
          ...nodeEvaluatorRuntime,
          selectPrompt,
        },
      ),
    ).rejects.toBe(failure);
    expect(testSuite.prompts.map((prompt) => prompt.raw)).toEqual(['Original prompt']);
  });

  it('lets explicit runtimes reject suggestions without changing exit policy', async () => {
    const previousExitCode = process.exitCode;
    await expect(
      evaluate(
        createTestSuite(),
        new Eval({}),
        {
          eventSource: 'library',
          generateSuggestions: true,
        },
        { ...nodeEvaluatorRuntime, selectPrompt: async () => false },
      ),
    ).rejects.toBeInstanceOf(PromptSuggestionsRejectedError);
    expect(promptYesNo).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(previousExitCode);
  });

  it('preserves the selector receiver and keeps approved prompts local to the run', async () => {
    const runtime = {
      ...nodeEvaluatorRuntime,
      allowed: new Set(['Generated prompt']),
      async selectPrompt(prompt: string) {
        return this.allowed.has(prompt);
      },
    };
    const suite = createTestSuite();
    const approved = await evaluate(suite, new Eval({}), { generateSuggestions: true }, runtime);
    const subsequent = await evaluate(suite, new Eval({}), {});
    expect(approved.prompts.map((prompt) => prompt.raw)).toEqual([
      'Original prompt',
      'Generated prompt',
    ]);
    expect(subsequent.prompts.map((prompt) => prompt.raw)).toEqual(['Original prompt']);
    expect(promptYesNo).not.toHaveBeenCalled();
  });

  it('preserves generator error identity', async () => {
    const failure = new Error('fixture generation failure');
    vi.mocked(generatePrompts).mockRejectedValueOnce(failure);
    await expect(
      evaluate(createTestSuite(), new Eval({}), {
        eventSource: 'cli',
        generateSuggestions: true,
      }),
    ).rejects.toBe(failure);
  });

  it('preserves the CLI exit code when all suggested prompts are rejected', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await evaluate(createTestSuite(), new Eval({}), {
        eventSource: 'cli',
        generateSuggestions: true,
      });

      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('does not throw or mutate process.exitCode when the user accepts a suggestion', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.mocked(promptYesNo).mockResolvedValue(true);

    try {
      const testSuite = createTestSuite();
      const record = new Eval({});
      await expect(
        evaluate(testSuite, record, {
          eventSource: 'cli',
          generateSuggestions: true,
        }),
      ).resolves.toBeDefined();
      expect(promptYesNo).toHaveBeenCalledWith(
        'Generated prompt\nDo you want to test this prompt?',
        false,
      );
      expect(record.prompts).toHaveLength(2);
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    [3, 3],
    [undefined, 1],
    [1_000, 50],
    [0, 1],
  ])('normalizes suggestionsCount=%s to %s', async (suggestionsCount, expected) => {
    await evaluate(
      createTestSuite(),
      new Eval({}),
      { eventSource: 'library', generateSuggestions: true, suggestionsCount },
      { ...nodeEvaluatorRuntime, selectPrompt: async () => true },
    );
    expect(generatePrompts).toHaveBeenCalledWith('Original prompt', expected, undefined);
  });

  it('passes caller cancellation to prompt generation before asking for approval', async () => {
    const controller = new AbortController();
    const reason = new Error('stop prompt suggestions');
    let started!: () => void;
    const generating = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(generatePrompts).mockImplementation(async (_prompt, _num, signal) => {
      started();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const evaluation = evaluate(
      createTestSuite(),
      new Eval({}),
      {
        eventSource: 'library',
        generateSuggestions: true,
        abortSignal: controller.signal,
      },
      { ...nodeEvaluatorRuntime, selectPrompt: promptYesNo },
    );
    const rejection = expect(evaluation).rejects.toBe(reason);
    try {
      await generating;
      expect(generatePrompts).toHaveBeenCalledWith('Original prompt', 1, controller.signal);
      controller.abort(reason);
      await rejection;
      expect(promptYesNo).not.toHaveBeenCalled();
    } finally {
      controller.abort(reason);
      await Promise.allSettled([evaluation]);
    }
  });

  it('passes the global timeout to prompt generation and stops before asking for approval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let observedSignal: AbortSignal | undefined;
    let started!: () => void;
    const generating = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(generatePrompts).mockImplementation(async (_prompt, _num, signal) => {
      observedSignal = signal;
      started();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const evaluation = evaluate(
      createTestSuite(),
      new Eval({}),
      {
        eventSource: 'library',
        generateSuggestions: true,
        maxEvalTimeMs: 100,
      },
      { ...nodeEvaluatorRuntime, selectPrompt: promptYesNo },
    );
    const rejection = expect(evaluation).rejects.toMatchObject({ name: 'AbortError' });
    try {
      await generating;
      expect(observedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
      expect(observedSignal?.aborted).toBe(true);
      expect(promptYesNo).not.toHaveBeenCalled();
    } finally {
      await vi.advanceTimersByTimeAsync(100);
      await Promise.allSettled([evaluation]);
      vi.useRealTimers();
    }
  });
});
