import { context as otelContext, propagation, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import { loadApiProvider } from '../../src/providers/index';
import {
  createVercelProvider,
  VercelAiEmbeddingProvider,
  VercelAiProvider,
} from '../../src/providers/vercel';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { mockProcessEnv } from '../util/utils';

const createFreshTextResult = () => ({
  text: 'Fresh response',
  usage: { inputTokens: 10, outputTokens: 20 },
  finishReason: 'stop',
});

const createStreamingOptions = () => ({
  config: { streaming: true },
});

const createEmbeddingResult = () => ({
  embedding: [0.1, 0.2, 0.3],
  usage: { tokens: 5 },
});

// Mock the cache module
vi.mock('../../src/cache', async () => ({
  ...(await vi.importActual('../../src/cache')),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));

// Mock the ai SDK module
vi.mock('ai', async (importOriginal) => {
  const { NoObjectGeneratedError, NoOutputGeneratedError } =
    await importOriginal<typeof import('ai')>();
  const createGatewayMock = vi.fn(() => {
    const gateway = Object.assign(
      vi.fn((modelName: string) => ({ modelName })),
      {
        textEmbeddingModel: vi.fn((modelName: string) => ({ modelName, type: 'embedding' })),
      },
    );
    return gateway;
  });
  return {
    createGateway: createGatewayMock,
    generateText: vi.fn(),
    streamText: vi.fn(),
    NoObjectGeneratedError,
    NoOutputGeneratedError,
    Output: { object: vi.fn((options: unknown) => options) },
    embed: vi.fn(),
    jsonSchema: vi.fn((schema: unknown) => schema),
  };
});

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({
    AI_GATEWAY_API_KEY: 'fixture-default-key',
    VERCEL_AI_GATEWAY_API_KEY: undefined,
    VERCEL_OIDC_TOKEN: undefined,
  });
});
afterEach(() => restoreEnv());

const testTraceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
const spanExporter = new InMemorySpanExporter();
const testTracerProvider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
});

beforeAll(() => {
  registerTracerProvider(testTracerProvider);
});

afterAll(async () => {
  await testTracerProvider.shutdown();
});

function expectActiveEvaluationParent(): void {
  expect(trace.getActiveSpan()?.spanContext()).toMatchObject({
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
  });
}

