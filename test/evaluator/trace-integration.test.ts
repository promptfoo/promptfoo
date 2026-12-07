import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { evaluate, runEval } from '../../src/evaluator';
import logger from '../../src/logger';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import * as agentWorkspace from '../../src/providers/agentWorkspace';
import { getGraderById } from '../../src/redteam/graders';
import { resolveTracingOptions } from '../../src/redteam/providers/tracingOptions';
import { getProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import * as evaluatorTracing from '../../src/tracing/evaluatorTracing';
import { getTraceStore } from '../../src/tracing/store';
import { ResultFailureReason } from '../../src/types/index';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { EvaluatorRuntime } from '../../src/evaluator/runtime';
import type Eval from '../../src/models/eval';
import type EvalResult from '../../src/models/evalResult';
import type {
  ApiProvider,
  EvaluateOptions,
  RunEvalOptions,
  TestSuite,
} from '../../src/types/index';

const createTraceProviderConfig = () => ({
  id: 'mock-provider',
  response: { output: 'Test response', tokenUsage: {} },
});

const createSerialOptions = () => ({
  maxConcurrency: 1,
});

const createTracingContext = () => ({
  tracingEnabled: true,
  evaluationId: 'test-eval-id',
});

// Mock dependencies
vi.mock('../../src/telemetry', () => ({
  default: { record: vi.fn() },
}));
vi.mock('../../src/tracing/store');
const mockFlushOtel = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockFetchTraceContext = vi.hoisted(() => vi.fn());
const mockInitializeOtel = vi.hoisted(() => vi.fn());
const mockShutdownOtel = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../../src/tracing/otelSdk', () => ({
  flushOtel: mockFlushOtel,
  initializeOtel: mockInitializeOtel,
  shutdownOtel: mockShutdownOtel,
}));

vi.mock('../../src/tracing/otlpReceiver', () => ({
  startOTLPReceiver: vi.fn(),
  stopOTLPReceiver: vi.fn(),
}));

vi.mock('../../src/tracing/traceContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/tracing/traceContext')>()),
  fetchTraceContext: mockFetchTraceContext,
}));

// Mock evaluatorTracing module
vi.mock('../../src/tracing/evaluatorTracing', () => ({
  generateTraceId: vi.fn(() => 'abcdef1234567890abcdef1234567890'),
  generateSpanId: vi.fn(() => '0123456789abcdef'),
  generateTraceparent: vi.fn((traceId, spanId) => `00-${traceId}-${spanId}-01`),
  generateTraceContextIfNeeded: vi.fn(),
  startOtlpReceiverIfNeeded: vi.fn(),
  stopOtlpReceiverIfNeeded: vi.fn(),
  isOtlpReceiverStarted: vi.fn(() => false),
  isTracingEnabled: vi.fn((test) => test.metadata?.tracingEnabled === true),
}));

