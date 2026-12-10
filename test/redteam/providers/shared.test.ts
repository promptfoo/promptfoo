import { afterEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import {
  ATTACKER_MODEL,
  ATTACKER_MODEL_SMALL,
  TEMPERATURE,
} from '../../../src/redteam/providers/constants';
import {
  buildGraderResultAssertion,
  callTargetProvider,
  getGraderAssertionValue,
  getTargetResponse,
  type Message,
  messagesToRedteamHistory,
  redteamProviderManager,
  resetRedteamProviderLoader,
  setRedteamProviderLoader,
} from '../../../src/redteam/providers/shared';
import { isRateLimitWrapped, RateLimitRegistry } from '../../../src/scheduler';
import {
  type ProviderCallTracingContext,
  withProviderCallTracingContext,
} from '../../../src/scheduler/providerCallExecutionContext';
import { createMockProvider } from '../../factories/provider';

import type {
  AssertionSet,
  CallApiContextParams,
  ProviderResponse,
} from '../../../src/types/index';

const createLimitedMessageContext = () => ({
  prompt: { raw: '', label: '' },
  vars: {},
  test: {
    metadata: {
      pluginConfig: {
        maxCharsPerMessage: 5,
      },
    },
  },
});

describe('shared redteam provider utilities', () => {
  afterEach(() => {
    cliState.config = undefined;
    resetRedteamProviderLoader();
    redteamProviderManager.clearProvider();
    redteamProviderManager.setRateLimitRegistry(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('RedteamProviderManager', () => {
    const manager = redteamProviderManager;
    const defaultId = `openai:${ATTACKER_MODEL}`;
    const smallId = `openai:${ATTACKER_MODEL_SMALL}`;

    it('uses Chat for the default attacker on a custom OpenAI endpoint', async () => {
      const provider = await cliState.withEnv({ OPENAI_API_HOST: 'gateway.example.test' }, () =>
        manager.getDefaultProvider(),
      );
      expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
      expect(provider.id()).toBe(defaultId);
    });

    it('uses the built-in attacker by default and honors small-model and JSON requests', async () => {
      const { provider, source, persistableId } = await manager.getProviderSelection();
      expect(source).toBe('default');
      expect(persistableId).toBeUndefined();
      expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
      expect(provider.id()).toBe(defaultId);
      expect(provider.config.temperature).toBe(TEMPERATURE);
      expect(provider.config.response_format).toBeUndefined();

      const small = await manager.getProvider({ preferSmallModel: true });
      expect(small).toBeInstanceOf(OpenAiResponsesProvider);
      expect(small.id()).toBe(smallId);
      expect(small.config.response_format).toBeUndefined();
      const json = await manager.getProvider({ jsonOnly: true });
      expect(json).toBeInstanceOf(OpenAiResponsesProvider);
      expect(json.id()).toBe(defaultId);
      expect(json.config.response_format).toEqual({ type: 'json_object' });
    });

    it('loads options locally without persisting a credential-bearing spec', async () => {
      const spec = { id: 'openai:custom', config: { apiKey: 'fixture-key' } };
      const selection = await manager.getProviderSelection({ provider: spec });
      expect(selection.provider.id()).toBe('openai:custom');
      expect(selection.provider.config.apiKey).toBe('fixture-key');
      expect(selection.localProviderSpec).toEqual(spec);
      expect(selection.persistableId).toBeUndefined();
    });

    it('restores nested provider loaders in order and supports resetting to the built-in loader', async () => {
      const first = createMockProvider({ id: 'first' });
      const second = createMockProvider({ id: 'second' });
      const load = () => manager.getProvider({ provider: 'echo' });
      const restoreFirst = setRedteamProviderLoader(async () => [first]);
      const secondLoader = vi.fn().mockResolvedValue([second]);
      const restoreSecond = setRedteamProviderLoader(secondLoader);
      expect(await load()).toBe(second);
      expect(secondLoader).toHaveBeenCalledWith(['echo']);
      restoreSecond();
      expect(await load()).toBe(first);
      restoreFirst();
      expect((await load()).id()).toBe('echo');
      setRedteamProviderLoader(secondLoader);
      resetRedteamProviderLoader();
      expect((await load()).id()).toBe('echo');
    });

    it('prefers the explicit runtime provider to a cached attacker for JSON generation', async () => {
      await manager.setProvider('echo');
      const provider = createMockProvider();
      expect(await manager.getProvider({ provider, jsonOnly: true })).toBe(provider);
    });

    it('reuses the cached selection before a request fallback, including in previews', async () => {
      cliState.config = { redteam: { provider: 'openai:stale' } };
      await manager.setProvider('echo');
      const selection = await manager.getProviderSelection({ ignoreCliState: true });
      expect(selection.source).toBe('cache');
      expect(selection.persistableId).toBe('echo');
      expect(selection.provider.id()).toBe('echo');
      expect(await manager.getProvider({ fallbackProvider: 'openai:fallback' })).toBe(
        selection.provider,
      );
    });

    it('keeps cached runtime instances out of both local and persisted specs', async () => {
      const provider = createMockProvider();
      cliState.config = { redteam: { provider: 'openai:stale' } };
      await manager.setProvider('echo');
      await manager.setProvider(provider);
      const selection = await manager.getProviderSelection();
      expect(selection.provider).toBe(provider);
      expect(selection.source).toBe('cache');
      expect(selection.localProviderSpec).toBeUndefined();
      expect(selection.persistableId).toBeUndefined();
    });

    it('selects a request-scoped fallback before CLI config', async () => {
      cliState.config = { redteam: { provider: 'openai:stale' } };
      const fallback = { fallbackProvider: 'echo' };
      const selection = await manager.getProviderSelection(fallback);
      expect(selection.source).toBe('fallback');
      expect(selection.persistableId).toBe('echo');
      expect(selection.provider.id()).toBe('echo');
      expect((await manager.getProvider(fallback)).id()).toBe('echo');
    });

    it('keeps the cache and stale CLI config out of the built-in preview provider', async () => {
      cliState.config = {
        redteam: { provider: 'openai:stale' },
        defaultTest: { provider: 'openai:stale-judge' },
      };
      const preview = await manager.getProviderSelection({ ignoreCliState: true });
      expect(preview.source).toBe('default');
      expect(preview.persistableId).toBeUndefined();
      expect(preview.provider.id()).toBe(defaultId);

      await manager.setProvider('echo');
      const provider = await manager.getDefaultProvider({ jsonOnly: true, preferSmallModel: true });
      expect(provider.id()).toBe(smallId);
      expect(provider.config.response_format).toEqual({ type: 'json_object' });
    });

    it('returns the right cached attacker variant even when CLI config changes', async () => {
      await manager.setProvider(undefined);
      cliState.config = { redteam: { provider: 'echo' } };
      const text = await manager.getProvider({});
      const json = await manager.getProvider({ jsonOnly: true });
      expect(text.id()).toBe(defaultId);
      expect(text.config.response_format).toBeUndefined();
      expect(json.config.response_format).toEqual({ type: 'json_object' });
    });

    it('keeps both working variants and the spec if a replacement fails to preload', async () => {
      await manager.setProvider('echo');
      const text = await manager.getProvider({});
      const json = await manager.getProvider({ jsonOnly: true });
      setRedteamProviderLoader(
        vi
          .fn()
          .mockResolvedValueOnce([createMockProvider()])
          .mockRejectedValueOnce(new Error('preload failed')),
      );
      await expect(manager.setProvider('new')).rejects.toThrow('preload failed');
      const selection = await manager.getProviderSelection();
      expect(selection.provider).toBe(text);
      expect(selection.source).toBe('cache');
      expect(selection.persistableId).toBe('echo');
      expect(await manager.getProvider({ jsonOnly: true })).toBe(json);
    });

    it('prefers the configured attacker for generation and the default test judge for grading', async () => {
      const attacker = createMockProvider();
      cliState.config = {
        redteam: { provider: attacker },
        defaultTest: { options: { provider: 'echo' } },
      };
      expect(await manager.getProvider({})).toBe(attacker);
      expect((await manager.getGradingProvider()).id()).toBe('echo');
      cliState.config.defaultTest = undefined;
      expect(await manager.getGradingProvider()).toBe(attacker);
    });

    it.each([
      { provider: 'echo', options: { provider: 'openai:lower-priority' } },
      { options: { provider: 'echo' } },
      { options: { provider: { text: 'echo', embedding: 'openai:embedding' } } },
    ])('uses the default test text provider for both roles from %j', async (defaultTest) => {
      cliState.config = { defaultTest };
      const selection = await manager.getProviderSelection();
      expect(selection.source).toBe('explicit');
      expect(selection.persistableId).toBe('echo');
      expect(selection.provider.id()).toBe('echo');
      expect((await manager.getGradingProvider()).id()).toBe('echo');
    });

    it('rate-limits the default test fallback even after clearing providers', async () => {
      manager.setRateLimitRegistry(new RateLimitRegistry({ maxConcurrency: 1 }));
      await manager.setProvider('openai:cached');
      manager.clearProvider();
      cliState.config = { defaultTest: { options: { provider: 'echo' } } };
      const provider = await manager.getProvider({});
      expect(isRateLimitWrapped(provider)).toBe(true);
      expect(provider.id()).toBe('echo');
    });

    it('prefers explicit and cached judges before defaultTest and clears both cached variants', async () => {
      cliState.config = { defaultTest: { provider: 'echo' } };
      await manager.setGradingProvider(undefined);
      expect((await manager.getGradingProvider({ provider: 'openai:explicit' })).id()).toBe(
        'openai:explicit',
      );
      const cached = await manager.getGradingProvider();
      expect(cached.id()).toBe(defaultId);
      expect(cached.config.response_format).toBeUndefined();
      const json = await manager.getGradingProvider({ jsonOnly: true });
      expect(json.config.response_format).toEqual({ type: 'json_object' });

      const judge = createMockProvider();
      await manager.setGradingProvider(judge);
      expect(await manager.getGradingProvider()).toBe(judge);
      manager.clearProvider();
      expect((await manager.getGradingProvider({ jsonOnly: true })).id()).toBe('echo');
      cliState.config = {};
      const fallback = await manager.getGradingProvider({ jsonOnly: true });
      expect(fallback.id()).toBe(defaultId);
      expect(fallback.config.response_format).toEqual({ type: 'json_object' });
    });

    it('uses a JSON default or a configured multilingual provider until cleared', async () => {
      await manager.setMultilingualProvider(undefined);
      const multilingual = await manager.getMultilingualProvider();
      expect(multilingual?.config).toMatchObject({
        temperature: TEMPERATURE,
        response_format: { type: 'json_object' },
      });
      await manager.setMultilingualProvider('echo');
      expect((await manager.getMultilingualProvider())?.id()).toBe('echo');
      manager.clearProvider();
      expect(await manager.getMultilingualProvider()).toBeUndefined();
    });
  });

  describe('direct target limits', () => {
    it('keeps the global message limit when plugin metadata would allow a longer message', async () => {
      cliState.config = { redteam: { maxCharsPerMessage: 3 } };
      const target = createMockProvider({ response: { output: 'ok' } });
      const context = createLimitedMessageContext() as CallApiContextParams;
      const result = await getTargetResponse(target, 'four', context);
      expect(result.error).toContain('maxCharsPerMessage=3');
      expect(result.tokenUsage?.numRequests).toBe(0);
      expect(target.callApi).not.toHaveBeenCalled();
    });

    it('prefers the strategy-scoped maxCharsPerMessage over the plugin-scoped cap on direct target calls', async () => {
      const mockProvider = createMockProvider({
        response: {
          output: 'ok',
          tokenUsage: { numRequests: 1 },
        },
      });
      const context = {
        prompt: { raw: '', label: '' },
        vars: {},
        test: {
          metadata: {
            strategyConfig: { maxCharsPerMessage: 5 },
            pluginConfig: { maxCharsPerMessage: 100 },
          },
        },
      } as CallApiContextParams;

      expect(() => callTargetProvider(mockProvider, 'too long', context)).toThrow(
        'Target prompt message at prompt exceeds maxCharsPerMessage=5: 8 characters.',
      );
      expect(mockProvider.callApi).not.toHaveBeenCalled();
    });

    it.each([
      { providerCap: 0, strategyCap: 3 },
      { providerCap: 'invalid', strategyCap: 3 },
      { providerCap: Number.POSITIVE_INFINITY, strategyCap: 3 },
      { providerCap: undefined, strategyCap: -1 },
    ])(
      'keeps a lower valid limit when a scoped limit is invalid ($providerCap, $strategyCap)',
      ({ providerCap, strategyCap }) => {
        cliState.config = undefined;
        const target = createMockProvider({ response: { output: 'ok' } });
        const context = {
          ...createLimitedMessageContext(),
          test: {
            provider: { config: { maxCharsPerMessage: providerCap } },
            metadata: {
              strategyConfig: { maxCharsPerMessage: strategyCap },
              pluginConfig: { maxCharsPerMessage: 5 },
            },
          },
        };
        const limit = strategyCap > 0 ? strategyCap : 5;
        expect(() => callTargetProvider(target, 'too long', context)).toThrow(
          `maxCharsPerMessage=${limit}`,
        );
        expect(target.callApi).not.toHaveBeenCalled();
      },
    );

    it('prefers the layered attack provider config over the plugin-scoped cap on direct target calls', async () => {
      const previousConfig = cliState.config;
      // No global cap for this case, regardless of test order.
      cliState.config = undefined;
      try {
        const mockProvider = createMockProvider({
          response: {
            output: 'ok',
            tokenUsage: { numRequests: 1 },
          },
        });
        // A layer step configures GOAT with maxCharsPerMessage 100; addLayerTestCases
        // stores that step cap in test.provider.config, while metadata holds the
        // outer layer config (no cap) and the plugin cap of 5.
        const context = {
          prompt: { raw: '', label: '' },
          vars: {},
          test: {
            provider: {
              id: 'promptfoo:redteam:goat',
              config: { maxCharsPerMessage: 100, injectVar: 'goal' },
            },
            metadata: {
              strategyConfig: { steps: [{ id: 'goat', config: { maxCharsPerMessage: 100 } }] },
              pluginConfig: { maxCharsPerMessage: 5 },
            },
          },
        } as unknown as CallApiContextParams;

        const result = await callTargetProvider(mockProvider, 'too long', context);
        expect(mockProvider.callApi).toHaveBeenCalledWith('too long', context, undefined);
        expect(result.output).toBe('ok');

        // The provider cap is the effective limit, not a bypass: a prompt over
        // 100 characters is still rejected at the step cap.
        expect(() => callTargetProvider(mockProvider, 'x'.repeat(101), context)).toThrow(
          'Target prompt message at prompt exceeds maxCharsPerMessage=100: 101 characters.',
        );
      } finally {
        cliState.config = previousConfig;
      }
    });

    it('keeps the global message limit when the layered attack provider config would allow a longer message', async () => {
      const previousConfig = cliState.config;
      cliState.config = { redteam: { maxCharsPerMessage: 3 } };
      try {
        const target = createMockProvider({ response: { output: 'ok' } });
        const context = {
          prompt: { raw: '', label: '' },
          vars: {},
          test: {
            provider: {
              id: 'promptfoo:redteam:goat',
              config: { maxCharsPerMessage: 100, injectVar: 'goal' },
            },
            metadata: {
              strategyConfig: { steps: [{ id: 'goat', config: { maxCharsPerMessage: 100 } }] },
              pluginConfig: { maxCharsPerMessage: 5 },
            },
          },
        } as unknown as CallApiContextParams;
        const result = await getTargetResponse(target, 'four', context);
        expect(result.error).toContain('maxCharsPerMessage=3');
        expect(result.tokenUsage?.numRequests).toBe(0);
        expect(target.callApi).not.toHaveBeenCalled();
      } finally {
        cliState.config = previousConfig;
      }
    });

    it('passes direct target calls at exactly the plugin-scoped maxCharsPerMessage through unchanged', async () => {
      const mockProvider = createMockProvider({
        response: {
          output: 'ok',
          tokenUsage: { numRequests: 1 },
        },
      });
      const context = createLimitedMessageContext() as CallApiContextParams;

      const result = await callTargetProvider(mockProvider, 'short', context);

      expect(mockProvider.callApi).toHaveBeenCalledWith('short', context, undefined);
      expect(result.output).toBe('ok');
    });

    it('rejects over-cap direct target calls before opening a tracing span', async () => {
      const mockProvider = createMockProvider({ response: { output: 'ok' } });
      const context = createLimitedMessageContext() as CallApiContextParams;
      const providerSpan = vi.fn(
        async (
          _options: Parameters<ProviderCallTracingContext['withProviderSpan']>[0],
          invoke: Parameters<ProviderCallTracingContext['withProviderSpan']>[1],
        ) => invoke(context),
      );

      await withProviderCallTracingContext(
        {
          getActiveTraceparent: () => undefined,
          withGraderSpan: async (_options, invoke) => invoke(),
          withProviderSpan: providerSpan,
        },
        async () => {
          expect(() => callTargetProvider(mockProvider, 'too long', context)).toThrow(
            'Target prompt message at prompt exceeds maxCharsPerMessage=5: 8 characters.',
          );
        },
      );

      expect(providerSpan).not.toHaveBeenCalled();
      expect(mockProvider.callApi).not.toHaveBeenCalled();
    });
  });

  describe('getTargetResponse', () => {
    it('counts ordinary target errors as requests and propagates cancellation', async () => {
      const provider = createMockProvider();
      provider.callApi.mockRejectedValueOnce(new Error('Network error'));
      expect(await getTargetResponse(provider, 'attack')).toEqual({
        output: '',
        error: 'Network error',
        tokenUsage: { numRequests: 1 },
      });

      const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' });
      provider.callApi.mockRejectedValueOnce(aborted);
      await expect(getTargetResponse(provider, 'attack')).rejects.toBe(aborted);
    });

    it('rejects prompts over the configured limit before sending or counting a request', async () => {
      cliState.config = { redteam: { maxCharsPerMessage: 5 } };
      const provider = createMockProvider();
      expect(await getTargetResponse(provider, 'too long')).toEqual({
        output: '',
        error: 'Target prompt message at prompt exceeds maxCharsPerMessage=5: 8 characters.',
        tokenUsage: { numRequests: 0 },
      });
      expect(provider.callApi).not.toHaveBeenCalled();
    });

    it('limits user messages in chat arrays and leaves system messages intact', async () => {
      cliState.config = { redteam: { maxCharsPerMessage: 5 } };
      const provider = createMockProvider({ response: { output: 'ok' } });
      const chat = (content: string) =>
        JSON.stringify([
          { role: 'system', content: 'long system message' },
          { role: 'user', content },
        ]);
      const result = await getTargetResponse(provider, chat('short'));
      expect(result.output).toBe('ok');
      expect(provider.callApi.mock.calls[0][0]).toBe(chat('short'));
      const rejected = await getTargetResponse(provider, chat('longer'));
      expect(rejected.error).toContain('maxCharsPerMessage=5');
      expect(provider.callApi).toHaveBeenCalledTimes(1);
    });

    it('uses the plugin limit for GOAT transcripts, excluding media and assistant turns', async () => {
      const context = createLimitedMessageContext();
      const provider = createMockProvider({ response: { output: 'ok' } });
      const history = [
        { role: 'user', content: 'tiny' },
        { role: 'assistant', content: 'long assistant response' },
      ];
      const data = 'a'.repeat(500);
      const accepted = JSON.stringify({
        _promptfoo_audio_hybrid: true,
        history,
        currentTurn: { role: 'user', transcript: 'short', image: { data, format: 'png' } },
      });
      expect((await getTargetResponse(provider, accepted, context)).output).toBe('ok');
      expect(provider.callApi.mock.calls[0][0]).toBe(accepted);
      const rejected = JSON.stringify({
        _promptfoo_audio_hybrid: true,
        history: [],
        currentTurn: { role: 'user', transcript: 'too long', audio: { data, format: 'mp3' } },
      });
      expect((await getTargetResponse(provider, rejected, context)).error).toBe(
        'Target prompt message at currentTurn.transcript exceeds maxCharsPerMessage=5: 8 characters.',
      );
      expect(provider.callApi).toHaveBeenCalledTimes(1);
    });

    it('rejects the plain prompt at the strategy limit even when the plugin and CLI would allow it', async () => {
      cliState.config = { redteam: { maxCharsPerMessage: 10 } };
      const context = {
        prompt: { raw: '', label: '' },
        vars: {},
        test: {
          metadata: {
            strategyConfig: { maxCharsPerMessage: 4 },
            pluginConfig: { maxCharsPerMessage: 5 },
          },
        },
      };
      const provider = createMockProvider();
      const result = await getTargetResponse(provider, 'hello', context);
      expect(result.error).toContain('maxCharsPerMessage=4');
      expect(result.tokenUsage?.numRequests).toBe(0);
      expect(provider.callApi).not.toHaveBeenCalled();
    });

    it.each(['success', 'completed error'] as const)(
      'retains a completed %s when cancellation interrupts target delay',
      async (outcome) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const caller = new AbortController();
        const reason = new Error('caller stopped target delay');
        const response = {
          output: 'Completed local response',
          cost: 0.25,
          sessionId: 'test-session',
          tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 2 },
          ...(outcome === 'completed error' && {
            error: 'Completed tool failure',
            metadata: { errorOrigin: 'tool' },
          }),
        };
        const provider = createMockProvider({ delay: 1000, response: structuredClone(response) });
        const context = { prompt: { raw: '{{goal}}', label: 'test' }, vars: { goal: 'attack' } };
        const options = { abortSignal: caller.signal };
        const pending = getTargetResponse(provider, 'attack', context, options);
        const settled = vi.fn();
        pending.then(settled, settled);
        try {
          await vi.advanceTimersByTimeAsync(999);
          expect(provider.callApi).toHaveBeenCalledWith('attack', context, options);
          expect(settled).not.toHaveBeenCalled();
          caller.abort(reason);
          await vi.advanceTimersByTimeAsync(0);
          expect(settled).toHaveBeenCalled();
          expect(await pending).toMatchObject(response);

          expect(provider.callApi).toHaveBeenCalledTimes(1);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          caller.abort(reason);
          await vi.runAllTimersAsync();
          await Promise.allSettled([pending]);

          vi.useRealTimers();
        }
      },
    );

    it.each([
      { cached: false, delay: 100 },
      { cached: true, delay: 0 },
    ])('paces a cached=$cached response by $delay ms', async ({ cached, delay }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const provider = createMockProvider({ delay: 100, response: { output: 'ok', cached } });
      const received = vi.fn();
      const pending = getTargetResponse(provider, 'attack').then(received);
      try {
        if (delay) {
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(received).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(delay ? 1 : 0);
        expect(received).toHaveBeenCalledWith(expect.objectContaining({ output: 'ok', cached }));
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        await vi.runAllTimersAsync();
        await pending;
        vi.useRealTimers();
      }
    });

    describe('response normalization', () => {
      const normalize = (response: ProviderResponse) =>
        getTargetResponse(createMockProvider({ response: structuredClone(response) }), 'attack');

      it.each([
        ['', ''],
        [0, '0'],
        [false, 'false'],
        [{ key: 'value' }, '{"key":"value"}'],
        ['null', 'null'],
        ['undefined', 'undefined'],
      ])('accepts output %j and counts one request by default', async (output, text) => {
        expect(await normalize({ output })).toEqual({
          output: text,
          tokenUsage: { numRequests: 1 },
        });
      });

      it.each([{}, { output: null, error: undefined }])(
        'reports missing output as malformed for %o',
        async (response) => {
          expect(await normalize(response)).toMatchObject({
            output: '',
            error: expect.stringContaining('Target returned malformed response'),
            tokenUsage: { numRequests: 1 },
          });
        },
      );

      it('keeps malformed-response diagnostics free of raw provider metadata', async () => {
        const mockProvider = createMockProvider({
          response: {
            output: undefined,
            cost: 0.1,
            cached: true,
            sessionId: 'retained-session',
            tokenUsage: { total: 17, numRequests: 2 },
            metadata: {
              http: {
                status: 200,
                statusText: 'OK',
                headers: {
                  authorization: 'Bearer FAKE_TOKEN_CANARY',
                  'set-cookie': 'session=FAKE_COOKIE_CANARY',
                },
              },
              opaque: 'FAKE_OPAQUE_CANARY',
            },
          },
        });

        const response = await getTargetResponse(mockProvider, 'test prompt');

        expect(response.error).toContain('Target returned malformed response');
        expect(response.error).toContain('expected either `output` or `error` property to be set');
        expect(response.error).toContain('null and undefined are not');
        expect(response.error).not.toContain('CANARY');
        expect(response.error).not.toContain('metadata');
        expect(response).toMatchObject({
          output: '',
          cost: 0.1,
          cached: true,
          sessionId: 'retained-session',
          tokenUsage: { total: 17, numRequests: 2 },
          metadata: { http: { status: 200 } },
        });
      });

      it.each([
        [{}, ''],
        [{ output: null }, ''],
        [{ output: false }, 'false'],
      ])('preserves an error and its diagnostic output for %o', async (value, text) => {
        const response = {
          ...value,
          error: 'Target request failed',
          sessionId: 'failed',
          tokenUsage: { total: 12 },
        };
        expect(await normalize(response)).toEqual({
          ...response,
          output: text,
          tokenUsage: { numRequests: 1, total: 12 },
        });
      });

      it.each([
        [{}, ''],
        [{ output: null }, ''],
        [{ output: 'Goodbye' }, 'Goodbye'],
      ])('preserves conversation termination with %o', async (value, text) => {
        const response = {
          ...value,
          conversationEnded: true,
          conversationEndReason: 'thread_closed',
          tokenUsage: { total: 12 },
        };
        expect(await normalize(response)).toEqual({
          ...response,
          output: text,
          tokenUsage: { numRequests: 1, total: 12 },
        });
      });
    });
  });

  it('omits unpaired questions and records an absent answer as empty text', () => {
    const messages = [
      { role: 'user', content: 'unpaired' },
      { role: 'user', content: 'paired' },
      { role: 'assistant', content: undefined },
    ] as Message[];
    expect(messagesToRedteamHistory(messages)).toEqual([{ prompt: 'paired', output: '' }]);
  });

  it('extracts no single rubric from an assertion set', () => {
    const set: AssertionSet = {
      type: 'assert-set',
      assert: [{ type: 'llm-rubric', value: 'Be relevant' }],
    };
    expect(buildGraderResultAssertion(undefined, set, 'Rendered')).toBeUndefined();
    expect(getGraderAssertionValue(set)).toBeUndefined();
    expect(getGraderAssertionValue(undefined)).toBeUndefined();
  });
});