describe('VercelAiProvider', () => {
  let mockCache: {
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    // Reset cache mock
    mockCache = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getCache).mockResolvedValue(mockCache as any);
    vi.mocked(isCacheEnabled).mockReturnValue(false);

    // Reset ai module mocks
    const { generateText, streamText, embed } = await import('ai');
    vi.mocked(generateText).mockReset();
    vi.mocked(streamText).mockReset();
    vi.mocked(embed).mockReset();
  });

  describe('constructor', () => {
    it.each([undefined, 'explicit-key', ''])(
      'keeps a registered gateway alias ahead of suite keys with explicit value %j',
      async (explicit) => {
        const { createGateway, generateText } = await import('ai');
        vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);
        const previousProvider = getEnvOverridesProvider();
        setEnvOverridesProvider(
          (layer) =>
            layer === 'provider'
              ? { AI_GATEWAY_API_KEY: 'registered-key' }
              : previousProvider?.(layer),
          { providerLayer: true },
        );
        try {
          const provider = await loadApiProvider('vercel:openai/gpt-4o-mini', {
            env: { VERCEL_AI_GATEWAY_API_KEY: 'suite-key' },
            options: { env: { VERCEL_AI_GATEWAY_API_KEY: explicit } },
          });
          await provider.callApi('hello');
          expect(createGateway).toHaveBeenLastCalledWith(
            expect.objectContaining({ apiKey: explicit ?? 'registered-key' }),
          );
        } finally {
          setEnvOverridesProvider(previousProvider);
        }
      },
    );

    it('preserves gateway initialization errors', async () => {
      const { createGateway } = await import('ai');
      vi.mocked(createGateway).mockImplementationOnce(() => {
        throw new Error('invalid gateway configuration');
      });

      await expect(
        new VercelAiProvider('openai/gpt-4o-mini').callApi('prompt'),
      ).resolves.toMatchObject({ error: 'API call error: invalid gateway configuration' });
    });

    it('should create a provider with default options', () => {
      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      expect(provider.modelName).toBe('openai/gpt-4o-mini');
      expect(provider.config).toEqual({});
    });

    it('should create a provider with custom options', () => {
      const provider = new VercelAiProvider('anthropic/claude-sonnet-4.5', {
        config: { temperature: 0.7, maxTokens: 1024 },
      });
      expect(provider.modelName).toBe('anthropic/claude-sonnet-4.5');
      expect(provider.config).toEqual({ temperature: 0.7, maxTokens: 1024 });
    });
  });

  describe('id()', () => {
    it('should return correct provider id', () => {
      const provider = new VercelAiProvider('openai/gpt-4o');
      expect(provider.id()).toBe('vercel:openai/gpt-4o');
    });

    it('should use custom id if provided', () => {
      const provider = new VercelAiProvider('openai/gpt-4o', {
        id: 'custom-vercel-provider',
      });
      expect(provider.id()).toBe('custom-vercel-provider');
    });
  });

  describe('toString()', () => {
    it('should return correct string representation', () => {
      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      expect(provider.toString()).toBe('[Vercel AI Gateway Provider openai/gpt-4o-mini]');
    });
  });

  describe('configuration options', () => {
    it.each([
      { model: 'openai/gpt-6.2-astra', streaming: false },
      { model: 'openai/gpt-6.2-sol', streaming: true },
    ])(
      'passes $model options to the SDK with streaming=$streaming',
      async ({ model, streaming }) => {
        const { generateText, streamText } = await import('ai');
        vi.mocked(generateText).mockResolvedValueOnce(createFreshTextResult() as any);
        vi.mocked(streamText).mockReturnValueOnce({
          fullStream: [{ type: 'text-delta', text: 'Fresh response' }],
          finishReason: Promise.resolve('stop'),
        } as any);

        const openai = { reasoningEffort: 'high', serviceTier: 'ultrafast' } as const;
        const providerOptions = {
          openai: { ...openai, unrelatedSetting: true },
          gateway: { unrelatedSetting: true },
        };
        const provider = createVercelProvider(`vercel:${model}`, {
          config: { providerOptions, streaming },
        });
        expect(await provider.callApi('Hello')).toMatchObject({ output: 'Fresh response' });
        expect(streaming ? streamText : generateText).toHaveBeenCalledWith(
          expect.objectContaining({ model: { modelName: model }, providerOptions: { openai } }),
        );
      },
    );

    it('should store apiKeyEnvar in config', () => {
      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { apiKeyEnvar: 'MY_CUSTOM_API_KEY' },
      });
      expect(provider.config.apiKeyEnvar).toBe('MY_CUSTOM_API_KEY');
    });

    it('should store headers in config', () => {
      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { headers: { 'X-Custom-Header': 'test-value' } },
      });
      expect(provider.config.headers).toEqual({ 'X-Custom-Header': 'test-value' });
    });

    it('should store baseUrl in config', () => {
      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { baseUrl: 'https://custom-gateway.example.com' },
      });
      expect(provider.config.baseUrl).toBe('https://custom-gateway.example.com');
    });

    it('should store all config options together', () => {
      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          apiKey: 'test-key',
          apiKeyEnvar: 'MY_API_KEY',
          baseUrl: 'https://custom.example.com',
          headers: { 'X-Test': 'value' },
          temperature: 0.5,
          maxTokens: 1000,
          topP: 0.9,
          topK: 40,
          frequencyPenalty: 0.1,
          presencePenalty: 0.2,
          stopSequences: ['\n\n'],
          timeout: 30000,
          streaming: true,
          responseSchema: { type: 'object' },
        },
      });
      expect(provider.config).toEqual({
        apiKey: 'test-key',
        apiKeyEnvar: 'MY_API_KEY',
        baseUrl: 'https://custom.example.com',
        headers: { 'X-Test': 'value' },
        temperature: 0.5,
        maxTokens: 1000,
        topP: 0.9,
        topK: 40,
        frequencyPenalty: 0.1,
        presencePenalty: 0.2,
        stopSequences: ['\n\n'],
        timeout: 30000,
        streaming: true,
        responseSchema: { type: 'object' },
      });
    });
  });

  describe('callApi() - non-streaming', () => {
    it('enables native SDK telemetry without recording content when an eval trace is active', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockImplementationOnce(async () => {
        expectActiveEvaluationParent();
        return {
          text: 'Traced response',
          usage: { inputTokens: 10, outputTokens: 20 },
          finishReason: 'stop',
        } as any;
      });

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      await provider.callApi('Sensitive prompt', {
        prompt: { raw: 'Sensitive prompt', label: 'test' },
        traceparent: testTraceparent,
        vars: {},
      });

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          experimental_telemetry: {
            isEnabled: true,
            functionId: 'vercel:openai/gpt-4o-mini',
            recordInputs: false,
            recordOutputs: false,
          },
        }),
      );
    });

    it('keeps a matching active child span instead of flattening the trace hierarchy', async () => {
      const { generateText } = await import('ai');
      const evaluatorContext = propagation.extract(otelContext.active(), {
        traceparent: testTraceparent,
      });
      const activeProviderSpan = trace
        .getTracer('vercel-provider-test')
        .startSpan('active provider span', undefined, evaluatorContext);

      vi.mocked(generateText).mockImplementationOnce(async () => {
        expect(trace.getActiveSpan()?.spanContext().spanId).toBe(
          activeProviderSpan.spanContext().spanId,
        );
        return { text: 'Traced response', usage: {}, finishReason: 'stop' } as any;
      });

      try {
        await otelContext.with(trace.setSpan(evaluatorContext, activeProviderSpan), () =>
          new VercelAiProvider('openai/gpt-4o-mini').callApi('prompt', {
            prompt: { raw: 'prompt', label: 'test' },
            traceparent: testTraceparent,
            vars: {},
          }),
        );
      } finally {
        activeProviderSpan.end();
      }
    });

    it('replaces an unrelated active trace with the explicitly supplied evaluation parent', async () => {
      const { generateText } = await import('ai');
      const unrelatedSpan = trace.getTracer('vercel-provider-test').startSpan('unrelated parent');
      vi.mocked(generateText).mockImplementationOnce(async () => {
        expectActiveEvaluationParent();
        return { text: 'Traced response', usage: {}, finishReason: 'stop' } as any;
      });

      try {
        await otelContext.with(trace.setSpan(otelContext.active(), unrelatedSpan), () =>
          new VercelAiProvider('openai/gpt-4o-mini').callApi('prompt', {
            prompt: { raw: 'prompt', label: 'test' },
            traceparent: testTraceparent,
            vars: {},
          }),
        );
      } finally {
        unrelatedSpan.end();
      }
    });

    it('does not enable native SDK telemetry for untraced calls', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Untraced response',
        usage: {},
        finishReason: 'stop',
      } as any);

      await new VercelAiProvider('openai/gpt-4o-mini').callApi('Hello');

      expect(vi.mocked(generateText).mock.calls[0][0]).not.toHaveProperty('experimental_telemetry');
    });

    it('should return text response', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Hello from GPT-4o!',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      const result = await provider.callApi('Hello');

      expect(vi.mocked(generateText).mock.calls[0][0]).not.toHaveProperty('providerOptions');
      expect(result).toEqual({
        output: 'Hello from GPT-4o!',
        tokenUsage: {
          prompt: 10,
          completion: 20,
          total: 30,
          numRequests: 1,
        },
        finishReason: 'stop',
      });
    });

    it('should include token usage', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Response',
        usage: { inputTokens: 5, outputTokens: 15, totalTokens: 20 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o');
      const result = await provider.callApi('Test');

      expect(result.tokenUsage).toEqual({
        prompt: 5,
        completion: 15,
        total: 20,
        numRequests: 1,
      });
    });

    it('should parse JSON chat messages from prompt', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Response to chat',
        usage: { inputTokens: 10, outputTokens: 15 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o');
      const chatPrompt = JSON.stringify([
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello!' },
      ]);
      await provider.callApi(chatPrompt);

      expect(vi.mocked(generateText)).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'Hello!' },
          ],
        }),
      );
    });

    it('should pass config options to generateText', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Response',
        usage: { inputTokens: 5, outputTokens: 10 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          temperature: 0.8,
          maxTokens: 500,
          topP: 0.9,
        },
      });
      await provider.callApi('Test');

      expect(vi.mocked(generateText)).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'Test' }],
          temperature: 0.8,
          maxOutputTokens: 500,
          topP: 0.9,
        }),
      );
    });

    it('should handle errors gracefully', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockRejectedValueOnce(new Error('API rate limit exceeded'));

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      const result = await provider.callApi('Hello');

      expect(result).toEqual({
        error: 'API call error: API rate limit exceeded',
      });
    });

    it('should handle timeout errors', async () => {
      const { generateText } = await import('ai');
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      vi.mocked(generateText).mockRejectedValueOnce(abortError);

      const provider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: { timeout: 5000 },
      });
      const result = await provider.callApi('Hello');

      expect(result).toEqual({
        error: 'Request timed out after 5000ms',
      });
    });

    it('should normalize the AI SDK finish reason', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Calling get_weather',
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: 'tool-calls',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o');
      const result = await provider.callApi('What is the weather in Paris?');

      expect(result.finishReason).toBe('tool_calls');
    });
  });

  describe('callApi() - streaming', () => {
    it.each(['Stream failed', undefined, null, false, 0, ''])(
      'finishes native SDK spans after an in-band stream error: %s',
      async (error) => {
        const actualAi = await vi.importActual<typeof import('ai')>('ai');
        const { createGateway, streamText } = await import('ai');
        spanExporter.reset();
        vi.mocked(isCacheEnabled).mockReturnValue(true);
        const parts = [
          { type: 'text-start', id: 'text' },
          { type: 'text-delta', id: 'text', delta: 'Partial response' },
          { type: 'error', error },
          { type: 'text-end', id: 'text' },
          {
            type: 'finish',
            finishReason: { unified: 'error' },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          },
        ];
        const fetch = vi.fn().mockResolvedValue(
          new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(''), {
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
        vi.mocked(createGateway).mockReturnValueOnce(
          actualAi.createGateway({ apiKey: 'fixture-key', fetch }),
        );
        vi.mocked(streamText).mockImplementationOnce(actualAi.streamText);
        const provider = new VercelAiProvider('fixture/model', { config: { streaming: true } });

        const result = await provider.callApi('Hello', {
          prompt: { raw: 'Hello', label: 'test' },
          traceparent: testTraceparent,
          vars: {},
        });
        await testTracerProvider.forceFlush();

        expect(result).toEqual({ error: `API call error: ${error}` });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(mockCache.set).not.toHaveBeenCalled();
        const spans = spanExporter.getFinishedSpans();
        expect(spans.map((span) => span.name).sort()).toEqual([
          'ai.streamText',
          'ai.streamText.doStream',
        ]);
        const outer = spans.find((span) => span.name === 'ai.streamText')!;
        const inner = spans.find((span) => span.name === 'ai.streamText.doStream')!;
        expect(outer.spanContext().traceId).toBe('0123456789abcdef0123456789abcdef');
        expect(outer.parentSpanContext?.spanId).toBe('0123456789abcdef');
        expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
      },
    );

    it('enables native SDK telemetry for traced streaming calls', async () => {
      const { streamText } = await import('ai');
      async function* textStream() {
        expectActiveEvaluationParent();
        yield { type: 'text-delta', text: 'response' };
      }
      vi.mocked(streamText).mockImplementationOnce(() => {
        expectActiveEvaluationParent();
        return {
          fullStream: textStream(),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 2 }),
          finishReason: Promise.resolve('stop'),
        } as any;
      });

      const provider = new VercelAiProvider('openai/gpt-4o', createStreamingOptions());
      await provider.callApi('prompt', {
        prompt: { raw: 'prompt', label: 'test' },
        traceparent: testTraceparent,
        vars: {},
      });

      expect(streamText).toHaveBeenCalledWith(
        expect.objectContaining({
          experimental_telemetry: {
            isEnabled: true,
            functionId: 'vercel:openai/gpt-4o',
            recordInputs: false,
            recordOutputs: false,
          },
        }),
      );
    });

    it('should handle streaming responses', async () => {
      const { streamText } = await import('ai');

      async function* mockTextStream() {
        yield { type: 'text-delta', text: 'Hello ' };
        yield { type: 'text-delta', text: 'from ' };
        yield { type: 'text-delta', text: 'streaming!' };
      }

      vi.mocked(streamText).mockReturnValueOnce({
        fullStream: mockTextStream(),
        usage: Promise.resolve({ inputTokens: 5, outputTokens: 15, totalTokens: 20 }),
        finishReason: Promise.resolve('stop'),
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', createStreamingOptions());
      const result = await provider.callApi('Hello');

      expect(vi.mocked(streamText).mock.calls[0][0]).not.toHaveProperty('providerOptions');
      expect(result).toEqual({
        output: 'Hello from streaming!',
        tokenUsage: {
          prompt: 5,
          completion: 15,
          total: 20,
          numRequests: 1,
        },
        finishReason: 'stop',
      });
    });

    it('should pass config options to streamText', async () => {
      const { streamText } = await import('ai');

      async function* mockTextStream() {
        yield { type: 'text-delta', text: 'Response' };
      }

      vi.mocked(streamText).mockReturnValueOnce({
        fullStream: mockTextStream(),
        usage: Promise.resolve({ inputTokens: 5, outputTokens: 10 }),
        finishReason: Promise.resolve('stop'),
      } as any);

      const provider = new VercelAiProvider('anthropic/claude-sonnet-4.5', {
        config: {
          streaming: true,
          temperature: 0.5,
          maxTokens: 1000,
        },
      });
      await provider.callApi('Test');

      expect(vi.mocked(streamText)).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'Test' }],
          temperature: 0.5,
          maxOutputTokens: 1000,
        }),
      );
    });

    it('should handle streaming errors', async () => {
      const { streamText } = await import('ai');
      vi.mocked(streamText).mockImplementationOnce(() => {
        throw new Error('Stream connection failed');
      });

      const provider = new VercelAiProvider('openai/gpt-4o', createStreamingOptions());
      const result = await provider.callApi('Hello');

      expect(result).toEqual({
        error: 'API call error: Stream connection failed',
      });
    });

    it('returns in-band stream errors without caching partial output', async () => {
      const { streamText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      async function* fullStream() {
        yield { type: 'text-delta', text: 'Partial response' };
        yield { type: 'error', error: new Error('Stream failed') };
      }
      vi.mocked(streamText).mockImplementation(() => ({ fullStream: fullStream() }) as any);
      const provider = new VercelAiProvider('fixture/model', { config: { streaming: true } });

      expect(await provider.callApi('Hello')).toEqual({ error: 'API call error: Stream failed' });
      expect(await provider.callApi('Hello')).toEqual({ error: 'API call error: Stream failed' });
      expect(streamText).toHaveBeenCalledTimes(2);
      expect(
        vi.mocked(streamText).mock.calls.every(([options]) => options.abortSignal?.aborted),
      ).toBe(true);
      expect(mockCache.set).not.toHaveBeenCalled();
    });

    it.each([undefined, null, false, 0, ''])(
      'retains an in-band error with payload %s while draining',
      async (error) => {
        const { streamText } = await import('ai');
        vi.mocked(isCacheEnabled).mockReturnValue(true);
        const drained = vi.fn();
        vi.mocked(streamText).mockReturnValueOnce({
          fullStream: (async function* () {
            yield { type: 'error', error };
            yield { type: 'error', error: new Error('Later error') };
            drained();
            throw new Error('Later transport failure');
          })(),
        } as any);
        const provider = new VercelAiProvider('fixture/model', { config: { streaming: true } });

        expect(await provider.callApi('Hello')).toEqual({ error: `API call error: ${error}` });
        expect(drained).toHaveBeenCalledOnce();
        expect(mockCache.set).not.toHaveBeenCalled();
      },
    );

    it.each(['timeout', 'caller abort'])('bounds error draining with %s', async (stop) => {
      vi.useFakeTimers();
      try {
        const { streamText } = await import('ai');
        const caller = new AbortController();
        let resolveDraining!: () => void;
        const draining = new Promise<void>((resolve) => {
          resolveDraining = resolve;
        });
        const closed = vi.fn();
        vi.mocked(isCacheEnabled).mockReturnValue(true);
        vi.mocked(streamText).mockImplementationOnce(
          ({ abortSignal }) =>
            ({
              fullStream: (async function* () {
                yield { type: 'error', error: new Error('Stream failed') };
                const aborted = new Promise<void>((resolve) =>
                  abortSignal!.addEventListener('abort', () => resolve(), { once: true }),
                );
                resolveDraining();
                await aborted;
                closed();
                abortSignal!.throwIfAborted();
              })(),
            }) as any,
        );
        const provider = new VercelAiProvider('fixture/model', {
          config: { streaming: true, timeout: 1000 },
        });

        const result = withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        );
        await draining;
        if (stop === 'caller abort') {
          caller.abort();
        } else {
          await vi.advanceTimersByTimeAsync(1000);
        }

        expect(await result).toEqual({ error: 'API call error: Stream failed' });
        expect(closed).toHaveBeenCalledOnce();
        expect(vi.mocked(streamText).mock.calls[0][0].abortSignal?.aborted).toBe(true);
        expect(mockCache.set).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('cleans up the timeout when stream creation fails before iteration', async () => {
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
      try {
        const { streamText } = await import('ai');
        vi.mocked(streamText).mockImplementationOnce(() => {
          throw new Error('Fixture failure');
        });
        const provider = new VercelAiProvider('provider/model', {
          config: { streaming: true, timeout: 12345 },
        });
        const result = await provider.callApi('Hello');
        expect(result.error).toBe('API call error: Fixture failure');
        const timerIndex = setTimer.mock.calls.findIndex((call) => call[1] === 12345);
        expect(timerIndex).toBeGreaterThanOrEqual(0);
        expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[timerIndex].value);
      } finally {
        setTimer.mockRestore();
        clearTimer.mockRestore();
      }
    });

    it('should handle streaming timeout errors', async () => {
      const { streamText } = await import('ai');
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      vi.mocked(streamText).mockImplementationOnce(() => {
        throw abortError;
      });

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { streaming: true, timeout: 10000 },
      });
      const result = await provider.callApi('Hello');

      expect(result).toEqual({
        error: 'Request timed out after 10000ms',
      });
    });

    it('should normalize the AI SDK finish reason when streaming', async () => {
      const { streamText } = await import('ai');

      async function* mockTextStream() {
        yield { type: 'text-delta', text: 'I cannot help with that.' };
      }

      vi.mocked(streamText).mockReturnValueOnce({
        fullStream: mockTextStream(),
        usage: Promise.resolve({ inputTokens: 5, outputTokens: 7, totalTokens: 12 }),
        finishReason: Promise.resolve('content-filter'),
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', createStreamingOptions());
      const result = await provider.callApi('Hello');

      expect(result.finishReason).toBe('content_filter');
    });
  });

  describe('caller cancellation', () => {
    it.each(['text', 'streaming', 'structured'])(
      'cancels %s generation without caching it',
      async (mode) => {
        const { generateText, streamText } = await import('ai');
        const controller = new AbortController();
        vi.mocked(isCacheEnabled).mockReturnValue(true);
        const abort = (signal: AbortSignal) => {
          controller.abort();
          expect(signal.aborted).toBe(true);
          signal.throwIfAborted();
        };
        vi.mocked(generateText).mockImplementation(
          async ({ abortSignal }) => abort(abortSignal!) as any,
        );
        vi.mocked(streamText).mockImplementation(
          ({ abortSignal }) =>
            ({
              fullStream: (async function* () {
                controller.abort();
                expect(abortSignal!.aborted).toBe(true);
                yield { type: 'abort' };
              })(),
            }) as any,
        );
        const provider = new VercelAiProvider('fixture/model', {
          config: {
            streaming: mode === 'streaming',
            ...(mode === 'structured' ? { responseSchema: { type: 'object' } } : {}),
          },
        });

        expect(
          await provider.callApi('Hello', undefined, { abortSignal: controller.signal }),
        ).toEqual({
          error: 'Request aborted',
        });
        expect(mockCache.set).not.toHaveBeenCalled();
      },
    );

    it('does not call the SDK or return cached output for a cancelled request', async () => {
      const { generateText } = await import('ai');
      const provider = new VercelAiProvider('fixture/model');
      expect(
        await provider.callApi('Hello', undefined, { abortSignal: AbortSignal.abort() }),
      ).toEqual({
        error: 'Request aborted',
      });
      expect(generateText).not.toHaveBeenCalled();
      expect(mockCache.get).not.toHaveBeenCalled();
    });
  });

  describe('caching', () => {
    it('separates cache entries when OpenAI reasoning effort or service tier changes', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      for (const openai of [
        { reasoningEffort: 'low', serviceTier: 'default' },
        { reasoningEffort: 'high', serviceTier: 'default' },
        { reasoningEffort: 'high', serviceTier: 'ultrafast' },
        { serviceTier: 'ultrafast', reasoningEffort: 'high' },
      ] as const) {
        const provider = new VercelAiProvider('openai/gpt-6.2-sol', {
          config: { providerOptions: { openai } },
        });
        await provider.callApi('Hello');
      }

      const keys = mockCache.get.mock.calls.map(([key]) => key);
      expect(new Set(keys).size).toBe(3);
      expect(keys[3]).toBe(keys[2]);
    });

    it.each([
      ['tool-calls', 'tool_calls'],
      ['content-filter', 'content_filter'],
    ])('normalizes legacy cached %s finish reasons', async (raw, normalized) => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValueOnce(
        JSON.stringify({ output: '', finishReason: raw, tokenUsage: { total: 15 } }),
      );

      const provider = new VercelAiProvider('fixture/model');
      const result = await provider.callApi('Hello');

      expect(result).toMatchObject({
        finishReason: normalized,
        tokenUsage: { total: 15 },
        cached: true,
      });
      if (normalized === 'content_filter') {
        expect(result).toMatchObject({
          output: 'Content filtered by provider',
          isRefusal: true,
          guardrails: { flagged: true },
        });
      } else {
        expect(result.isRefusal).toBeUndefined();
      }
      expect(generateText).not.toHaveBeenCalled();
    });

    it('does not cache an SDK error finish reason', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Partial response',
        finishReason: 'error',
      } as any);

      const result = await new VercelAiProvider('fixture/model').callApi('Hello');

      expect(result.finishReason).toBe('error');
      expect(mockCache.set).not.toHaveBeenCalled();
    });

    it('bypasses legacy generation entries and reuses corrected response entries', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      // Exact key produced before the AI SDK 6 option and usage correction.
      const legacyKey =
        'vercel:fixture/model:66dab383c61060b0301d3774d959f13a43ff2b121d9c9336262d8739ef2fb1ea';
      const entries = new Map([
        [legacyKey, JSON.stringify({ output: 'Old uncapped response', tokenUsage: { total: 99 } })],
      ]);
      mockCache.get.mockImplementation(async (key: string) => entries.get(key));
      mockCache.set.mockImplementation(async (key: string, value: string) => {
        entries.set(key, value);
      });
      vi.mocked(generateText).mockResolvedValueOnce({
        text: 'Fresh',
        usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8 },
        finishReason: 'length',
      } as any);
      const provider = new VercelAiProvider('fixture/model', {
        config: { apiKey: 'fixture-key', baseUrl: 'https://example.invalid/ai', maxTokens: 1 },
      });
      const fresh = await provider.callApi('cache migration fixture');
      expect(fresh).toMatchObject({
        output: 'Fresh',
        tokenUsage: { prompt: 7, completion: 1, total: 8 },
      });
      expect(fresh.cached).toBeUndefined();
      expect(generateText).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 1 }));
      expect(mockCache.get).not.toHaveBeenCalledWith(legacyKey);
      const cached = await provider.callApi('cache migration fixture');
      expect(cached).toEqual({ ...fresh, cached: true });
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it('retries cached partial output from failed streams', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValue(JSON.stringify({ output: 'Partial', finishReason: 'error' }));
      vi.mocked(generateText).mockResolvedValueOnce({ text: 'Fresh', finishReason: 'stop' } as any);
      const provider = new VercelAiProvider('fixture/model');

      expect(await provider.callApi('Hello')).toMatchObject({
        output: 'Fresh',
        finishReason: 'stop',
      });
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('Fresh'),
      );
    });

    it('does not invoke the SDK for a traced cache hit', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValueOnce(JSON.stringify({ output: 'cached response' }));

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      const result = await provider.callApi('prompt', {
        prompt: { raw: 'prompt', label: 'test' },
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
        vars: {},
      });

      expect(result).toMatchObject({ output: 'cached response', cached: true });
      expect(generateText).not.toHaveBeenCalled();
    });

    it('should return cached response when available', async () => {
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValueOnce(
        JSON.stringify({
          output: 'Cached response',
          tokenUsage: { prompt: 5, completion: 10, total: 15 },
          finishReason: 'stop',
        }),
      );

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      const result = await provider.callApi(prompt);

      expect(result).toEqual({
        output: 'Cached response',
        tokenUsage: { prompt: 5, completion: 10, total: 15 },
        finishReason: 'stop',
        cached: true,
      });
      const cacheKey = mockCache.get.mock.calls[0][0] as string;
      expect(cacheKey).toMatch(/^vercel:v2:openai\/gpt-4o-mini:[a-f0-9]{64}$/);
      expect(cacheKey).not.toContain(prompt);
    });

    it('should cache response after successful API call', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValueOnce(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      await provider.callApi(prompt);

      const cacheKey = mockCache.set.mock.calls[0][0] as string;
      expect(cacheKey).toMatch(/^vercel:v2:openai\/gpt-4o-mini:[a-f0-9]{64}$/);
      expect(cacheKey).not.toContain(prompt);
      expect(mockCache.get).toHaveBeenCalledWith(cacheKey);
      expect(mockCache.set).toHaveBeenCalledWith(
        cacheKey,
        expect.stringContaining('Fresh response'),
      );
    });

    it('should include gateway identity in cache keys without leaking secrets', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_API_KEY_A',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_TENANT_A' },
        },
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_API_KEY_B',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_TENANT_B' },
        },
      });

      await firstProvider.callApi(prompt);
      await secondProvider.callApi(prompt);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain(prompt);
      expect(firstKey).not.toContain('PFQA_VERCEL_API_KEY_A');
      expect(firstKey).not.toContain('PFQA_VERCEL_TENANT_A');
      expect(secondKey).not.toContain('PFQA_VERCEL_API_KEY_B');
      expect(secondKey).not.toContain('PFQA_VERCEL_TENANT_B');
    });

    it('should separate cache keys for different gateway header values with the same header names', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_TENANT_A' },
        },
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_TENANT_B' },
        },
      });

      await firstProvider.callApi(prompt);
      await secondProvider.callApi(prompt);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain('PFQA_VERCEL_SHARED_API_KEY');
      expect(firstKey).not.toContain('PFQA_VERCEL_TENANT_A');
      expect(secondKey).not.toContain('PFQA_VERCEL_TENANT_B');
    });

    it('should reuse cache keys for equivalent gateway header name casing', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_TENANT_A' },
        },
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'x-tenant': 'PFQA_VERCEL_TENANT_A' },
        },
      });

      await firstProvider.callApi(prompt);
      await secondProvider.callApi(prompt);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).toBe(secondKey);
      expect(firstKey).not.toContain(prompt);
      expect(firstKey).not.toContain('PFQA_VERCEL_SHARED_API_KEY');
      expect(firstKey).not.toContain('PFQA_VERCEL_TENANT_A');
    });

    it('should separate cache keys when only gateway baseUrl changes', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway-a.example.com',
          headers: { 'X-Tenant': 'PFQA_VERCEL_SHARED_TENANT' },
        },
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway-b.example.com',
          headers: { 'X-Tenant': 'PFQA_VERCEL_SHARED_TENANT' },
        },
      });

      await firstProvider.callApi(prompt);
      await secondProvider.callApi(prompt);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain(prompt);
      expect(firstKey).not.toContain('PFQA_VERCEL_SHARED_API_KEY');
      expect(firstKey).not.toContain('PFQA_VERCEL_SHARED_TENANT');
      expect(firstKey).not.toContain('gateway-a.example.com');
      expect(secondKey).not.toContain('gateway-b.example.com');
    });

    it('should reuse cache keys when the same API key resolves from different sources', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const prompt = 'PFQA_VERCEL_PROMPT_SENTINEL';
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: 'PFQA_VERCEL_SHARED_API_KEY',
          baseUrl: 'https://gateway.example.com/shared',
        },
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKeyEnvar: 'PFQA_VERCEL_CUSTOM_KEY',
          baseUrl: 'https://gateway.example.com/shared',
        },
        env: { PFQA_VERCEL_CUSTOM_KEY: 'PFQA_VERCEL_SHARED_API_KEY' } as any,
      });

      await firstProvider.callApi(prompt);
      await secondProvider.callApi(prompt);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).toBe(secondKey);
      expect(firstKey).not.toContain(prompt);
      expect(firstKey).not.toContain('PFQA_VERCEL_SHARED_API_KEY');
    });

    it('should reuse cache keys when optional config auth fields are undefined', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const env = { VERCEL_AI_GATEWAY_API_KEY: 'PFQA_VERCEL_ENV_API_KEY' };
      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {
          apiKey: undefined,
          apiKeyEnvar: undefined,
        },
        env,
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: {},
        env,
      });

      await firstProvider.callApi('PFQA_VERCEL_PROMPT_SENTINEL');
      await secondProvider.callApi('PFQA_VERCEL_PROMPT_SENTINEL');

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).toBe(secondKey);
      expect(firstKey).not.toContain('PFQA_VERCEL_ENV_API_KEY');
    });

    it('should separate cache keys for custom env var API key values without leaking them', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockResolvedValue(createFreshTextResult() as any);

      const firstProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: { apiKeyEnvar: 'PFQA_VERCEL_CUSTOM_KEY' },
        env: { PFQA_VERCEL_CUSTOM_KEY: 'PFQA_VERCEL_CUSTOM_KEY_A' } as any,
      });
      const secondProvider = new VercelAiProvider('openai/gpt-4o-mini', {
        config: { apiKeyEnvar: 'PFQA_VERCEL_CUSTOM_KEY' },
        env: { PFQA_VERCEL_CUSTOM_KEY: 'PFQA_VERCEL_CUSTOM_KEY_B' } as any,
      });

      await firstProvider.callApi('PFQA_VERCEL_PROMPT_SENTINEL');
      await secondProvider.callApi('PFQA_VERCEL_PROMPT_SENTINEL');

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain('PFQA_VERCEL_CUSTOM_KEY_A');
      expect(secondKey).not.toContain('PFQA_VERCEL_CUSTOM_KEY_B');
    });

    it('should not cache error responses', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockRejectedValueOnce(new Error('API error'));

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      await provider.callApi('Hello');

      expect(mockCache.set).not.toHaveBeenCalled();
    });

    it('should bypass cache when bustCache is true', async () => {
      const { generateText } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValueOnce(
        JSON.stringify({
          output: 'Cached response',
        }),
      );
      vi.mocked(generateText).mockResolvedValueOnce(createFreshTextResult() as any);

      const provider = new VercelAiProvider('openai/gpt-4o-mini');
      const result = await provider.callApi('Hello', { bustCache: true } as any);

      expect(result.output).toBe('Fresh response');
      expect(result.cached).toBeUndefined();
    });
  });

  describe('evaluation caller cancellation', () => {
    it.each(['text', 'streaming', 'structured output'])(
      'propagates the caller reason for unfinished %s without recording a target',
      async (mode) => {
        const { generateText, streamText } = await import('ai');
        const caller = new AbortController();
        const reason = new Error('pause the evaluation');
        const onTargetResponse = vi.fn();
        vi.mocked(generateText).mockImplementationOnce(async () => {
          caller.abort(reason);
          throw new DOMException('SDK request aborted', 'AbortError');
        });
        vi.mocked(streamText).mockReturnValueOnce({
          fullStream: (async function* () {
            caller.abort(reason);
            yield { type: 'abort' };
          })(),
          usage: Promise.resolve(undefined),
          finishReason: Promise.resolve(undefined),
          providerMetadata: Promise.resolve(undefined),
        } as any);
        const provider = new VercelAiProvider('fixture/model', {
          config: {
            streaming: mode === 'streaming',
            ...(mode === 'structured output' ? { responseSchema: { type: 'object' } } : {}),
          },
        });

        // A grader has the evaluation collector but no target identity. Its
        // cancellation must still unwind without contributing a target snapshot.
        await expect(
          withProviderCallExecutionContext({ onTargetResponse }, () =>
            provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
          ),
        ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
        expect(onTargetResponse).not.toHaveBeenCalled();
        expect(mockCache.set).not.toHaveBeenCalled();
      },
    );

    it('propagates an already-aborted evaluation before reading the cache or SDK', async () => {
      const { generateText, streamText } = await import('ai');
      const caller = new AbortController();
      const reason = new Error('evaluation already paused');
      caller.abort(reason);
      const provider = new VercelAiProvider('fixture/model');

      await expect(
        withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(mockCache.get).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(streamText).not.toHaveBeenCalled();
    });

    it.each([
      { streaming: false, errorName: 'Error' },
      { streaming: true, errorName: 'Error' },
      { streaming: false, errorName: 'TimeoutError' },
      { streaming: true, errorName: 'TimeoutError' },
    ])(
      'retains an independent $errorName during caller cancellation (streaming: $streaming)',
      async ({ streaming, errorName }) => {
        const { generateText, streamText } = await import('ai');
        const caller = new AbortController();
        const failure = Object.assign(new Error('Independent provider failure'), {
          name: errorName,
        });
        const fail = () => {
          caller.abort(new Error('concurrent evaluation pause'));
          throw failure;
        };
        vi.mocked(generateText).mockImplementationOnce(async () => fail());
        vi.mocked(streamText).mockImplementationOnce(() => fail());
        const provider = new VercelAiProvider('fixture/model', { config: { streaming } });
        const onTargetResponse = vi.fn();

        await expect(
          withProviderCallExecutionContext({ onTargetResponse }, () =>
            provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
          ),
        ).resolves.toEqual({ error: 'API call error: Independent provider failure' });
        expect(onTargetResponse).not.toHaveBeenCalled();
      },
    );

    it.each([
      { streaming: false, callerFirst: false },
      { streaming: true, callerFirst: false },
      { streaming: false, callerFirst: true },
      { streaming: true, callerFirst: true },
    ])(
      'keeps the first cancellation source (streaming: $streaming, caller first: $callerFirst)',
      async ({ streaming, callerFirst }) => {
        const { generateText, streamText } = await import('ai');
        const caller = new AbortController();
        const reason = new Error('pause while the SDK is unwinding');
        vi.useFakeTimers();
        try {
          const cancel = () => {
            if (callerFirst) {
              caller.abort(reason);
              vi.advanceTimersByTime(100);
            } else {
              vi.advanceTimersByTime(100);
              caller.abort(reason);
            }
            throw new DOMException('SDK request aborted', 'AbortError');
          };
          vi.mocked(generateText).mockImplementationOnce(async () => cancel());
          vi.mocked(streamText).mockImplementationOnce(() => cancel());
          const provider = new VercelAiProvider('fixture/model', {
            config: { streaming, timeout: 100 },
          });
          const result = withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
            provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
          );

          if (callerFirst) {
            await expect(result).rejects.toMatchObject({ name: 'AbortError', cause: reason });
          } else {
            await expect(result).resolves.toEqual({ error: 'Request timed out after 100ms' });
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each(['text', 'streaming', 'structured output'])(
      'retains completed %s when caller cancellation races with SDK settlement',
      async (mode) => {
        const { generateText, streamText } = await import('ai');
        const caller = new AbortController();
        const reason = new Error('pause after the SDK completed');
        const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };
        const providerMetadata = { gateway: { cost: 0.25 } };
        vi.mocked(generateText).mockImplementationOnce(async () => {
          caller.abort(reason);
          return {
            text: 'completed target',
            output: { answer: 'completed target' },
            usage,
            finishReason: 'stop',
            providerMetadata,
          } as any;
        });
        vi.mocked(streamText).mockReturnValueOnce({
          fullStream: (async function* () {
            yield { type: 'text-delta', text: 'completed target' };
            yield { type: 'finish', totalUsage: usage, finishReason: 'stop' };
            caller.abort(reason);
          })(),
          usage: Promise.resolve(usage),
          finishReason: Promise.resolve('stop'),
          providerMetadata: Promise.resolve(providerMetadata),
        } as any);
        const provider = new VercelAiProvider('fixture/model', {
          config: {
            streaming: mode === 'streaming',
            ...(mode === 'structured output' ? { responseSchema: { type: 'object' } } : {}),
          },
        });
        const onTargetResponse = vi.fn();

        await expect(
          withProviderCallExecutionContext({ onTargetResponse, targetProvider: provider }, () =>
            provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
          ),
        ).resolves.toEqual({
          output:
            mode === 'structured output' ? { answer: 'completed target' } : 'completed target',
          cost: 0.25,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
          finishReason: 'stop',
        });
        expect(onTargetResponse).not.toHaveBeenCalled();
      },
    );
  });

  describe('callApi() - structured output', () => {
    it.each(['caller cancellation', 'timeout'])(
      'retains an independently filtered structured response during %s',
      async (interruption) => {
        const { generateText, NoObjectGeneratedError } = await import('ai');
        const controller = new AbortController();
        vi.useFakeTimers();
        try {
          vi.mocked(isCacheEnabled).mockReturnValue(true);
          vi.mocked(generateText).mockImplementationOnce(async () => {
            if (interruption === 'caller cancellation') {
              controller.abort();
            } else {
              vi.advanceTimersByTime(100);
            }
            throw new NoObjectGeneratedError({
              text: 'Refused',
              finishReason: 'content-filter',
              response: { id: 'fixture', modelId: 'fixture/model', timestamp: new Date() },
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as any,
            });
          });
          const provider = new VercelAiProvider('fixture/model', {
            config: { responseSchema: { type: 'object' }, timeout: 100 },
          });

          const result = await provider.callApi('Hello', undefined, {
            abortSignal: controller.signal,
          });

          expect(result).toEqual({
            output: 'Refused',
            finishReason: 'content_filter',
            isRefusal: true,
            guardrails: { flagged: true },
            tokenUsage: { prompt: 1, completion: 1, total: 2, numRequests: 1 },
          });
          expect(mockCache.set).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('enables native SDK telemetry for traced structured output calls', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockImplementationOnce(async () => {
        expectActiveEvaluationParent();
        return {
          output: { value: 'result' },
          usage: { inputTokens: 1, outputTokens: 2 },
          finishReason: 'stop',
        } as any;
      });

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { responseSchema: { type: 'object' } },
      });
      await provider.callApi('prompt', {
        prompt: { raw: 'prompt', label: 'test' },
        traceparent: testTraceparent,
        vars: {},
      });

      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          experimental_telemetry: expect.objectContaining({
            isEnabled: true,
            recordInputs: false,
            recordOutputs: false,
          }),
        }),
      );
    });

    it('should return object response with schema', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        output: { sentiment: 'positive', confidence: 0.95 },
        usage: { inputTokens: 15, outputTokens: 25, totalTokens: 40 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          responseSchema: {
            type: 'object',
            properties: {
              sentiment: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
              confidence: { type: 'number' },
            },
            required: ['sentiment', 'confidence'],
          },
        },
      });
      const result = await provider.callApi('Analyze this text');

      expect(result).toEqual({
        output: { sentiment: 'positive', confidence: 0.95 },
        tokenUsage: {
          prompt: 15,
          completion: 25,
          total: 40,
          numRequests: 1,
        },
        finishReason: 'stop',
      });
    });

    it('should pass schema to generateText', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        output: { name: 'Test', value: 42 },
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      } as any);

      const testSchema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          value: { type: 'number' },
        },
      };

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          responseSchema: testSchema,
          temperature: 0.5,
          maxTokens: 48,
        },
      });
      await provider.callApi('Generate data');

      expect(vi.mocked(generateText)).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'Generate data' }],
          // OpenAI requires additionalProperties: false, so provider auto-adds it
          output: { schema: { ...testSchema, additionalProperties: false } },
          temperature: 0.5,
          maxOutputTokens: 48,
        }),
      );
    });

    it('should handle structured output errors', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockRejectedValueOnce(new Error('Schema validation failed'));

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          responseSchema: {
            type: 'object',
            properties: { data: { type: 'string' } },
          },
        },
      });
      const result = await provider.callApi('Generate data');

      expect(result).toEqual({
        error: 'API call error: Schema validation failed',
      });
    });

    it('should handle structured output timeout errors', async () => {
      const { generateText } = await import('ai');
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      vi.mocked(generateText).mockRejectedValueOnce(abortError);

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          responseSchema: { type: 'object', properties: {} },
          timeout: 8000,
        },
      });
      const result = await provider.callApi('Generate data');

      expect(result).toEqual({
        error: 'Request timed out after 8000ms',
      });
    });

    it('should prioritize structured output over streaming', async () => {
      const { generateText, streamText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        output: { result: 'structured' },
        usage: { inputTokens: 10, outputTokens: 15 },
        finishReason: 'stop',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: {
          streaming: true,
          responseSchema: { type: 'object', properties: { result: { type: 'string' } } },
        },
      });
      const result = await provider.callApi('Test');

      expect(vi.mocked(generateText)).toHaveBeenCalled();
      expect(vi.mocked(streamText)).not.toHaveBeenCalled();
      expect(result.output).toEqual({ result: 'structured' });
    });

    it('should normalize the AI SDK finish reason for structured output', async () => {
      const { generateText } = await import('ai');
      vi.mocked(generateText).mockResolvedValueOnce({
        output: {},
        usage: { inputTokens: 15, outputTokens: 0, totalTokens: 15 },
        finishReason: 'content-filter',
      } as any);

      const provider = new VercelAiProvider('openai/gpt-4o', {
        config: { responseSchema: { type: 'object', properties: {} } },
      });
      const result = await provider.callApi('Analyze this text');

      expect(result.finishReason).toBe('content_filter');
    });
  });
});

