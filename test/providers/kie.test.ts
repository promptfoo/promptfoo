import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, disableCache, getCache, withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import {
  createKieProvider,
  KieChatProvider,
  KieMessagesProvider,
  KieResponsesProvider,
  normalizeKieAnthropicBaseUrl,
} from '../../src/providers/kie';
import { createChatCompletion, createResponseMessage } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

const http = mockHttp('KIE_');

describe('Kie AI provider', () => {
  beforeEach(async () => {
    disableCache();
    await clearCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('routing and configuration', () => {
    it.each([
      [
        'kie:gpt-5.4',
        KieResponsesProvider,
        'kie:responses:gpt-5.4',
        'https://api.kie.ai/openai/v1',
      ],
      [
        'kie:responses:gpt-5.4',
        KieResponsesProvider,
        'kie:responses:gpt-5.4',
        'https://api.kie.ai/openai/v1',
      ],
      ['kie:grok-4-3', KieResponsesProvider, 'kie:xai:grok-4-3', 'https://api.kie.ai/xai/v1'],
      ['kie:xai:grok-4-3', KieResponsesProvider, 'kie:xai:grok-4-3', 'https://api.kie.ai/xai/v1'],
      [
        'kie:claude-sonnet-4-6',
        KieMessagesProvider,
        'kie:messages:claude-sonnet-4-6',
        'https://api.kie.ai/anthropic',
      ],
      [
        'kie:messages:claude-sonnet-4-6',
        KieMessagesProvider,
        'kie:messages:claude-sonnet-4-6',
        'https://api.kie.ai/anthropic',
      ],
      [
        'kie:chat:custom-chat-model',
        KieChatProvider,
        'kie:chat:custom-chat-model',
        'https://api.kie.ai/v1',
      ],
      ['kie:gemini-2.5-pro', KieChatProvider, 'kie:chat:gemini-2.5-pro', 'https://api.kie.ai/v1'],
    ])(
      'routes %s to the expected transport and default base URL',
      async (route, ExpectedClass, expectedId, expectedBaseUrl) => {
        const provider = await loadApiProvider(route);
        expect(provider).toBeInstanceOf(ExpectedClass);
        expect(provider.id()).toBe(expectedId);
        expect(provider.config).toMatchObject({
          apiBaseUrl: expectedBaseUrl,
          apiKeyEnvar: 'KIE_API_KEY',
        });
      },
    );

    it.each(['kie:chat:model', 'kie:gpt-5.4', 'kie:grok-4-3'])(
      'honors an explicit apiHost on %s',
      (route) => {
        const provider = createKieProvider(route, { config: { apiHost: 'proxy.example' } });
        expect('getApiUrl' in provider && provider.getApiUrl()).toBe('https://proxy.example/v1');
      },
    );

    it('strips only the SDK suffix from a versioned Messages proxy', () => {
      const provider = new KieMessagesProvider('claude-sonnet-4-6', {
        config: { apiBaseUrl: 'https://proxy.example/v1/v1' },
      });
      expect(provider.getApiBaseUrl()).toBe('https://proxy.example/v1');
    });

    it('normalizes trailing /v1 on Anthropic Messages base URLs so /v1/messages is not doubled', () => {
      expect(normalizeKieAnthropicBaseUrl()).toBe('https://api.kie.ai/anthropic');
      expect(normalizeKieAnthropicBaseUrl('https://api.kie.ai/anthropic/v1')).toBe(
        'https://api.kie.ai/anthropic',
      );
      expect(normalizeKieAnthropicBaseUrl('https://api.kie.ai/anthropic/v1/')).toBe(
        'https://api.kie.ai/anthropic',
      );
    });

    it.each(['kie:gpt-5.4', 'kie:claude-sonnet-4-6', 'kie:grok-4-3', 'kie:chat:custom-model'])(
      'redacts apiKey when serializing %s',
      async (route) => {
        const provider = await loadApiProvider(route, {
          options: { config: { apiKey: 'kie-super-secret', temperature: 0.3 } },
        });
        const serialized = JSON.stringify(provider);
        expect(serialized).not.toContain('kie-super-secret');
        expect(String(provider)).not.toContain('kie-super-secret');
        expect(String(provider)).toContain(route.split(':').at(-1));
      },
    );

    it.each([
      ['kie:', 'Kie AI model name is required'],
      ['kie:   ', 'Kie AI model name is required'],
      ['kie:responses:', 'Kie AI model name is required'],
      ['kie:messages:', 'Kie AI model name is required'],
      ['kie:xai:', 'Kie AI model name is required'],
      ['kie:chat:', 'Kie AI model name is required'],
      ['kie:embedding:text-embedding-3-small', 'does not support the "embedding" sub-type'],
      ['kie:image:flux', 'does not support the "image" sub-type'],
      ['kie:moderation:omni', 'does not support the "moderation" sub-type'],
      ['kie:unknown:model', 'Unknown Kie AI provider sub-type "unknown"'],
    ])('fails fast on invalid route %s', (route, expectedMessage) => {
      expect(() => createKieProvider(route)).toThrow(expectedMessage);
    });
  });

  it.each(['kie:gpt-5.4', 'kie:grok-4-3', 'kie:chat:gemini-2.5-pro'])(
    'keeps authenticated %s requests out of the shared fetch cache',
    async (route) => {
      const provider = await loadApiProvider(route, { env: { KIE_API_KEY: 'kie-test' } });
      const chat = route.startsWith('kie:chat:');
      http.mockImplementation(async () =>
        Response.json(
          chat
            ? createChatCompletion('Reply', 20, 12, 8)
            : {
                id: 'resp_kie',
                status: 'completed',
                output: [createResponseMessage('Reply')],
              },
        ),
      );
      await withCacheEnabled(true, async () => {
        const cache = getCache();
        const read = vi.spyOn(cache, 'get');
        const write = vi.spyOn(cache, 'set');
        for (const _ of [1, 2]) {
          const result = await provider.callApi('Hello');
          expect(result.output).toBe('Reply');
          expect(result.cached).not.toBe(true);
        }
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      });
      expect(http).toHaveBeenCalledTimes(2);
      if (!chat) {
        expect(await http.mock.lastCall![0].json()).toMatchObject({ stream: false });
      }
    },
  );

  describe('OpenAI & xAI Responses transport', () => {
    it('supports explicit SSE streaming and isolates OPENAI_* env vars', async () => {
      const restoreEnv = mockProcessEnv({
        KIE_API_KEY: 'kie-live-key',
        OPENAI_API_KEY: 'ambient-openai-key',
        OPENAI_API_BASE_URL: 'https://ambient.openai.invalid/v1',
      });
      try {
        const ssePayload = [
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_kie_1', status: 'in_progress', output: [] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_kie_1',
              status: 'completed',
              output: [createResponseMessage('Paris')],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
            },
          })}\n\n`,
        ].join('');
        http.mockResolvedValueOnce(
          new Response(ssePayload, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );

        const provider = await loadApiProvider('kie:gpt-5.4', {
          options: { config: { stream: true } },
        });
        const result = await provider.callApi('Capital of France?');

        expect(result.output).toBe('Paris');
        expect(result.tokenUsage).toMatchObject({ prompt: 12, completion: 4, total: 16 });

        const req = http.mock.lastCall![0];
        expect(req.url).toBe('https://api.kie.ai/openai/v1/responses');
        expect(req.headers.get('authorization')).toBe('Bearer kie-live-key');
        expect(await req.json()).toMatchObject({ stream: true, model: 'gpt-5.4' });
      } finally {
        restoreEnv();
      }
    });

    it('dispatches xAI Grok requests to /xai/v1/responses with explicit stream: false and custom apiKeyEnvar', async () => {
      http.mockResolvedValueOnce(
        Response.json({
          id: 'resp_kie_xai_1',
          status: 'completed',
          output: [createResponseMessage('Grok reply')],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
      );

      const provider = await loadApiProvider('kie:grok-4-3', {
        options: {
          config: { apiKeyEnvar: 'CUSTOM_KIE_TOKEN', stream: false },
          env: { CUSTOM_KIE_TOKEN: 'scoped-kie-token' } as any,
        },
      });
      const result = await provider.callApi('Hello Grok');

      expect(result.output).toBe('Grok reply');
      const req = http.mock.lastCall![0];
      expect(req.url).toBe('https://api.kie.ai/xai/v1/responses');
      expect(req.headers.get('authorization')).toBe('Bearer scoped-kie-token');
      expect(await req.json()).toMatchObject({ stream: false, model: 'grok-4-3' });
    });

    it.each(['kie:grok-4-3', 'kie:xai:grok-4.3'])(
      'sends each rendered reasoning effort for %s',
      async (route) => {
        const provider = await loadApiProvider(route, {
          options: { config: { apiKey: 'kie-test', reasoning: { effort: '{{effort}}' } } },
        });
        http.mockImplementation(async (request) => {
          const body = await request.clone().json();
          return Response.json({
            id: 'resp_grok',
            status: 'completed',
            output: [createResponseMessage(body.reasoning?.effort ?? 'missing')],
          });
        });

        const ask = (effort: string) =>
          provider.callApi('Hello', {
            prompt: { raw: 'Hello', label: 'Hello' },
            vars: { effort },
          });
        await withCacheEnabled(true, async () => {
          expect(await ask('low')).toMatchObject({ output: 'low' });
          expect(await ask('high')).toMatchObject({ output: 'high' });
        });
        expect(http).toHaveBeenCalledTimes(2);
      },
    );

    it('returns an error when KIE_API_KEY is missing on Responses transport', async () => {
      const provider = await loadApiProvider('kie:gpt-5.4');
      await expect(provider.callApi('Hello')).rejects.toThrow('Kie AI API key is not set');
    });

    it('preserves explicit empty-string credential masking instead of falling back to ambient process env', async () => {
      const restoreEnv = mockProcessEnv({
        KIE_API_KEY: 'ambient-kie-key',
        CUSTOM_KIE_TOKEN: 'ambient-custom-kie-key',
      });
      try {
        const maskedDefault = await loadApiProvider('kie:gpt-5.4', {
          env: { KIE_API_KEY: '' },
        });
        expect((maskedDefault as KieResponsesProvider).getApiKey()).toBeUndefined();
        await expect(maskedDefault.callApi('Hello')).rejects.toThrow('Kie AI API key is not set');

        const maskedCustom = await loadApiProvider('kie:grok-4-3', {
          options: {
            config: { apiKeyEnvar: 'CUSTOM_KIE_TOKEN' },
            env: { CUSTOM_KIE_TOKEN: '' } as any,
          },
        });
        expect((maskedCustom as KieResponsesProvider).getApiKey()).toBeUndefined();
        await expect(maskedCustom.callApi('Hello')).rejects.toThrow('CUSTOM_KIE_TOKEN');

        const maskedConfigKey = await loadApiProvider('kie:claude-sonnet-4-6', {
          options: {
            config: { apiKey: '' },
          },
        });
        expect((maskedConfigKey as KieMessagesProvider).getApiKey()).toBeUndefined();
        await expect(maskedConfigKey.callApi('Hello')).rejects.toThrow('Kie AI API key is not set');
        expect(http).not.toHaveBeenCalled();
      } finally {
        restoreEnv();
      }
    });

    it('normalizes HTTP 429 rate-limit, 5xx server, and transport timeout failures on Responses transport', async () => {
      vi.useFakeTimers();
      const restoreEnv = mockProcessEnv({
        KIE_API_KEY: 'kie-live-key',
        PROMPTFOO_RETRY_5XX: 'false',
      });
      try {
        const provider = await loadApiProvider('kie:gpt-5.4', {
          options: { config: { stream: false } },
        });

        http.mockImplementation(async () =>
          Response.json(
            { error: { message: 'Rate limit exceeded for model', type: 'rate_limit_error' } },
            {
              status: 429,
              statusText: 'Too Many Requests',
              headers: { 'retry-after': '0' },
            },
          ),
        );
        const rateLimitedRequest = provider.callApi('Hello');
        await vi.runAllTimersAsync();
        const rateLimited = await rateLimitedRequest;
        expect(rateLimited.error).toContain('429');
        expect(rateLimited.error).toContain('rate_limit_error');
        http.mockImplementation(async () =>
          Response.json({ error: 'Unexpected request' }, { status: 400 }),
        );

        http.mockResolvedValueOnce(
          Response.json(
            { error: { message: 'Upstream gateway unavailable' } },
            { status: 503, statusText: 'Service Unavailable' },
          ),
        );
        const serverErrRequest = provider.callApi('Hello');
        await vi.runAllTimersAsync();
        const serverErr = await serverErrRequest;
        expect(serverErr.error).toContain('503');
        expect(serverErr.error).toContain('Upstream gateway unavailable');

        http.mockImplementation(async () => {
          throw new Error('Request timed out (ETIMEDOUT)');
        });
        const timedOutRequest = provider.callApi('Hello');
        await vi.runAllTimersAsync();
        const timedOut = await timedOutRequest;
        expect(timedOut.error).toMatch(/timed out|ETIMEDOUT/i);
      } finally {
        restoreEnv();
      }
    });
  });

  describe('Anthropic Messages transport', () => {
    it('authenticates with Authorization: Bearer, omits x-api-key, and isolates ANTHROPIC_* env vars', async () => {
      const restoreEnv = mockProcessEnv({
        KIE_API_KEY: 'kie-anthropic-token',
        ANTHROPIC_API_KEY: 'ambient-anthropic-key',
        ANTHROPIC_BASE_URL: 'https://ambient.anthropic.invalid',
        ANTHROPIC_CUSTOM_HEADERS:
          'x-proxy-secret: leaked-secret\nx-api-key: leaked-key\nanthropic-version: unwanted',
      });
      try {
        // Simulate Kie AI's headerless 200 body (`content-type: null` on Uint8Array body)
        http.mockResolvedValueOnce(
          new Response(
            new TextEncoder().encode(
              JSON.stringify({
                id: 'msg_kie_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                content: [{ type: 'text', text: 'Claude via Kie' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 14, output_tokens: 6 },
              }),
            ),
            { status: 200 },
          ),
        );

        const provider = await loadApiProvider('kie:claude-sonnet-4-6', {
          options: {
            config: {
              apiBaseUrl: 'https://api.kie.ai/anthropic/v1',
              max_tokens: 128,
              stream: false,
            },
          },
        });
        expect(KieMessagesProvider.SUPPORTS_CLAUDE_CODE_OAUTH).toBe(false);

        const result = await provider.callApi('Say hello');
        expect(result.output).toBe('Claude via Kie');

        const req = http.mock.lastCall![0];
        expect(req.url).toBe('https://api.kie.ai/anthropic/v1/messages');
        expect(req.headers.get('authorization')).toBe('Bearer kie-anthropic-token');
        expect(req.headers.get('x-api-key')).toBeNull();
        expect(req.headers.get('x-proxy-secret')).toBeNull();
        expect(req.headers.get('anthropic-version')).toBe('2023-06-01');
      } finally {
        restoreEnv();
      }
    });

    it.each([undefined, 'shared-label'])(
      'isolates Messages replies across credentials with label %s',
      async (label) => {
        const makeProvider = (apiKey: string) =>
          new KieMessagesProvider('claude-sonnet-4-6', {
            label,
            config: { apiKey, stream: false },
          });
        const first = makeProvider('account-a');
        const second = makeProvider('account-b');
        for (const text of ['First', 'Second']) {
          http.mockResolvedValueOnce(
            Response.json({
              id: 'msg_cache',
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 3, output_tokens: 1 },
            }),
          );
        }
        await withCacheEnabled(true, async () => {
          const cache = getCache();
          const write = vi.spyOn(cache, 'set');
          expect(await first.callApi('Hello')).toMatchObject({ output: 'First' });
          expect(await first.callApi('Hello')).toMatchObject({ output: 'First', cached: true });
          expect(await second.callApi('Hello')).toMatchObject({ output: 'Second' });
          expect(await second.callApi('Hello')).toMatchObject({ output: 'Second', cached: true });
          expect(write).not.toHaveBeenCalled();
        });
        expect(http.mock.calls.map(([req]) => req.headers.get('authorization'))).toEqual([
          'Bearer account-a',
          'Bearer account-b',
        ]);
      },
    );

    it('parses headerless Messages JSON when a tool input contains stream: true', async () => {
      const provider = await loadApiProvider('kie:messages:claude-sonnet-4-6', {
        options: { config: { apiKey: 'kie-test', stream: false } },
      });
      const tool = { type: 'tool_use', id: 'tool_1', name: 'read', input: { stream: true } };
      const prompt = JSON.stringify([
        { role: 'user', content: 'Read' },
        { role: 'assistant', content: [tool] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'OK' }] },
      ]);
      const message = {
        id: 'msg_tool',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Read complete' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 2 },
      };
      http.mockResolvedValueOnce(new Response(new TextEncoder().encode(JSON.stringify(message))));
      const result = await provider.callApi(prompt);
      const body = await http.mock.lastCall![0].json();
      expect(body.stream).not.toBe(true);
      expect(body.messages[1].content).toContainEqual(tool);
      expect(result.output).toBe('Read complete');
    });

    it('throws a clear error when KIE_API_KEY is missing on Messages transport', async () => {
      const provider = await loadApiProvider('kie:claude-sonnet-4-6');
      await expect(provider.callApi('Hello')).rejects.toThrow('Kie AI API key is not set');
    });

    it('normalizes HTTP 429, headerless 5xx, and transport timeout failures on Messages transport', async () => {
      vi.useFakeTimers();
      const provider = await loadApiProvider('kie:claude-sonnet-4-6', {
        options: {
          config: {
            apiKey: 'kie-anthropic-token',
            stream: false,
          },
        },
      });

      http.mockImplementation(async () =>
        Response.json(
          {
            type: 'error',
            error: { type: 'rate_limit_error', message: 'Kie Anthropic quota exceeded' },
          },
          {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after': '0' },
          },
        ),
      );
      const rateLimitedRequest = provider.callApi('Hello');
      await vi.runAllTimersAsync();
      const rateLimited = await rateLimitedRequest;
      expect(rateLimited.error).toContain('429');
      expect(rateLimited.error).toContain('Kie Anthropic quota exceeded');

      // Headerless 502 error body passing through normalizedFetch
      http.mockImplementation(
        async () =>
          new Response(
            new TextEncoder().encode(
              JSON.stringify({
                type: 'error',
                error: { type: 'api_error', message: 'Kie upstream 502 failure' },
              }),
            ),
            { status: 502, statusText: 'Bad Gateway' },
          ),
      );
      const serverErrRequest = provider.callApi('Hello');
      await vi.runAllTimersAsync();
      const serverErr = await serverErrRequest;
      expect(serverErr.error).toContain('502');
      expect(serverErr.error).toContain('Kie upstream 502 failure');

      http.mockImplementation(async () => {
        throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
      });
      const timedOutRequest = provider.callApi('Hello');
      await vi.runAllTimersAsync();
      const timedOut = await timedOutRequest;
      expect(timedOut.error).toMatch(/timed out|Connection error/i);
    });

    it('forwards CallApiOptionsParams.abortSignal to AnthropicMessagesProvider.callApi', async () => {
      const provider = await loadApiProvider('kie:claude-sonnet-4-6', {
        options: {
          config: {
            apiKey: 'kie-anthropic-token',
            stream: false,
          },
        },
      });

      const controller = new AbortController();
      controller.abort(new Error('Evaluation cancelled'));

      await expect(
        provider.callApi('Hello', undefined, { abortSignal: controller.signal }),
      ).resolves.toEqual({ error: 'Operation aborted' });
      expect(http).not.toHaveBeenCalled();
    });
  });

  describe('Chat Completions transport', () => {
    it('refuses a masked key on the chat route without sending a request', async () => {
      const provider = await loadApiProvider('kie:chat:custom-model', {
        options: { config: { apiKey: '' } },
        env: { KIE_API_KEY: 'ambient-key' },
      });
      await expect(provider.callApi('Hi')).rejects.toThrow('KIE_API_KEY');
      expect(http).not.toHaveBeenCalled();
    });

    it('dispatches kie:chat:<model> to /v1/chat/completions and surfaces gateway HTTP errors', async () => {
      http.mockResolvedValueOnce(Response.json(createChatCompletion('Chat reply', 20, 12, 8)));

      const provider = await loadApiProvider('kie:chat:gemini-2.5-pro', {
        env: { KIE_API_KEY: 'kie-chat-key' },
      });
      const okResult = await provider.callApi('Hi');
      expect(okResult.output).toBe('Chat reply');
      expect(http.mock.lastCall![0].url).toBe('https://api.kie.ai/v1/chat/completions');
      expect(http.mock.lastCall![0].headers.get('authorization')).toBe('Bearer kie-chat-key');

      http.mockResolvedValueOnce(
        Response.json(
          { error: { message: 'The model is not supported' } },
          { status: 422, statusText: 'Unprocessable Entity' },
        ),
      );
      const errResult = await provider.callApi('Hi');
      expect(errResult.error).toContain('422');
      expect(errResult.error).toContain('The model is not supported');
    });
  });
});
