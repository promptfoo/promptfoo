import { getEventListeners } from 'node:events';

import { ClientSecretCredential } from '@azure/identity';
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import {
  afterAll,
  afterEach,
  aroundEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { getCache } from '../../../src/cache';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { AzureFoundryAgentProvider } from '../../../src/providers/azure/foundry-agent';
import { registerTracerProvider } from '../../../src/tracing/tracerProvider';
import { createDeferred } from '../../util/utils';
import { withCompletedCache } from '../openai/shared';
import {
  agent,
  createProvider,
  message,
  mockFoundry,
  projectUrl,
  reply,
} from './foundry-agent-transport';

const tool = {
  type: 'function_call',
  id: 'fc_123',
  call_id: 'call_123',
  name: 'get_weather',
  arguments: '{"location":"Paris"}',
  status: 'completed',
};
const toolResponse = reply('resp_tool', [tool], {
  conversation: { id: 'conv_123' },
  usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
});
const mixedResponse = reply('resp_mixed', [
  {
    ...tool,
    id: 'fc_weather_next',
    call_id: 'call_weather_next',
    arguments: '{"location":"London"}',
  },
  { ...tool, id: 'fc_temperature', call_id: 'call_temperature', name: 'get_temperature' },
]);

describe('AzureFoundryAgentProvider', () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  const { lookup, respond, respondWith, getToken } = mockFoundry();
  aroundEach(withCompletedCache);

  beforeAll(() => {
    registerTracerProvider(tracerProvider);
  });

  afterAll(async () => {
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  beforeEach(() => {
    exporter.reset();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'debug').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['rate_limit_exceeded', 'rate_limit'],
    ['insufficient_quota', 'quota'],
    ['invalid_prompt', undefined],
  ])('retains the retry classification of an in-band %s error', async (code, kind) => {
    respond.mockResolvedValueOnce({
      ...message(''),
      status: 'failed',
      error: { code, message: '429 tokens' },
    });
    const provider = new AzureFoundryAgentProvider('weather-agent', { config: { projectUrl } });
    const result = await provider.callApi('test prompt');

    expect(result.error).toBe('429 tokens');
    expect(result.metadata?.rateLimitKind).toBe(kind);
  });
  it('does not authorize an explicit principal using a shared cached response', async () => {
    const p = createProvider();
    respond.mockResolvedValueOnce(message('ambient')).mockResolvedValueOnce(message('explicit'));
    expect((await p.callApi('same prompt')).output).toBe('ambient');
    vi.spyOn(ClientSecretCredential.prototype, 'getToken').mockResolvedValue({
      token: 'explicit-token',
      expiresOnTimestamp: Date.now() + 3_600_000,
    });
    const access = vi.spyOn(getCache(), 'get');
    const save = vi.spyOn(getCache(), 'set');
    const scoped = createProvider({
      azureTenantId: 'fixture-tenant',
      azureClientId: 'fixture-client',
      azureClientSecret: 'secret',
    });
    expect((await scoped.callApi('same prompt')).output).toBe('explicit');
    expect(respond.mock.lastCall![1].headers.get('authorization')).toBe('Bearer explicit-token');
    expect(access).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(await p.callApi('same prompt')).toMatchObject({ output: 'ambient', cached: true });
  });

  describe('instantiation', () => {
    it('uses the Foundry client without starting or reporting Azure OpenAI authentication', async () => {
      respond.mockResolvedValue(message('Foundry response'));
      const provider = createProvider({ azureClientId: 'private-client' });

      await provider.ensureInitialized();
      expect(getToken).not.toHaveBeenCalled();
      await expect(provider.callApi('hello')).resolves.toMatchObject({
        output: 'Foundry response',
      });
      expect(lookup).toHaveBeenCalledOnce();
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Service principal configuration'),
        expect.anything(),
      );
    });

    it('requires a project endpoint when the ambient URL is missing or explicitly masked', () => {
      const required = 'Azure AI Project URL must be provided';
      expect(() => new AzureFoundryAgentProvider(agent.name)).toThrow(required);
      cliState.withEnv({ AZURE_AI_PROJECT_URL: projectUrl }, () => {
        expect(
          () =>
            new AzureFoundryAgentProvider(agent.name, {
              env: { AZURE_AI_PROJECT_URL: '' },
            }),
        ).toThrow(required);
      });
    });

    it('selects the project URL from the provider, suite, file and process layers in order', async () => {
      const env = (layer: string) => ({ AZURE_AI_PROJECT_URL: projectUrl + '-' + layer });
      const checkProject = async (layer: string, options?: ReturnType<typeof env>) => {
        const provider = new AzureFoundryAgentProvider(agent.name, { env: options });
        expect((await provider.callApi('weather?')).output).toBe('ok');
        expect(respond.mock.lastCall?.[1].url).toBe(
          projectUrl + '-' + layer + '/openai/v1/responses',
        );
      };
      vi.stubEnv('AZURE_AI_PROJECT_URL', projectUrl + '-process');
      await cliState.withEnvFileOverrides(env('file'), async () => {
        await cliState.withEnv(env('suite'), async () => {
          await checkProject('provider', env('provider'));
          await checkProject('suite');
        });
        await checkProject('file');
      });
      await checkProject('process');
    });
  });

  describe('v2 responses runtime', () => {
    it('prices image-token usage from the Foundry agent Responses details', async () => {
      respond.mockResolvedValue({
        ...message('priced image'),
        model: 'gpt-image-1',
        usage: {
          input_tokens: 1_000,
          input_tokens_details: {
            image_tokens: 400,
            cached_tokens: 300,
            cached_tokens_details: { image_tokens: 200 },
          },
          output_tokens: 0,
        },
      });
      const provider = createProvider({ modelName: 'gpt-image-1' });

      const result = await provider.callApi('describe image');

      expect(result.cost).toBeCloseTo((500 * 5 + 200 * 10 + 300 * 1.25) / 1e6, 12);
    });

    it('sends a JSON message array with the preferred completion limit', async () => {
      const input = [
        { role: 'developer', content: 'Read the map' },
        {
          role: 'user',
          content: [{ type: 'input_image', image_url: 'https://example.org/map.png' }],
        },
      ];
      await createProvider({ max_tokens: 150, max_completion_tokens: 200 }).callApi(
        JSON.stringify(input),
      );
      expect(respond.mock.calls[0][0]).toMatchObject({ input, max_output_tokens: 200 });
    });

    it('keeps prompt callbacks isolated from cached provider callbacks across calls', async () => {
      const providerCallback = vi.fn().mockResolvedValue('provider');
      const firstOverride = vi.fn().mockResolvedValue('first');
      const secondOverride = vi.fn().mockResolvedValue('second');
      const provider = createProvider({ functionToolCallbacks: { get_weather: providerCallback } });
      for (const [callback, expected] of [
        [undefined, 'provider'],
        [firstOverride, 'first'],
        [secondOverride, 'second'],
        [undefined, 'provider'],
      ] as const) {
        respondWith(toolResponse, message('finished'));
        const result = await provider.callApi(
          'test prompt',
          callback
            ? ({
                prompt: { config: { functionToolCallbacks: { get_weather: callback } } },
              } as any)
            : undefined,
        );
        expect(result.output).toBe('finished');
        expect(respond.mock.lastCall?.[0].input[0].output).toBe(expected);
      }
      expect(providerCallback).toHaveBeenCalledTimes(2);
      expect(firstOverride).toHaveBeenCalledOnce();
      expect(secondOverride).toHaveBeenCalledOnce();
    });

    it.each([
      ['maxPollTimeMs', '100'],
      ['maxPollTimeMs', -1],
      ['maxPollTimeMs', NaN],
      ['maxPollTimeMs', Infinity],
      ['timeoutMs', -1],
      ['timeoutMs', 1000.5],
      ['timeoutMs', '1000'],
      ['timeoutMs', 2_147_483_648],
    ] as const)('rejects invalid %s %s before initialization', async (field, value) => {
      const provider = createProvider({ [field]: value });
      const result = await provider.callApi('test prompt');
      expect(getToken).not.toHaveBeenCalled();
      expect(result.error).toContain(field);
    });

    it.each([
      ['timeoutMs', 0],
      ['maxPollTimeMs', null],
    ] as const)('validates an explicit prompt override for %s', async (field, value) => {
      const provider = createProvider({ [field]: 100 });
      const result = await provider.callApi('test prompt', {
        prompt: { config: { [field]: value } },
      } as any);
      expect(getToken).not.toHaveBeenCalled();
      expect(result.error).toContain(field);
    });

    it('stops before calling a tool when a zero budget overrides an invalid provider budget', async () => {
      respond.mockResolvedValue(toolResponse);
      const callback = vi.fn();
      const provider = createProvider({
        maxPollTimeMs: NaN,
        functionToolCallbacks: { get_weather: callback },
      });
      const result = await provider.callApi('test prompt', {
        prompt: { config: { maxPollTimeMs: 0 } },
      } as any);
      expect(result.error).toContain('tool-calling loop timed out after 0ms');
      expect(callback).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledOnce();
    });

    it('accepts a direct response and bypasses caching with a zero prompt budget', async () => {
      vi.useFakeTimers();
      const provider = createProvider();
      expect((await provider.callApi('test prompt')).output).toBe('ok');
      respond.mockImplementation(async () => {
        vi.advanceTimersByTime(2000);
        return message('direct response');
      });
      expect(
        await provider.callApi('test prompt', { prompt: { config: { maxPollTimeMs: 0 } } } as any),
      ).toMatchObject({ output: 'direct response' });
      expect(await provider.callApi('test prompt')).toMatchObject({ output: 'ok', cached: true });
    });

    it.each(['no', 'unrelated'] as const)(
      'returns unresolved calls with a zero tool-loop timeout and %s callbacks',
      async (callbackConfig) => {
        respond.mockResolvedValue(toolResponse);
        const callback = vi.fn().mockResolvedValue('Should not run');
        const provider = createProvider({
          maxPollTimeMs: 0,
          functionToolCallbacks:
            callbackConfig === 'unrelated' ? { get_temperature: callback } : undefined,
        });

        const result = await provider.callApi('test prompt');

        expect(result.error).toBeUndefined();
        expect(result.output).toContain('"type":"function_call"');
        expect(result.output).toContain('"call_id":"call_123"');
        expect(result.output).toContain('"name":"get_weather"');
        expect(callback).not.toHaveBeenCalled();
        expect(respond).toHaveBeenCalledOnce();
      },
    );

    it('executes a prompt-level callback with context and traces both turns', async () => {
      const provider = createProvider();
      expect((await provider.callApi('test prompt')).output).toBe('ok');
      exporter.reset();
      respondWith(toolResponse, message('Tool finished'));
      const callback = vi.fn().mockResolvedValue({ forecast: 'sunny' });

      const result = await provider.callApi('test prompt', {
        prompt: {
          config: {
            functionToolCallbacks: {
              get_weather: callback,
            },
          },
        },
      } as any);

      expect(callback).toHaveBeenCalledWith(
        '{"location":"Paris"}',
        expect.objectContaining({
          threadId: 'conv_123',
          runId: 'resp_tool',
          assistantId: 'agent_123',
          provider: 'azure-foundry',
        }),
      );
      expect(respond.mock.calls[2][0].input).toEqual([
        { type: 'function_call_output', call_id: 'call_123', output: '{"forecast":"sunny"}' },
      ]);
      expect(result.output).toBe('Tool finished');
      const turnSpans = exporter
        .getFinishedSpans()
        .filter((span) => span.name.startsWith('gen_ai.turn '));
      expect(turnSpans.map((span) => span.name)).toEqual(['gen_ai.turn 1', 'gen_ai.turn 2']);
      expect(turnSpans.map((span) => span.attributes['gen_ai.turn.index'])).toEqual([1, 2]);
      expect(turnSpans.every((span) => span.status?.code === SpanStatusCode.OK)).toBe(true);
      expect(await provider.callApi('test prompt')).toMatchObject({ output: 'ok', cached: true });
    });

    it.each([
      { callback: async () => ({ temperature: 72n }), error: 'BigInt' },
      {
        callback: async () => {
          throw new Error('lookup unavailable');
        },
        error: 'lookup unavailable',
      },
      { callback: '(() =>', error: 'Unexpected' },
    ])('submits and traces callback errors ($error)', async ({ callback, error }) => {
      respondWith(toolResponse, message('handled'));
      const result = await createProvider().callApi('weather?', {
        prompt: { config: { functionToolCallbacks: { get_weather: callback } } },
      } as any);
      expect(result.output).toBe('handled');
      expect(result.tokenUsage).toMatchObject({ total: 45, numRequests: 2 });
      const output = respond.mock.calls[1][0].input[0];
      expect(output.call_id).toBe('call_123');
      expect(JSON.parse(output.output).error).toContain(error);
      expect(
        exporter.getFinishedSpans().find((span) => span.name === 'execute_tool get_weather'),
      ).toMatchObject({
        attributes: { 'gen_ai.tool.call.id': 'call_123', 'tool.is_error': true },
        status: { code: SpanStatusCode.ERROR, message: expect.stringContaining(error) },
      });
    });

    it.each([
      [
        'HTTP failure',
        () => Response.json({ error: { message: 'model request failed' } }, { status: 400 }),
      ],
      [
        'failed response',
        () => ({
          ...message('partial'),
          status: 'failed',
          error: { message: 'model request failed' },
        }),
      ],
    ] as const)('marks the turn span on a %s and skips caching the error', async (_, failure) => {
      respondWith(failure());
      const provider = createProvider();
      expect((await provider.callApi('weather?')).error).toContain('model request failed');
      expect(
        exporter.getFinishedSpans().find((span) => span.name === 'gen_ai.turn 1')?.status,
      ).toMatchObject({
        code: SpanStatusCode.ERROR,
        message: expect.stringContaining('model request failed'),
      });
      expect((await provider.callApi('weather?')).output).toBe('ok');
    });

    it('replays the resolved legacy agent identity and distinguishes upstream cache reads from local hits', async () => {
      lookup
        .mockResolvedValueOnce(Response.json({ error: { message: 'missing' } }, { status: 404 }))
        .mockResolvedValueOnce(
          Response.json({ data: [agent, { ...agent, name: 'legacy-weather', id: 'asst_legacy' }] }),
        );
      respondWith({
        ...message('cached result'),
        model: 'gpt-5.6',
        usage: {
          input_tokens: 2_000,
          output_tokens: 1_000,
          total_tokens: 3_000,
          input_tokens_details: { cached_tokens: 500 },
        },
      });
      const call = () => createProvider({}, 'asst_legacy').callApi('weather in Paris');
      const fresh = await call();
      expect(fresh).not.toHaveProperty('__promptfooFoundryAgent');
      expect(fresh.cost).toBeCloseTo((1_500 * 5 + 500 * 0.5 + 1_000 * 30) / 1e6, 12);
      expect(fresh.tokenUsage).toMatchObject({
        prompt: 2_000,
        completion: 1_000,
        cached: 500,
        total: 3_000,
        completionDetails: { cacheReadInputTokens: 500 },
      });
      const freshSpan = exporter
        .getFinishedSpans()
        .find((span) => span.name === 'invoke_agent legacy-weather');
      expect(respond.mock.calls[0][0].agent_reference).toEqual({
        name: 'legacy-weather',
        type: 'agent_reference',
      });
      expect(freshSpan?.attributes).toMatchObject({
        'gen_ai.provider.name': 'azure.ai.openai',
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.id': 'asst_legacy',
        'gen_ai.agent.name': 'legacy-weather',
        'gen_ai.usage.cache_read.input_tokens': 500,
      });
      expect(freshSpan?.attributes).not.toHaveProperty('gen_ai.request.model');
      expect(freshSpan?.attributes).not.toHaveProperty('promptfoo.usage.cached_response_tokens');

      exporter.reset();
      const replay = await call();
      expect(fresh.tokenUsage?.cached).toBe(500);
      expect(replay).toEqual({
        ...fresh,
        cached: true,
        tokenUsage: { ...fresh.tokenUsage, cached: 3_000 },
      });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(respond).toHaveBeenCalledOnce();
      const finished = exporter.getFinishedSpans();
      expect(finished.some((span) => span.name.startsWith('gen_ai.turn '))).toBe(false);
      expect(
        finished.find((span) => span.name === 'invoke_agent legacy-weather')?.attributes,
      ).toMatchObject({
        'gen_ai.agent.id': 'asst_legacy',
        'gen_ai.agent.name': 'legacy-weather',
        'gen_ai.usage.cache_read.input_tokens': 500,
        'promptfoo.cache_hit': true,
        'promptfoo.usage.cached_response_tokens': 3_000,
      });
    });

    it('restores agent identity and zero upstream cache reads from a persisted v2 response', async () => {
      // Key and replay fields written by the first v2 writer (#11081) for this project and prompt.
      const key =
        'azure_foundry_agent:agent_123:106d5bf7c811b207bd7e481b81850738c104cb914d90e47f8a62bbe28e34b513:b9fb2fa5bf3b8a2ef8401455a6ec6da96379a9cec4c62e9b5b7e5ffbe842e7c5';
      await getCache().set(key, {
        output: 'legacy',
        cached: false,
        tokenUsage: { numRequests: 1, prompt: 10, completion: 5, cached: 0, total: 15 },
        __promptfooFoundryAgent: { id: 'agent_123', name: 'weather-agent' },
      });
      const result = await createProvider(
        { projectUrl: 'https://test.services.ai.azure.com/api/projects/test-project' },
        'agent_123',
      ).callApi('weather?');
      expect(result).toMatchObject({
        output: 'legacy',
        cached: true,
        tokenUsage: { total: 15, cached: 15, completionDetails: { cacheReadInputTokens: 0 } },
      });
      expect(result).not.toHaveProperty('__promptfooFoundryAgent');
      expect(
        exporter.getFinishedSpans().find((span) => span.name === 'invoke_agent weather-agent')
          ?.attributes,
      ).toMatchObject({
        'gen_ai.agent.id': 'agent_123',
        'gen_ai.agent.name': 'weather-agent',
      });
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each([99, 100])(
      'does not execute callbacks from a mixed batch returned after %sms of a 100ms budget',
      async (elapsedMs) => {
        vi.useFakeTimers();
        respond.mockResolvedValueOnce(toolResponse).mockImplementationOnce(async () => {
          vi.advanceTimersByTime(elapsedMs);
          return mixedResponse;
        });
        const callback = vi.fn().mockResolvedValue('sunny');
        const provider = createProvider({
          maxPollTimeMs: 100,
          functionToolCallbacks: { get_weather: callback },
        });

        const result = await provider.callApi('test prompt');

        expect(callback).toHaveBeenCalledOnce();
        expect(callback).toHaveBeenCalledWith('{"location":"Paris"}', expect.any(Object));
        expect(respond).toHaveBeenCalledTimes(2);
        if (elapsedMs < 100) {
          expect(result.error).toBeUndefined();
          expect(result.output).toContain('"call_id":"call_weather_next"');
          expect(result.output).toContain('"call_id":"call_temperature"');
        } else {
          expect(result.error).toContain('tool-calling loop timed out after 100ms');
          expect(result.output).toBeUndefined();
        }
      },
    );

    it('should warn once and omit unsupported per-request fields', async () => {
      respond.mockResolvedValue(message('Test response'));

      const provider = createProvider({
        frequency_penalty: 0.5,
        presence_penalty: 0.3,
        retryOptions: { maxRetries: 2, initialDelayMs: 10 },
        seed: 123,
        stop: ['END'],
        timeoutMs: 1000,
        tool_resources: {
          file_search: {
            vector_store_ids: ['vs_123'],
          },
        },
      });

      await provider.callApi('first prompt');
      await provider.callApi('second prompt');

      const unsupported = [
        'frequency_penalty',
        'presence_penalty',
        'seed',
        'stop',
        'tool_resources',
      ];
      const [body] = respond.mock.calls[0];
      expect(logger.warn).toHaveBeenCalledOnce();
      const [warning] = vi.mocked(logger.warn).mock.calls[0];
      for (const field of [...unsupported, 'retryOptions.initialDelayMs']) {
        expect(warning).toContain(field);
      }
      expect(warning).not.toContain('retryOptions.maxRetries');
      for (const field of [...unsupported, 'timeoutMs', 'retryOptions']) {
        expect(body).not.toHaveProperty(field);
      }
    });

    it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2'])(
      'rejects invalid SDK retry count %s',
      async (maxRetries) => {
        const provider = createProvider({ retryOptions: { maxRetries: maxRetries as number } });

        expect(await provider.callApi('prompt')).toEqual({
          error: 'Azure Foundry agent retryOptions.maxRetries must be a non-negative integer.',
        });
        expect(getToken).not.toHaveBeenCalled();
        expect(respond).not.toHaveBeenCalled();
      },
    );

    it.each([
      [1, 1],
      [2.9, 2],
      [undefined, 8],
      [0, 8],
      [65, 8],
      ['2', 8],
    ] as const)(
      'bounds repeated tool calls with maxToolIterations %s',
      async (configured, expected) => {
        vi.useFakeTimers();
        respond.mockImplementation(async () => {
          const index = respond.mock.calls.length;
          return {
            ...toolResponse,
            id: `resp_${index}`,
            output: [{ ...tool, id: `fc_${index}`, call_id: `call_${index}` }],
          };
        });
        const callback = vi.fn().mockResolvedValue('sunny');
        const provider = createProvider({
          maxToolIterations: configured as number,
          functionToolCallbacks: { get_weather: callback },
        });

        const result = await provider.callApi('prompt');

        expect(result.error).toContain(`reached maxToolIterations (${expected})`);
        expect(result.tokenUsage).toMatchObject({
          prompt: (expected + 1) * 20,
          completion: (expected + 1) * 10,
          total: (expected + 1) * 30,
          numRequests: expected + 1,
        });
        expect(callback).toHaveBeenCalledTimes(expected);
        expect(respond).toHaveBeenCalledTimes(expected + 1);
        await vi.advanceTimersByTimeAsync(0); // Complete the in-memory span exports.
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('rejects caller cancellation before any initialization or request', async () => {
      const controller = new AbortController();
      controller.abort(new Error('caller stopped'));
      const provider = createProvider();

      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(getToken).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
    });

    it.each(['request', 'callback', 'continuation'] as const)(
      'cancels a pending %s, removes listeners, and consumes a late rejection',
      async (stage) => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const { promise: pending, reject: rejectPending } = createDeferred<never>();
        const callback = vi.fn().mockReturnValue(stage === 'callback' ? pending : 'sunny');
        if (stage !== 'request') {
          respondWith(toolResponse);
        }
        respond.mockReturnValue(pending);
        const requests = stage === 'continuation' ? 2 : 1;
        const provider = createProvider({ functionToolCallbacks: { get_weather: callback } });

        const result = provider.callApi('prompt', undefined, { abortSignal: controller.signal });
        const rejection = expect(result).rejects.toMatchObject({ name: 'AbortError' });
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(0);
        expect(respond).toHaveBeenCalledTimes(requests);
        if (stage !== 'request') {
          expect(callback).toHaveBeenCalledWith(
            '{"location":"Paris"}',
            expect.objectContaining({ abortSignal: controller.signal }),
          );
        }
        controller.abort();
        await rejection;
        rejectPending(new Error('late non-cooperative failure'));
        await vi.advanceTimersByTimeAsync(0);

        expect(respond).toHaveBeenCalledTimes(requests);
        if (stage !== 'request') {
          expect(callback).toHaveBeenCalledOnce();
          expect(
            exporter.getFinishedSpans().find((span) => span.name === 'invoke_agent weather-agent'),
          ).toMatchObject({
            attributes: {
              'gen_ai.usage.input_tokens': 20,
              'gen_ai.usage.output_tokens': 10,
              'promptfoo.usage.total_tokens': 30,
              'error.type': 'AbortError',
            },
            status: { code: SpanStatusCode.ERROR },
          });
        }
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('cancels a pending cache read before loading an agent', async () => {
      const controller = new AbortController();
      const pending = createDeferred<undefined>();
      const read = vi.spyOn(getCache(), 'get').mockReturnValueOnce(pending.promise);
      const result = createProvider().callApi('prompt', undefined, {
        abortSignal: controller.signal,
      });
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      controller.abort();
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      pending.resolve(undefined);
      await vi.dynamicImportSettled();
      expect(lookup).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('cancels while the credential package loads', async () => {
      const controller = new AbortController();
      const pending = createDeferred<void>();
      const started = createDeferred<void>();
      vi.doMock('@azure/identity', async (original) => {
        started.resolve();
        await pending.promise;
        return original();
      });
      try {
        const result = createProvider().callApi('prompt', undefined, {
          abortSignal: controller.signal,
        });
        await started.promise;
        controller.abort();
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        pending.resolve();
        await vi.dynamicImportSettled();
        vi.doUnmock('@azure/identity');
      }
      expect(lookup).not.toHaveBeenCalled();
    });

    it('does not start a callback when cancellation races with its model response', async () => {
      const controller = new AbortController();
      respond.mockImplementation(async () => {
        controller.abort();
        return toolResponse;
      });
      const callback = vi.fn().mockResolvedValue('sunny');
      const provider = createProvider({ functionToolCallbacks: { get_weather: callback } });

      await expect(
        provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(callback).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledOnce();
    });

    it('isolates cache entries by project, agent and request without exposing raw prompts', async () => {
      const cache = getCache();
      const write = vi.spyOn(cache, 'set');
      const prompt = 'weather in Paris private-prompt';
      const otherProjectUrl = projectUrl + '-other';
      const provider = createProvider();
      respond.mockResolvedValue(message('done'));
      await provider.callApi(prompt);
      await createProvider({ projectUrl: otherProjectUrl }).callApi(prompt);
      await createProvider({}, 'other-agent').callApi(prompt);
      await provider.callApi(prompt + '?');
      await createProvider({ instructions: 'Reply in French' }).callApi(prompt);
      expect(respond).toHaveBeenCalledTimes(5);
      expect(write).toHaveBeenCalledTimes(5);
      for (const [key] of write.mock.calls) {
        expect(await cache.get(key)).toMatchObject({ output: 'done' });
        expect(key).toMatch(/:[a-f0-9]{64}:[a-f0-9]{64}$/);
        expect(key).not.toMatch(/weather in Paris|private-prompt|test-project/);
      }

      const replay = await provider.callApi(prompt);
      expect(replay.cached).toBe(true);
      const debugLogs = JSON.stringify(vi.mocked(logger.debug).mock.calls);
      expect(debugLogs).toContain('Cache hit');
      expect(debugLogs).not.toMatch(/weather in Paris|private-prompt/);
    });
  });
});