describe('VercelAiEmbeddingProvider', () => {
  let mockCache: {
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    mockCache = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getCache).mockResolvedValue(mockCache as any);
    vi.mocked(isCacheEnabled).mockReturnValue(false);

    const { embed } = await import('ai');
    vi.mocked(embed).mockReset();
  });

  describe('constructor', () => {
    it('should create a provider with default options', () => {
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      expect(provider.modelName).toBe('openai/text-embedding-3-small');
      expect(provider.config).toEqual({});
    });
  });

  describe('id()', () => {
    it('should return correct provider id', () => {
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      expect(provider.id()).toBe('vercel:embedding:openai/text-embedding-3-small');
    });
  });

  describe('toString()', () => {
    it('should return correct string representation', () => {
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      expect(provider.toString()).toBe(
        '[Vercel AI Gateway Embedding Provider openai/text-embedding-3-small]',
      );
    });
  });

  describe('callApi()', () => {
    it('should return error for callApi on embedding provider', async () => {
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      const result = await provider.callApi('test');

      expect(result).toEqual({
        error: 'Use callEmbeddingApi for embedding models',
      });
    });
  });

  describe('callEmbeddingApi()', () => {
    it('combines embedding cancellation with the SDK timeout and does not cache an aborted request', async () => {
      const { embed } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      let markStarted!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        markStarted = resolve;
      });
      vi.mocked(embed).mockImplementation(({ abortSignal }) => {
        if (!abortSignal) {
          throw new Error('Embedding SDK received no signal');
        }
        markStarted(abortSignal);
        return new Promise<never>((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      });
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      expect(provider.supportsEmbeddingCancellation).toBe(true);
      const controller = new AbortController();
      const request = provider.callEmbeddingApi('prompt', undefined, {
        abortSignal: controller.signal,
      });
      try {
        const combined = await started;
        expect(combined).not.toBe(controller.signal);
        expect(combined.aborted).toBe(false);
        const reason = new Error('evaluation cancelled');
        controller.abort(reason);
        await expect(request).rejects.toBe(reason);
        expect(combined.reason).toBe(reason);
        expect(mockCache.set).not.toHaveBeenCalled();
      } finally {
        controller.abort();
        await Promise.allSettled([request]);
      }
    });

    it('enables native SDK telemetry for traced embedding calls', async () => {
      const { embed } = await import('ai');
      vi.mocked(embed).mockImplementationOnce(async () => {
        expectActiveEvaluationParent();
        return {
          embedding: [0.1, 0.2],
          usage: { tokens: 2 },
        } as any;
      });

      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      await provider.callEmbeddingApi('prompt', {
        prompt: { raw: 'prompt', label: 'test' },
        traceparent: testTraceparent,
        vars: {},
      });

      expect(embed).toHaveBeenCalledWith(
        expect.objectContaining({
          experimental_telemetry: {
            isEnabled: true,
            functionId: 'vercel:embedding:openai/text-embedding-3-small',
            recordInputs: false,
            recordOutputs: false,
          },
        }),
      );
    });

    it('should return embedding vector', async () => {
      const { embed } = await import('ai');
      vi.mocked(embed).mockResolvedValueOnce({
        embedding: [0.1, 0.2, 0.3, 0.4, 0.5],
        usage: { tokens: 10 },
      } as any);

      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      const result = await provider.callEmbeddingApi('Test text');

      expect(result).toEqual({
        embedding: [0.1, 0.2, 0.3, 0.4, 0.5],
        tokenUsage: {
          total: 10,
        },
      });
    });

    it('should handle API errors', async () => {
      const { embed } = await import('ai');
      vi.mocked(embed).mockRejectedValueOnce(new Error('Embedding API error'));

      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      const result = await provider.callEmbeddingApi('Test text');

      expect(result).toEqual({
        error: 'API call error: Embedding API error',
      });
    });

    it('should cache embedding responses', async () => {
      const { embed } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(embed).mockResolvedValueOnce(createEmbeddingResult() as any);

      const input = 'PFQA_VERCEL_EMBEDDING_INPUT_SENTINEL';
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      await provider.callEmbeddingApi(input);

      const cacheKey = mockCache.set.mock.calls[0][0] as string;
      expect(cacheKey).toMatch(/^vercel:embedding:openai\/text-embedding-3-small:[a-f0-9]{64}$/);
      expect(cacheKey).not.toContain(input);
      expect(mockCache.get).toHaveBeenCalledWith(cacheKey);
      expect(mockCache.set).toHaveBeenCalledWith(cacheKey, expect.any(String));
    });

    it('should include gateway identity in embedding cache keys without leaking secrets', async () => {
      const { embed } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(embed).mockResolvedValue(createEmbeddingResult() as any);

      const input = 'PFQA_VERCEL_EMBEDDING_INPUT_SENTINEL';
      const firstProvider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small', {
        config: {
          apiKey: 'PFQA_VERCEL_EMBEDDING_API_KEY_A',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_EMBEDDING_TENANT_A' },
        },
      });
      const secondProvider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small', {
        config: {
          apiKey: 'PFQA_VERCEL_EMBEDDING_API_KEY_B',
          baseUrl: 'https://gateway.example.com/shared',
          headers: { 'X-Tenant': 'PFQA_VERCEL_EMBEDDING_TENANT_B' },
        },
      });

      await firstProvider.callEmbeddingApi(input);
      await secondProvider.callEmbeddingApi(input);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain(input);
      expect(firstKey).not.toContain('PFQA_VERCEL_EMBEDDING_API_KEY_A');
      expect(firstKey).not.toContain('PFQA_VERCEL_EMBEDDING_TENANT_A');
      expect(secondKey).not.toContain('PFQA_VERCEL_EMBEDDING_API_KEY_B');
      expect(secondKey).not.toContain('PFQA_VERCEL_EMBEDDING_TENANT_B');
    });

    it('should separate embedding cache keys when only gateway baseUrl changes', async () => {
      const { embed } = await import('ai');
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(embed).mockResolvedValue(createEmbeddingResult() as any);

      const input = 'PFQA_VERCEL_EMBEDDING_INPUT_SENTINEL';
      const firstProvider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small', {
        config: {
          apiKey: 'PFQA_VERCEL_EMBEDDING_SHARED_API_KEY',
          baseUrl: 'https://gateway-a.example.com',
          headers: { 'X-Tenant': 'PFQA_VERCEL_EMBEDDING_SHARED_TENANT' },
        },
      });
      const secondProvider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small', {
        config: {
          apiKey: 'PFQA_VERCEL_EMBEDDING_SHARED_API_KEY',
          baseUrl: 'https://gateway-b.example.com',
          headers: { 'X-Tenant': 'PFQA_VERCEL_EMBEDDING_SHARED_TENANT' },
        },
      });

      await firstProvider.callEmbeddingApi(input);
      await secondProvider.callEmbeddingApi(input);

      const firstKey = mockCache.get.mock.calls[0][0] as string;
      const secondKey = mockCache.get.mock.calls[1][0] as string;

      expect(firstKey).not.toBe(secondKey);
      expect(firstKey).not.toContain(input);
      expect(firstKey).not.toContain('PFQA_VERCEL_EMBEDDING_SHARED_API_KEY');
      expect(firstKey).not.toContain('PFQA_VERCEL_EMBEDDING_SHARED_TENANT');
      expect(firstKey).not.toContain('gateway-a.example.com');
      expect(secondKey).not.toContain('gateway-b.example.com');
    });

    it('should return cached embedding when available', async () => {
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      mockCache.get.mockResolvedValueOnce(
        JSON.stringify({
          embedding: [0.5, 0.6, 0.7],
          tokenUsage: { total: 8 },
        }),
      );

      const input = 'PFQA_VERCEL_EMBEDDING_INPUT_SENTINEL';
      const provider = new VercelAiEmbeddingProvider('openai/text-embedding-3-small');
      const result = await provider.callEmbeddingApi(input);

      expect(result).toEqual({
        embedding: [0.5, 0.6, 0.7],
        tokenUsage: { total: 8 },
        cached: true,
      });
      const cacheKey = mockCache.get.mock.calls[0][0] as string;
      expect(cacheKey).toMatch(/^vercel:embedding:openai\/text-embedding-3-small:[a-f0-9]{64}$/);
      expect(cacheKey).not.toContain(input);
    });
  });
});