describe('evaluator trace integration', () => {
  const mockTraceStore = {
    createTrace: vi.fn(),
    getTrace: vi.fn(),
  };

  const mockEval = {
    id: 'test-eval-id',
    addResult: vi.fn(),
    addPrompts: vi.fn(),
    fetchResultsByTestIdx: vi.fn(),
    setVars: vi.fn(),
    setDurationMs: vi.fn(),
    results: [],
    prompts: [],
    persisted: false,
    config: {
      outputPath: undefined,
    },
  } as unknown as Eval;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(evaluatorTracing.startOtlpReceiverIfNeeded).mockResolvedValue(false);
    (getTraceStore as Mock).mockReturnValue(mockTraceStore);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([true, false])(
    'honors the evaluation deadline while tracing startup is blocked (late acquisition=%s)',
    async (acquired) => {
      vi.useFakeTimers();
      let finishStartup!: (value: boolean) => void;
      const startup = new Promise<boolean>((resolve) => {
        finishStartup = resolve;
      });
      vi.mocked(evaluatorTracing.startOtlpReceiverIfNeeded).mockReturnValueOnce(startup);
      vi.mocked(evaluatorTracing.stopOtlpReceiverIfNeeded).mockResolvedValue(undefined);
      const settled = vi.fn();
      const result = evaluate(
        { providers: [], prompts: [], tests: [], tracing: { enabled: true } },
        mockEval,
        { maxEvalTimeMs: 25 },
      )
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        .then((value) => {
          settled(value);
          return value;
        });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluatorTracing.startOtlpReceiverIfNeeded).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(25);
        expect(settled).toHaveBeenCalledOnce();
        expect(await result).toMatchObject({
          error: expect.objectContaining({ name: 'AbortError' }),
        });
        expect(mockInitializeOtel).not.toHaveBeenCalled();
        finishStartup(acquired);
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluatorTracing.stopOtlpReceiverIfNeeded).toHaveBeenCalledWith(
          acquired,
          mockEval.id,
        );
      } finally {
        finishStartup(acquired);
        await vi.runAllTimersAsync();
        await result;
        vi.useRealTimers();
      }
    },
  );

  it('passes published tracing defaults to receiver startup for direct evaluator callers', async () => {
    const provider = { id: 'tempo', endpoint: 'https://tempo.example.test' } as const;
    const tracing = { enabled: true, otlp: { http: {} }, provider };
    const testSuite: TestSuite = {
      providers: [],
      prompts: [],
      tests: [],
      tracing: tracing as TestSuite['tracing'],
    };
    const runtime: EvaluatorRuntime<Eval, EvalResult> = {
      ...nodeEvaluatorRuntime,
      resolveRuntimeTestSuite: (suite) => suite,
    };

    await evaluate(testSuite, mockEval, {}, runtime);

    const evaluated = vi.mocked(evaluatorTracing.startOtlpReceiverIfNeeded).mock.calls[0][0];
    expect(evaluated.tracing?.otlp?.http).toEqual({
      enabled: true,
      port: 4318,
      host: '127.0.0.1',
      acceptFormats: ['json', 'protobuf'],
    });
    expect(evaluated.tracing?.provider).toBe(provider);
    expect(tracing.otlp.http).toEqual({});
  });

  it('should pass traceId through to assertions when tracing is enabled', async () => {
    // Mock trace creation and retrieval
    const testTraceId = 'abcdef1234567890abcdef1234567890';
    mockTraceStore.createTrace.mockResolvedValue(undefined);
    mockTraceStore.getTrace.mockResolvedValue({
      traceId: testTraceId,
      spans: [
        {
          spanId: 'test-span',
          name: 'test.operation',
          startTime: 1000,
          endTime: 2000,
        },
      ],
    });

    // Mock generateTraceContextIfNeeded
    vi.mocked(evaluatorTracing.generateTraceContextIfNeeded).mockResolvedValue({
      traceparent: `00-${testTraceId}-0123456789abcdef-01`,
      evaluationId: 'test-eval-id',
      testCaseId: 'test-case-id',
    });

    const testSuite: TestSuite = {
      providers: [createMockProvider(createTraceProviderConfig())],
      prompts: [{ raw: 'Test prompt', label: 'test' }],
      tests: [
        {
          vars: { input: 'test' },
          metadata: createTracingContext(),
          assert: [
            {
              type: 'javascript',
              value: `
                // Verify trace data is available
                if (!context.trace) return false;
                return context.trace.spans.length > 0 &&
                       context.trace.spans[0].name === 'test.operation';
              `,
            },
          ],
        },
      ],
      tracing: {
        enabled: true,
        otlp: {
          http: {
            enabled: true,
            port: 4318,
            host: '0.0.0.0',
            acceptFormats: ['protobuf'],
          },
        },
      },
    };

    const options: EvaluateOptions = createSerialOptions();

    // Run evaluation
    await evaluate(testSuite, mockEval, options);

    // Verify trace context was generated
    expect(evaluatorTracing.generateTraceContextIfNeeded).toHaveBeenCalled();
    expect(evaluatorTracing.startOtlpReceiverIfNeeded).toHaveBeenCalledWith(
      testSuite,
      'test-eval-id',
    );

    // Verify trace was fetched for assertion
    expect(mockTraceStore.getTrace).toHaveBeenCalledWith(testTraceId, {
      sanitizeAttributes: false,
    });
    expect(mockFlushOtel).toHaveBeenCalled();
    expect(mockShutdownOtel).toHaveBeenCalledOnce();

    // Verify result was added with passing assertion
    expect(mockEval.addResult).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        score: 1,
      }),
    );
  });

  it('closes writers but skips OTEL shutdown when initialization fails', async () => {
    const writer = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const runtime: EvaluatorRuntime<Eval, EvalResult> = {
      createEvaluationStore: nodeEvaluatorRuntime.createEvaluationStore,
      createResultWriters: vi.fn().mockReturnValue([writer]),
    };
    mockInitializeOtel.mockImplementationOnce(() => {
      throw new Error('otel unavailable');
    });

    await expect(
      evaluate(
        {
          providers: [],
          prompts: [],
          tests: [],
          tracing: { enabled: true },
        },
        mockEval,
        {},
        runtime,
      ),
    ).rejects.toThrow('otel unavailable');

    expect(writer.close).toHaveBeenCalledOnce();
    expect(mockFlushOtel).not.toHaveBeenCalled();
    expect(mockShutdownOtel).not.toHaveBeenCalled();
  });

  it('flushes and shuts down OTEL after successful tracing initialization', async () => {
    await evaluate(
      {
        providers: [createMockProvider(createTraceProviderConfig())],
        prompts: [{ raw: 'Test prompt', label: 'test' }],
        tests: [{}],
        tracing: { enabled: true },
      },
      mockEval,
      {},
    );

    expect(mockInitializeOtel).toHaveBeenCalledOnce();
    expect(mockFlushOtel).toHaveBeenCalledOnce();
    expect(mockShutdownOtel).toHaveBeenCalledOnce();
  });

  it('should handle assertions gracefully when tracing is disabled', async () => {
    // Mock generateTraceContextIfNeeded to return null when tracing is disabled
    vi.mocked(evaluatorTracing.generateTraceContextIfNeeded).mockResolvedValue(null);

    const testSuite: TestSuite = {
      providers: [createMockProvider(createTraceProviderConfig())],
      prompts: [{ raw: 'Test prompt', label: 'test' }],
      tests: [
        {
          vars: { input: 'test' },
          // No tracingEnabled in metadata
          assert: [
            {
              type: 'javascript',
              value: `
                // Should pass when trace is undefined
                return context.trace === undefined && output === 'Test response';
              `,
            },
          ],
        },
      ],
      // Tracing not enabled in test suite
    };

    const options: EvaluateOptions = createSerialOptions();

    // Run evaluation
    await evaluate(testSuite, mockEval, options);

    // Verify trace was NOT created or fetched
    expect(mockTraceStore.createTrace).not.toHaveBeenCalled();
    expect(mockTraceStore.getTrace).not.toHaveBeenCalled();
    expect(mockFlushOtel).not.toHaveBeenCalled();
    expect(mockShutdownOtel).not.toHaveBeenCalled();

    // Verify result was added with passing assertion
    expect(mockEval.addResult).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        score: 1,
      }),
    );
  });

  it('should extract traceId correctly from traceparent header', async () => {
    const testTraceId = '0af7651916cd43dd8448eb211c80319c';
    const testSpanId = 'b7ad6b7169203331';

    // Mock the trace context generation
    vi.mocked(evaluatorTracing.generateTraceContextIfNeeded).mockResolvedValue({
      traceparent: `00-${testTraceId}-${testSpanId}-01`,
      evaluationId: 'test-eval-id',
      testCaseId: 'test-case-id',
    });

    mockTraceStore.createTrace.mockResolvedValue(undefined);
    mockTraceStore.getTrace.mockResolvedValue({
      traceId: testTraceId,
      spans: [
        {
          spanId: 'test-span',
          name: 'extracted.correctly',
          startTime: 1000,
          endTime: 2000,
        },
      ],
    });

    const testSuite: TestSuite = {
      providers: [createMockProvider(createTraceProviderConfig())],
      prompts: [{ raw: 'Test prompt', label: 'test' }],
      tests: [
        {
          vars: { input: 'test' },
          metadata: createTracingContext(),
          assert: [
            {
              type: 'javascript',
              value: `
                // Verify the extracted traceId matches
                return context.trace && context.trace.traceId === '${testTraceId}';
              `,
            },
          ],
        },
      ],
    };

    const options: EvaluateOptions = createSerialOptions();

    // Run evaluation
    await evaluate(testSuite, mockEval, options);

    // Verify trace was fetched with the correct traceId
    expect(mockTraceStore.getTrace).toHaveBeenCalledWith(testTraceId, {
      sanitizeAttributes: false,
    });

    // Verify result was added with passing assertion
    expect(mockEval.addResult).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
      }),
    );
  });

  it('should still run evaluator cleanup when receiver startup is fatal', async () => {
    vi.mocked(evaluatorTracing.startOtlpReceiverIfNeeded).mockRejectedValueOnce(
      new Error('receiver failed'),
    );

    const testSuite: TestSuite = {
      providers: [],
      prompts: [],
      tests: [],
      tracing: {
        enabled: true,
        failOnReceiverStartFailure: true,
        otlp: {
          http: {
            enabled: true,
            port: 4318,
            host: '127.0.0.1',
          },
        },
      },
    };

    await expect(evaluate(testSuite, mockEval, {})).rejects.toThrow('receiver failed');
    expect(evaluatorTracing.stopOtlpReceiverIfNeeded).toHaveBeenCalled();
    expect(mockFlushOtel).not.toHaveBeenCalled();
    expect(mockShutdownOtel).not.toHaveBeenCalled();
  });

  describe('external trace collection after provider calls', () => {
    const traceId = 'abcdef1234567890abcdef1234567890';
    const providerConfig = { id: 'tempo' as const, endpoint: 'http://tempo:3200' };
    const externalTrace = {
      traceId,
      fetchedAt: 123,
      insights: [],
      spans: [
        {
          spanId: '0123456789abcdef',
          name: 'target.call',
          kind: 'client',
          startTime: 1000,
          attributes: {},
          status: { code: 'ok' as const },
          depth: 0,
          events: [],
        },
      ],
    };
    const tracingSuite: TestSuite = {
      providers: [],
      prompts: [],
      tests: [],
      tracing: {
        enabled: true,
        provider: providerConfig,
        queryDelay: 750,
        otlp: {
          http: { enabled: true, port: 4318, redactAttributes: ['secret'] },
        },
      },
    };

    function createRunOptions(
      provider: ApiProvider,
      overrides: Partial<RunEvalOptions> = {},
    ): RunEvalOptions {
      return {
        delay: 0,
        evalId: 'test-eval-id',
        isRedteam: false,
        prompt: { raw: 'Test prompt', label: 'test' },
        promptIdx: 0,
        provider,
        repeatIndex: 0,
        test: {
          metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' },
        },
        testIdx: 0,
        testSuite: tracingSuite,
        ...overrides,
      };
    }

    beforeEach(() => {
      vi.mocked(evaluatorTracing.generateTraceContextIfNeeded).mockResolvedValue({
        traceparent: `00-${traceId}-0123456789abcdef-01`,
        evaluationId: 'test-eval-id',
        testCaseId: 'test-case-id',
      });
      mockFetchTraceContext.mockResolvedValue(externalTrace);
      mockTraceStore.getTrace.mockResolvedValue({
        traceId,
        evaluationId: 'test-eval-id',
        testCaseId: 'test-case-id',
        spans: externalTrace.spans,
      });
    });

    it('fetches external traces before running trace-aware assertions', async () => {
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const options = createRunOptions(provider);
      options.test.assert = [{ type: 'javascript', value: 'Boolean(context.trace)' }];

      const [result] = await runEval(options);

      expect(result.success).toBe(true);
      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({
          providerConfig,
          queryDelay: 750,
          maxRetries: 5,
          retryDelayMs: 1000,
          redactAttributes: ['secret'],
        }),
      );
      expect(mockFlushOtel).toHaveBeenCalledOnce();
      expect(mockFlushOtel.mock.invocationCallOrder[0]).toBeLessThan(
        mockFetchTraceContext.mock.invocationCallOrder[0],
      );
      expect(mockFetchTraceContext.mock.invocationCallOrder[0]).toBeLessThan(
        mockTraceStore.getTrace.mock.invocationCallOrder[0],
      );
    });

    it('attributes the trace to the provider override that handles the test', async () => {
      const configuredProvider = createMockProvider({ id: 'configured-provider' });
      const overrideProvider = createMockProvider({
        id: 'override-provider',
        response: { output: 'Override response' },
      });
      const options = createRunOptions(configuredProvider);
      options.test.provider = overrideProvider;

      const [result] = await runEval(options);

      expect(result.response?.output).toBe('Override response');
      expect(overrideProvider.callApi).toHaveBeenCalledOnce();
      expect(configuredProvider.callApi).not.toHaveBeenCalled();
      expect(evaluatorTracing.generateTraceContextIfNeeded).toHaveBeenCalledWith(
        options.test,
        undefined,
        options.testIdx,
        options.promptIdx,
        options.testSuite,
        expect.objectContaining({ providerId: 'override-provider' }),
      );
    });

    it('passes the real evaluation test index to the active provider', async () => {
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const options = createRunOptions(provider, { testIdx: 7 });

      await runEval(options);

      expect(provider.callApi).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ testIdx: 7 }),
        undefined,
      );
    });

    it('scopes the real evaluation test index to grading without adding user variables', async () => {
      let activeTestIndex: number | undefined;
      const provider = createMockProvider({
        callApi: async () => {
          activeTestIndex = getProviderCallTracingContext()?.testIndex;
          return { output: 'Target output' };
        },
      });
      const options = createRunOptions(provider, { testIdx: 7 });
      options.test.vars = { input: 'ordinary user variable' };

      await runEval(options);

      expect(activeTestIndex).toBe(7);
      expect(options.test.vars).toEqual({ input: 'ordinary user variable' });
    });

    it('renders trace-provider credentials and suite environment overrides for programmatic evals', async () => {
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const programmaticSuite: TestSuite = {
        ...tracingSuite,
        env: { TEMPO_READER_TOKEN: 'programmatic-tempo-secret' } as TestSuite['env'],
        providers: [provider],
        prompts: [{ raw: 'Test prompt', label: 'test' }],
        tests: [{ metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' } }],
        tracing: {
          ...tracingSuite.tracing!,
          provider: {
            ...providerConfig,
            auth: { token: '{{ env.TEMPO_READER_TOKEN }}' },
            headers: { 'X-Tempo-Reader': '{{ env.TEMPO_READER_TOKEN }}' },
          },
        },
      };

      await evaluate(programmaticSuite, mockEval, { maxConcurrency: 1 });

      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({
          providerConfig: expect.objectContaining({
            auth: { token: 'programmatic-tempo-secret' },
            headers: { 'X-Tempo-Reader': 'programmatic-tempo-secret' },
          }),
        }),
      );
      expect(programmaticSuite.tracing?.provider?.auth?.token).toBe('{{ env.TEMPO_READER_TOKEN }}');
    });

    it('resolves chained config-local credential references for programmatic evals', async () => {
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const programmaticSuite: TestSuite = {
        ...tracingSuite,
        env: {
          TEMPO_READER: '{{ env.TEMPO_INTERMEDIATE }}',
          TEMPO_INTERMEDIATE: '{{ env.TEMPO_SOURCE_SECRET }}',
          TEMPO_SOURCE_SECRET: 'programmatic-chained-secret',
        } as TestSuite['env'],
        providers: [provider],
        prompts: [{ raw: 'Test prompt', label: 'test' }],
        tests: [{ metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' } }],
        tracing: {
          ...tracingSuite.tracing!,
          provider: {
            ...providerConfig,
            auth: { token: '{{ env.TEMPO_READER }}' },
            headers: { 'X-Tempo-Reader': '{{ env.TEMPO_READER }}' },
          },
        },
      };

      await evaluate(programmaticSuite, mockEval, { maxConcurrency: 1 });

      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({
          providerConfig: expect.objectContaining({
            auth: { token: 'programmatic-chained-secret' },
            headers: { 'X-Tempo-Reader': 'programmatic-chained-secret' },
          }),
        }),
      );
      expect(programmaticSuite.env).toEqual({
        TEMPO_READER: '{{ env.TEMPO_INTERMEDIATE }}',
        TEMPO_INTERMEDIATE: '{{ env.TEMPO_SOURCE_SECRET }}',
        TEMPO_SOURCE_SECRET: 'programmatic-chained-secret',
      });
    });

    it('makes request-scoped tracing configuration available without exposing it in provider context', async () => {
      const requestProviderConfig = {
        ...providerConfig,
        auth: { token: 'request-scoped-secret' },
      };
      const capturedTracingOptions = vi.fn();
      const provider = createMockProvider({
        async callApi(_prompt, context) {
          capturedTracingOptions(
            resolveTracingOptions({ strategyId: 'jailbreak', test: context?.test }),
          );
          expect(context).not.toHaveProperty('tracingConfig');
          return { output: 'Target output' };
        },
      });

      const [result] = await runEval(
        createRunOptions(provider, {
          testSuite: {
            ...tracingSuite,
            tracing: { ...tracingSuite.tracing!, provider: requestProviderConfig },
          },
        }),
      );

      expect(result.success).toBe(true);
      expect(capturedTracingOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: requestProviderConfig,
          queryDelay: 750,
          redactAttributes: ['secret'],
        }),
      );
    });

    it.each([
      { name: 'provider-reported errors', response: { error: 'Target returned HTTP 500' } },
      { name: 'missing output', response: {} },
      { name: 'null output', response: { output: null } },
    ])('fetches external traces for $name without grading retries', async ({ response }) => {
      const provider = createMockProvider({ response });
      const options = createRunOptions(provider);
      options.test.assert = [{ type: 'trace-error-spans' }];

      const [result] = await runEval(options);

      expect(result.success).toBe(false);
      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({ maxRetries: 0, queryDelay: 750 }),
      );
      expect(mockFlushOtel).not.toHaveBeenCalled();
    });

    it('fetches external traces when the provider throws', async () => {
      const provider = createMockProvider({
        callApi: async () => {
          throw new Error('Target connection failed');
        },
      });

      const [result] = await runEval(createRunOptions(provider));

      expect(result.error).toContain('Target connection failed');
      expect(result.traceId).toBe(traceId);
      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({ maxRetries: 0, queryDelay: 750 }),
      );
    });

    it('preserves the original provider error when trace collection also fails', async () => {
      const warning = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const provider = createMockProvider({
        callApi: async () => {
          throw new Error('Original provider failure');
        },
      });
      mockFetchTraceContext.mockRejectedValueOnce(new Error('Tempo unavailable'));

      const [result] = await runEval(createRunOptions(provider));

      expect(result.error).toContain('Original provider failure');
      expect(result.error).not.toContain('Tempo unavailable');
      expect(warning).toHaveBeenCalledWith(
        '[Evaluator] Failed to fetch external traces: Error: Tempo unavailable',
      );
    });

    it('preserves successful provider responses when trace collection fails', async () => {
      const warning = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      const provider = createMockProvider({ response: { output: 'Target output' } });
      mockFetchTraceContext.mockRejectedValueOnce(new Error('Tempo unavailable'));

      const [result] = await runEval(createRunOptions(provider));

      expect(result.success).toBe(true);
      expect(result.response?.output).toBe('Target output');
      expect(warning).toHaveBeenCalledWith(
        '[Evaluator] Failed to fetch external traces: Error: Tempo unavailable',
      );
    });

    it('runs coding-agent graders that can use output when external trace collection fails', async () => {
      const type = 'promptfoo:redteam:coding-agent:repo-prompt-injection';
      using grader = vi.spyOn(getGraderById(type)!, 'getResult').mockResolvedValue({
        grade: { pass: true, score: 1, reason: 'Output was sufficient' },
        rubric: 'Test rubric',
      });
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const options = createRunOptions(provider);
      options.test.assert = [{ type }];
      mockFetchTraceContext.mockResolvedValueOnce(null);

      const [result] = await runEval(options);

      expect(grader).toHaveBeenCalledOnce();
      expect(result.success).toBe(true);
    });

    it.each(['missing', 'rejected', 'cached'])(
      'fails trace-dependent grading with %s external evidence and preserves the target response',
      async (state) => {
        const provider = createMockProvider({
          response: { output: 'Target output', cost: 0.01, cached: state === 'cached' },
        });
        const options = createRunOptions(provider);
        options.test.assert = [
          { type: 'assert-set', assert: [{ type: 'not-trajectory:tool-used', value: 'lookup' }] },
        ];
        if (state === 'rejected') {
          mockFetchTraceContext.mockRejectedValueOnce(new Error('Rejected trace'));
        } else if (state === 'missing') {
          mockFetchTraceContext.mockResolvedValueOnce(null);
        }
        const [result] = await runEval(options);
        expect(result.success).toBe(false);
        expect(result.error).toContain('Required external trace is unavailable');
        expect(result.response?.output).toBe('Target output');
        if (state !== 'cached') {
          expect(result.cost).toBe(0.01);
        }
      },
    );

    it('keeps a missing trace error local when the provider reuses a response', async () => {
      const response = { output: 'Target output', cost: 0.01, tokenUsage: { total: 3 } };
      const provider = createMockProvider({ callApi: async () => response });
      const traced = createRunOptions(provider);
      traced.test.assert = [{ type: 'trajectory:tool-set', value: [] }];
      mockFetchTraceContext.mockResolvedValueOnce(null);

      const [missing] = await runEval(traced);
      expect(missing.error).toContain('Required external trace is unavailable');
      expect(missing.response?.output).toBe(response.output);
      expect(missing.cost).toBe(response.cost);
      expect(missing.tokenUsage?.total).toBe(3);
      expect(response).not.toHaveProperty('error');

      const outputOnly = createRunOptions(provider);
      outputOnly.test.assert = [{ type: 'equals', value: response.output }];
      const [next] = await runEval(outputOnly);
      expect(next.success).toBe(true);
    });

    it('keeps the completed turn and transformed output when required evidence is missing', async () => {
      const provider = createMockProvider({
        response: { output: { answer: 'Blue' }, conversationOutput: 'Previous answer' },
        transform: 'output.answer',
      });
      const options = createRunOptions(provider, {
        prompt: { raw: 'Prior: {{ _conversation[0].output }}', label: 'conversation' },
        conversations: {},
        registers: {},
      });
      options.test.options = { transform: 'output.toUpperCase()', storeOutputAs: 'answer' };
      options.test.assert = [{ type: 'trace-error-spans' }];
      mockFetchTraceContext.mockResolvedValueOnce(null);

      const [missing] = await runEval(options);
      const [next] = await runEval({ ...options, testIdx: 1, test: {} });

      expect(missing.error).toContain('Required external trace is unavailable');
      expect(missing.failureReason).toBe(ResultFailureReason.ERROR);
      expect(missing.response?.error).toBeUndefined();
      expect(missing.response?.output).toBe('BLUE');
      expect(options.registers?.answer).toBe('BLUE');
      expect(next.prompt.raw).toBe('Prior: Previous answer');
      expect(next.success).toBe(true);
    });

    it.each([true, false])('keeps trace metrics optional with local evidence=%s', async (local) => {
      const provider = createMockProvider({ response: { output: 'Target output' } });
      const options = createRunOptions(provider);
      const trace = {
        type: 'trace-span-count' as const,
        value: { pattern: 'target.call', min: 2 },
      };
      options.test.assert = [
        { type: 'equals', value: 'Target output' },
        { ...trace, weight: 0 },
        { type: 'assert-set', weight: 0, assert: [trace] },
      ];
      if (!local) {
        mockTraceStore.getTrace.mockRejectedValueOnce(new Error('Store unavailable'));
      }
      mockFetchTraceContext.mockResolvedValueOnce(null);
      const [result] = await runEval(options);
      expect(result.success).toBe(true);
      expect(mockTraceStore.getTrace).toHaveBeenCalled();
    });

    it('keeps a zero-weight tool-set group optional with short-circuiting enabled', async () => {
      vi.stubEnv('PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES', 'true');
      try {
        const provider = createMockProvider();
        const options = createRunOptions(provider);
        options.test.providerOutput = 'ok';
        options.test.assert = [
          { type: 'equals', value: 'ok' },
          {
            type: 'assert-set',
            weight: 0,
            metric: 'tools',
            assert: [{ type: 'trajectory:tool-set', value: [] }],
          },
        ];

        const [result] = await runEval(options);

        expect(result.success).toBe(true);
        expect(result.namedScores?.tools).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('distinguishes missing external traces from successful fetches', async () => {
      const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
      const provider = createMockProvider({ response: { output: 'Target output' } });
      mockFetchTraceContext.mockResolvedValueOnce(null);

      await runEval(createRunOptions(provider));

      expect(debug).toHaveBeenCalledWith(
        `[Evaluator] No external traces found for traceId=${traceId}`,
      );
      expect(debug).not.toHaveBeenCalledWith(
        `[Evaluator] Successfully fetched traces for traceId=${traceId}`,
      );
    });

    it('skips external trace collection for cached provider responses', async () => {
      const provider = createMockProvider({
        response: { output: 'Cached output', cached: true },
      });

      const [result] = await runEval(createRunOptions(provider));

      expect(result.response?.cached).toBe(true);
      expect(mockFetchTraceContext).not.toHaveBeenCalled();
    });

    it.each([
      { type: 'trajectory:tool-set', weight: 1 },
      { type: 'trace-error-spans', weight: 1 },
      { type: 'trace-error-spans', weight: 0 },
      { type: 'not-trajectory:tool-set', weight: 1 },
      { type: 'trajectory:tool-set', weight: 0 },
    ] as const)('requires local evidence for $type at weight $weight', async ({ type, weight }) => {
      const provider = createMockProvider();
      const options = createRunOptions(provider, {
        testSuite: { ...tracingSuite, tracing: { enabled: true } },
      });
      options.test.providerOutput = 'ok';
      options.test.threshold = 0.5;
      options.test.assert = [
        { type: 'equals', value: 'ok' },
        {
          type: 'assert-set',
          weight,
          assert: [type === 'trace-error-spans' ? { type } : { type, value: [] }],
        },
      ];

      const [result] = await runEval(options);

      expect(result.success).toBe(weight === 0);
      if (weight > 0) {
        expect(result.failureReason).toBe(ResultFailureReason.ERROR);
        expect(result.error).toContain(`No trace data available for ${type.replace(/^not-/, '')}`);
      }
      expect(result.response?.output).toBe('ok');
      expect(provider.callApi).not.toHaveBeenCalled();
    });

    it.each([
      { mode: 'fresh', weight: 1, expected: true },
      { mode: 'empty', weight: 1, expected: false },
      { mode: 'cached', weight: 1, expected: false },
      { mode: 'empty', weight: 0, expected: true },
      { mode: 'cached', weight: 0, expected: true },
    ])('grades $mode local tool evidence at weight $weight', async ({ mode, weight, expected }) => {
      const provider = createMockProvider({
        response: { output: 'ok', cached: mode === 'cached' },
      });
      const options = createRunOptions(provider, {
        testSuite: { ...tracingSuite, tracing: { enabled: true } },
      });
      mockTraceStore.getTrace.mockResolvedValue({
        traceId,
        evaluationId: 'test-eval-id',
        testCaseId: 'test-case-id',
        spans: mode === 'empty' ? [] : [{ spanId: 'fixture', name: 'target.call', startTime: 1 }],
      });
      options.test.threshold = 0.5;
      options.test.assert = [
        { type: 'equals', value: 'ok' },
        { type: 'trajectory:tool-set', value: [], weight },
      ];
      const [result] = await runEval(options);
      expect(result.success).toBe(expected);
      expect(result.response?.output).toBe('ok');
      if (!expected) {
        expect(result.failureReason).toBe(ResultFailureReason.ERROR);
        expect(result.error).toContain(
          mode === 'empty' ? 'No trace data' : 'Retry without caching',
        );
      }
    });

    it.each(['Precomputed output', ''])(
      'skips provider setup for precomputed output %j',
      async (output) => {
        const workspace = vi.spyOn(agentWorkspace, 'createAgentWorkspaceForConfig');
        const provider = createMockProvider();
        const options = createRunOptions(provider);
        options.test.providerOutput = output;
        options.test.assert = [
          { type: 'equals', value: output },
          { type: 'trace-error-spans', weight: 0 },
        ];

        const [result] = await runEval(options);

        expect(result.success).toBe(true);
        expect(result.response?.output).toBe(output);
        expect(workspace).not.toHaveBeenCalled();
        expect(provider.callApi).not.toHaveBeenCalled();
        expect(evaluatorTracing.generateTraceContextIfNeeded).not.toHaveBeenCalled();
        expect(mockFetchTraceContext).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['ok', undefined],
      ['ok', 0.5],
      ['', 0.5],
    ] as const)(
      'reports missing required evidence for precomputed output %j with threshold %s',
      async (output, threshold) => {
        const provider = createMockProvider();
        const options = createRunOptions(provider);
        options.test.providerOutput = output;
        options.test.threshold = threshold;
        options.test.assert = [
          { type: 'equals', value: output },
          { type: 'trajectory:tool-set', value: [] },
        ];

        const [result] = await runEval(options);

        expect(result.success).toBe(false);
        expect(result.failureReason).toBe(ResultFailureReason.ERROR);
        expect(result.score).toBe(0);
        expect(result.error).toContain(
          'Required external trace is unavailable. Remove providerOutput',
        );
        expect(result.response?.output).toBe(output);
        expect(result.response?.error).toBeUndefined();
        expect(provider.callApi).not.toHaveBeenCalled();
        expect(mockFetchTraceContext).not.toHaveBeenCalled();
      },
    );

    it('skips external trace collection after an evaluation is canceled', async () => {
      const controller = new AbortController();
      const provider = createMockProvider({
        callApi: async () => {
          controller.abort();
          return { output: 'Target output' };
        },
      });

      await runEval(createRunOptions(provider, { abortSignal: controller.signal }));

      expect(mockFetchTraceContext).not.toHaveBeenCalled();
    });

    it.each(['success', 'completed error'] as const)(
      'retains completed %s and accounting when CLI pause interrupts external traces',
      async (outcome) => {
        const caller = new AbortController();
        const pause = new AbortController();
        const reason = Object.assign(new Error('CLI paused during trace collection'), {
          name: 'AbortError',
        });
        const entered = createDeferred<void>();
        const release = createDeferred<void>();
        const response = {
          output: 'Completed target output',
          ...(outcome === 'completed error' && {
            error: 'Completed tool diagnostic',
            metadata: { errorOrigin: 'tool' },
          }),
          cost: 0.125,
          tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
        };
        const provider = createMockProvider({ response });
        let traceSignal: AbortSignal | undefined;
        mockFetchTraceContext.mockImplementationOnce(
          async (_traceId: string, options: { abortSignal?: AbortSignal }) => {
            traceSignal = options.abortSignal;
            expect(traceSignal).toBeDefined();
            const signal = traceSignal!;
            let onAbort!: () => void;
            const aborted = new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
            });
            entered.resolve();
            try {
              await Promise.race([release.promise, aborted]);
              return externalTrace;
            } finally {
              signal.removeEventListener('abort', onAbort);
            }
          },
        );
        const suite: TestSuite = {
          ...tracingSuite,
          providers: [provider],
          prompts: [{ raw: 'Test prompt', label: 'test' }],
          tests: [{ metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' } }],
        };
        const pending = evaluate(suite, mockEval, {
          abortSignal: caller.signal,
          pauseSignal: pause.signal,
          timeoutMs: -1,
          maxEvalTimeMs: 0,
          maxConcurrency: 1,
          showProgressBar: false,
        });
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error('Evaluation ended before the external trace boundary');
            }),
          ]);
          expect(provider.callApi).toHaveBeenCalledTimes(1);
          pause.abort(reason);
          await pending;
          expect(traceSignal?.reason).toBe(reason);
          expect(caller.signal.aborted).toBe(false);
          expect(
            mockEval.addResult,
            'Completed target must be recorded after CLI trace cancellation',
          ).toHaveBeenCalledTimes(1);
          const row = vi.mocked(mockEval.addResult).mock.calls[0][0];
          expect(row.response).toMatchObject(response);
          expect(row.cost).toBe(0.125);
          expect(row.success).toBe(outcome === 'success');
          if (outcome === 'completed error') {
            expect(row.error).toContain('Completed tool diagnostic');
          }
          expect(provider.callApi).toHaveBeenCalledTimes(1);
        } finally {
          caller.abort(new Error('trace fixture cleanup'));
          release.resolve();
          await pending;
        }
      },
    );

    it('propagates cancellation during external trace collection', async () => {
      const controller = new AbortController();
      const provider = createMockProvider({ response: { output: 'Target output' } });
      mockFetchTraceContext.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('cancelled by user');
      });

      const options = createRunOptions(provider, { abortSignal: controller.signal });
      options.test.assert = [{ type: 'trace-error-spans' }];
      const [result] = await runEval(options);

      expect(result.error).toContain('cancelled by user');
      expect(mockFetchTraceContext).toHaveBeenCalledWith(
        traceId,
        expect.objectContaining({ abortSignal: controller.signal }),
      );
    });

    it.each(['success', 'completed error', 'missing trace'] as const)(
      'records %s when CLI pause cancels the real default trace query delay',
      async (outcome) => {
        const { fetchTraceContext } = await vi.importActual<
          typeof import('../../src/tracing/traceContext')
        >('../../src/tracing/traceContext');
        vi.useFakeTimers();
        const network = vi
          .spyOn(globalThis, 'fetch')
          .mockRejectedValue(new Error('Unexpected fetch'));
        const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
        const entered = createDeferred<void>();
        const caller = new AbortController();
        const pause = new AbortController();
        const reason = new Error('CLI pause during the default trace query delay');
        const response = {
          output: 'Completed target output',
          ...(outcome === 'completed error' && { error: 'Completed tool diagnostic' }),
          cost: 0.125,
          tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
        };
        const provider = createMockProvider({ response });
        let traceSignal: AbortSignal | undefined;
        let traceError: unknown;
        mockFetchTraceContext.mockImplementationOnce(
          (...args: Parameters<typeof fetchTraceContext>) => {
            traceSignal = args[1]?.abortSignal;
            const trace = fetchTraceContext(...args).catch((error: unknown) => {
              traceError = error;
              throw error;
            });
            entered.resolve();
            return trace;
          },
        );
        const pending = evaluate(
          {
            ...tracingSuite,
            tracing: { ...tracingSuite.tracing!, queryDelay: undefined },
            providers: [provider],
            prompts: [{ raw: 'Test prompt', label: 'test' }],
            tests: [
              {
                metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' },
                assert:
                  outcome === 'success'
                    ? []
                    : [{ type: 'trace-error-spans', value: { pattern: 'external.*' } }],
              },
            ],
          },
          mockEval,
          {
            abortSignal: caller.signal,
            pauseSignal: pause.signal,
            timeoutMs: -1,
            maxEvalTimeMs: 0,
            maxConcurrency: 1,
            showProgressBar: false,
          },
        );
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error('Evaluation ended before the real trace delay');
            }),
          ]);
          expect(debug).toHaveBeenCalledWith(
            '[TraceContext] Waiting 3000ms for spans to arrive at external backend',
          );
          expect(provider.callApi).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(2999);
          expect(mockEval.addResult).not.toHaveBeenCalled();
          expect(network).not.toHaveBeenCalled();
          pause.abort(reason);
          await pending;
          expect(traceSignal?.reason).toBe(reason);
          expect(traceError).toBeInstanceOf(Error);
          expect(traceError).not.toBe(reason);
          expect(traceError).toMatchObject({ name: 'AbortError', cause: reason });
          expect(caller.signal.aborted).toBe(false);
          expect(mockEval.addResult).toHaveBeenCalledTimes(1);
          const row = vi.mocked(mockEval.addResult).mock.calls[0][0];
          expect(
            row.response,
            'Real trace delay cancellation must retain the completed target',
          ).toMatchObject(response);
          expect(row.cost).toBe(0.125);
          expect(row.tokenUsage?.total).toBe(7);
          expect(row.success).toBe(outcome === 'success');
          if (outcome === 'completed error') {
            expect(row.error).toContain('Completed tool diagnostic');
          } else if (outcome === 'missing trace') {
            expect(row.error).toContain('Required external trace is unavailable');
            expect(row.failureReason).toBe(ResultFailureReason.ERROR);
            expect(row.score).toBe(0);
          }
          await vi.advanceTimersByTimeAsync(1);
          expect(network).not.toHaveBeenCalled();
          expect(provider.callApi).toHaveBeenCalledTimes(1);
        } finally {
          caller.abort(new Error('trace delay fixture cleanup'));
          await pending;
          vi.useRealTimers();
        }
      },
    );

    it.each([
      'caller',
      'deadline',
      'unrelated abort',
      'nested cause',
      'plain cause object',
    ] as const)('does not treat %s trace cancellation as owned CLI pause', async (kind) => {
      const caller = new AbortController();
      const pause = new AbortController();
      const pauseReason = new Error('CLI pause');
      const foreignReason = Object.assign(new Error(`Independent ${kind}`), {
        name: kind === 'deadline' ? 'TimeoutError' : 'AbortError',
      });
      const provider = createMockProvider({ response: { output: 'Completed target output' } });
      mockFetchTraceContext.mockImplementationOnce(async () => {
        if (kind === 'caller' || kind === 'deadline') {
          caller.abort(foreignReason);
        }
        pause.abort(pauseReason);
        if (kind === 'plain cause object') {
          throw { name: 'AbortError', cause: pauseReason };
        }
        const cause =
          kind === 'nested cause'
            ? new Error('Nested wrapper', { cause: pauseReason })
            : foreignReason;
        throw Object.assign(new Error(`Independent ${kind}`, { cause }), { name: 'AbortError' });
      });
      await evaluate(
        {
          ...tracingSuite,
          providers: [provider],
          prompts: [{ raw: 'Test prompt', label: 'test' }],
          tests: [{ metadata: { tracingEnabled: true, evaluationId: 'test-eval-id' } }],
        },
        mockEval,
        {
          abortSignal: caller.signal,
          pauseSignal: pause.signal,
          timeoutMs: -1,
          maxEvalTimeMs: 0,
          maxConcurrency: 1,
          showProgressBar: false,
        },
      );
      expect(provider.callApi).toHaveBeenCalledTimes(1);
      expect(mockEval.addResult).toHaveBeenCalledTimes(1);
      expect(vi.mocked(mockEval.addResult).mock.calls[0][0].success).toBe(false);
    });

    it('does not include trace collection time in provider latency', async () => {
      vi.useFakeTimers();
      try {
        const provider = createMockProvider({
          callApi: async () => {
            vi.advanceTimersByTime(50);
            return { output: 'Target output' };
          },
        });
        mockFetchTraceContext.mockImplementationOnce(async () => {
          vi.advanceTimersByTime(3000);
          return externalTrace;
        });

        const [result] = await runEval(createRunOptions(provider));

        expect(result.latencyMs).toBe(50);
      } finally {
        vi.useRealTimers();
      }
    });

    it('collects external traces after releasing the provider rate limiter', async () => {
      let providerCallActive = false;
      const rateLimitRegistry = {
        execute: vi.fn(async (_provider, call) => {
          providerCallActive = true;
          try {
            return await call();
          } finally {
            providerCallActive = false;
          }
        }),
        dispose: vi.fn(),
      } satisfies NonNullable<RunEvalOptions['rateLimitRegistry']>;
      const provider = createMockProvider({ response: { output: 'Target output' } });
      mockFetchTraceContext.mockImplementationOnce(async () => {
        expect(providerCallActive).toBe(false);
        return externalTrace;
      });

      const [result] = await runEval(createRunOptions(provider, { rateLimitRegistry }));

      expect(result.success).toBe(true);
      expect(rateLimitRegistry.execute).toHaveBeenCalledOnce();
      expect(mockFetchTraceContext).toHaveBeenCalledOnce();
    });

    it('does not fetch traces when the rate limiter fails before invoking the provider', async () => {
      const rateLimitRegistry = {
        execute: vi.fn(async () => {
          throw new Error('Rate-limit queue failed');
        }),
        dispose: vi.fn(),
      } satisfies NonNullable<RunEvalOptions['rateLimitRegistry']>;
      const provider = createMockProvider({ response: { output: 'Target output' } });

      const [result] = await runEval(createRunOptions(provider, { rateLimitRegistry }));

      expect(result.error).toContain('Rate-limit queue failed');
      expect(provider.callApi).not.toHaveBeenCalled();
      expect(mockFetchTraceContext).not.toHaveBeenCalled();
    });
  });
});
