import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { runEval } from '../../src/evaluator';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { type ApiProvider, type CallApiContextParams } from '../../src/types/index';

const createInitialRunOptions = () => ({
  delay: 0,
  testIdx: 0,
  promptIdx: 0,
  repeatIndex: 0,
  isRedteam: false,
});

describe('runEval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await clearCache();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const mockProvider: ApiProvider = {
    id: vi.fn().mockReturnValue('test-provider'),
    callApi: vi.fn().mockResolvedValue({
      output: 'Test output',
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    }),
  };

  const defaultOptions = createInitialRunOptions();

  it('should not load file references from registers', async () => {
    const results = await runEval({
      ...defaultOptions,
      provider: mockProvider,
      prompt: {
        raw: 'Using {{ savedText }} {{ savedValue.path }} {{ savedTemplate }}',
        label: 'test-label',
      },
      test: { vars: { sensitive: 'local value' } },
      conversations: {},
      registers: {
        savedText: 'file:///nonexistent/secret.txt',
        savedValue: { path: 'file:///nonexistent/secret.txt' },
        savedTemplate: '{{ sensitive }}',
      },
    });

    expect(results[0].success).toBe(true);
    expect(mockProvider.callApi).toHaveBeenCalledWith(
      'Using file:///nonexistent/secret.txt file:///nonexistent/secret.txt {{ sensitive }}',
      expect.anything(),
      undefined,
    );
  });

  it('should not load file references from registers during strategy re-renders to an agentic target', async () => {
    let targetPromptReceived = '';
    const agenticTarget: ApiProvider = {
      id: vi.fn().mockReturnValue('agentic-target'),
      callApi: vi.fn().mockImplementation(async (prompt: string) => {
        targetPromptReceived = prompt;
        return {
          output: 'target response',
          tokenUsage: { total: 5, prompt: 3, completion: 2, cached: 0, numRequests: 1 },
        };
      }),
    };

    const redteamStrategyProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('promptfoo:redteam:iterative'),
      callApi: vi
        .fn()
        .mockImplementation(async (_prompt: string, context?: CallApiContextParams) => {
          if (!context?.prompt) {
            throw new Error('Expected a prompt to re-render');
          }
          // Redteam iterative provider re-renders prompt with injectVar and updated vars
          const updatedVars = {
            ...context.vars,
            prompt: 'fixture attack',
          };
          const rendered = await renderPrompt(
            context.prompt,
            updatedVars,
            context.filters,
            agenticTarget,
            ['prompt'],
          );
          return agenticTarget.callApi(rendered, context);
        }),
    };

    const registers = {
      saved: { report: 'file:///nonexistent/canary.txt' },
      savedText: 'file:///nonexistent/canary.txt',
      savedTemplate: '{{ sensitive }}',
    };

    const results = await runEval({
      ...defaultOptions,
      provider: redteamStrategyProvider,
      prompt: {
        raw: '{{prompt}}|{{saved.report}}|{{savedText}}|{{savedTemplate}}',
        label: 'canary-prompt',
      },
      test: {
        vars: { prompt: 'initial prompt', sensitive: 'local value' },
      },
      conversations: {},
      registers,
    });

    expect(results[0].success).toBe(true);
    expect(targetPromptReceived).toBe(
      'fixture attack|file:///nonexistent/canary.txt|file:///nonexistent/canary.txt|{{ sensitive }}',
    );
  });
});