describe.each(['generation', 'embedding'])('ambient gateway auth (%s)', (task) => {
  let mockCache: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  const createProvider = (config = {}, env = {}) =>
    task === 'embedding'
      ? new VercelAiEmbeddingProvider('fixture/model', { config, env })
      : new VercelAiProvider('fixture/model', { config, env });
  const call = (provider: VercelAiProvider | VercelAiEmbeddingProvider) =>
    provider instanceof VercelAiEmbeddingProvider
      ? provider.callEmbeddingApi('Hello')
      : provider.callApi('Hello');

  beforeEach(async () => {
    vi.clearAllMocks();
    const entries = new Map<string, string>();
    mockCache = {
      get: vi.fn(async (key: string) => entries.get(key)),
      set: vi.fn(async (key: string, value: string) => {
        entries.set(key, value);
      }),
    };
    vi.mocked(getCache).mockResolvedValue(mockCache as any);
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    const { generateText, embed } = await import('ai');
    vi.mocked(generateText)
      .mockReset()
      .mockResolvedValue({ text: 'Fresh' } as any);
    vi.mocked(embed)
      .mockReset()
      .mockResolvedValue({ embedding: [1, 2] } as any);
  });

  it('separates ambient API-key accounts and reuses the same account cache', async () => {
    const { createGateway } = await import('ai');
    mockProcessEnv({ AI_GATEWAY_API_KEY: 'fixture-account-a' });
    await call(createProvider());
    mockProcessEnv({ AI_GATEWAY_API_KEY: 'fixture-account-b' });
    expect((await call(createProvider())).cached).toBeUndefined();
    expect((await call(createProvider())).cached).toBe(true);
    expect(vi.mocked(createGateway).mock.calls.map(([config]) => config?.apiKey)).toEqual([
      'fixture-account-a',
      'fixture-account-b',
    ]);
    expect(mockCache.set).toHaveBeenCalledTimes(2);
  });

  it('bypasses cache when the SDK resolves OIDC authentication', async () => {
    const { createGateway } = await import('ai');
    mockProcessEnv({ AI_GATEWAY_API_KEY: undefined });
    await call(createProvider());
    await call(createProvider());
    expect(createGateway).toHaveBeenCalledWith(expect.objectContaining({ apiKey: undefined }));
    expect(mockCache.get).not.toHaveBeenCalled();
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('uses the same API-key snapshot for the cache and SDK request', async () => {
    const { createGateway } = await import('ai');
    mockCache.get.mockImplementationOnce(async () => {
      mockProcessEnv({ AI_GATEWAY_API_KEY: 'changed-during-cache-read' });
      return undefined;
    });
    await call(createProvider());
    expect(createGateway).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'fixture-default-key' }),
    );
  });

  it.each([
    [{ apiKey: 'explicit', apiKeyEnvar: 'CUSTOM_GATEWAY_KEY' }, {}, 'explicit'],
    [{ apiKeyEnvar: 'CUSTOM_GATEWAY_KEY' }, {}, 'custom'],
    [
      { apiKeyEnvar: 'MISSING_GATEWAY_KEY' },
      { VERCEL_AI_GATEWAY_API_KEY: 'override' },
      'fixture-default-key',
    ],
    [{}, { VERCEL_AI_GATEWAY_API_KEY: 'override' }, 'override'],
    [{}, { VERCEL_AI_GATEWAY_API_KEY: '' }, ''],
  ])('preserves configured credential precedence for %j', async (config, env, expectedKey) => {
    const { createGateway } = await import('ai');
    mockProcessEnv({ CUSTOM_GATEWAY_KEY: 'custom', MISSING_GATEWAY_KEY: undefined });
    await call(createProvider(config, env));
    expect(createGateway).toHaveBeenCalledWith(expect.objectContaining({ apiKey: expectedKey }));
  });
});

describe('createVercelProvider', () => {
  it('should create text generation provider for standard path', () => {
    const provider = createVercelProvider('vercel:openai/gpt-4o-mini');
    expect(provider).toBeInstanceOf(VercelAiProvider);
    expect(provider.id()).toBe('vercel:openai/gpt-4o-mini');
  });

  it('should create embedding provider for embedding path', () => {
    const provider = createVercelProvider('vercel:embedding:openai/text-embedding-3-small');
    expect(provider).toBeInstanceOf(VercelAiEmbeddingProvider);
    expect(provider.id()).toBe('vercel:embedding:openai/text-embedding-3-small');
  });

  it('should pass options to created provider', () => {
    const provider = createVercelProvider('vercel:openai/gpt-4o', {
      config: { temperature: 0.5 },
    }) as VercelAiProvider;
    expect(provider.config.temperature).toBe(0.5);
  });
});
