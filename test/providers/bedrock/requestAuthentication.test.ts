import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache, withCacheEnabled } from '../../../src/cache';
import {
  BedrockAnthropicMessagesProvider,
  createBedrockAnthropicMessagesProvider,
} from '../../../src/providers/bedrock/anthropicMessages';
import {
  BedrockMantleChatProvider,
  createBedrockMantleChatProvider,
} from '../../../src/providers/bedrock/mantleChat';
import {
  BedrockGptOssResponsesProvider,
  createBedrockOpenAiResponsesProvider,
} from '../../../src/providers/bedrock/openaiResponses';
import { BedrockRuntimeChatProvider } from '../../../src/providers/bedrock/runtimeOpenai';
import { monkeyPatchFetch } from '../../../src/util/fetch/monkeyPatchFetch';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { ProviderOptions } from '../../../src/types/providers';

const { generateToken, getTokenProvider } = vi.hoisted(() => ({
  generateToken: vi.fn(),
  getTokenProvider: vi.fn(),
}));
vi.mock('@aws/bedrock-token-generator', () => ({ getTokenProvider }));
vi.mock('../../../src/util/fetch/monkeyPatchFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/fetch/monkeyPatchFetch')>()),
  monkeyPatchFetch: vi.fn(),
}));
vi.mock('../../../src/util/time', () => ({ sleep: () => Promise.resolve() }));

const send = vi.mocked(monkeyPatchFetch);
const profile = { profile: 'selected', region: 'eu-north-1' };
const credentials = { accessKeyId: 'selected', secretAccessKey: 'secret', sessionToken: 'session' };
const env = { AWS_BEARER_TOKEN_BEDROCK: 'provider' };
const messages = 'anthropic.claude-fable-5';
const chat = 'zai.glm-4.6';
const routes = ['responses', 'chat', 'messages'] as const;
const create = {
  responses: (options: ProviderOptions) =>
    createBedrockOpenAiResponsesProvider('openai.gpt-5.5', options),
  chat: (options: ProviderOptions) => createBedrockMantleChatProvider(chat, options),
  messages: (options: ProviderOptions) =>
    createBedrockAnthropicMessagesProvider(messages, {
      ...options,
      config: { ...options.config, stream: false },
    }),
};

const reply = () =>
  Response.json({
    id: 'abc',
    status: 'completed',
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paris' }] },
    ],
    choices: [{ message: { content: 'Paris' }, finish_reason: 'stop' }],
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'Paris' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 2, output_tokens: 1 },
  });
const limited = () => Response.json({ error: { message: 'rate limited' } }, { status: 429 });
const headers = (init?: RequestInit) => new Headers(init?.headers);
const authentication = () => send.mock.calls.map(([, init]) => headers(init).get('authorization'));

let restore: () => void;
beforeEach(() => {
  restore = mockProcessEnv(
    {
      AWS_BEARER_TOKEN_BEDROCK: 'ambient',
      OPENAI_API_KEY: 'unrelated-key',
      OPENAI_API_HOST: 'unrelated.example',
      OPENAI_BASE_URL: 'https://unrelated.example/v1',
      ANTHROPIC_BASE_URL: 'https://unrelated.example/anthropic',
      ANTHROPIC_API_KEY: 'unrelated-key',
      ANTHROPIC_AUTH_TOKEN: 'unrelated-token',
      ANTHROPIC_CUSTOM_HEADERS:
        'X-Api-Key: unrelated-key\nAuthorization: Bearer unrelated-token\nX-Proxy-Secret: unrelated-proxy',
    },
    { clearPrefixes: ['AWS_', 'OPENAI_', 'ANTHROPIC_'] },
  );
  send.mockReset().mockImplementation(async () => reply());
  vi.stubGlobal('fetch', send);
  generateToken.mockReset().mockResolvedValue('generated');
  getTokenProvider.mockReset().mockReturnValue(generateToken);
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(routes)('%s authentication', (route) => {
  const assertKey = (token: string | null, authorization?: string) => {
    const h = headers(send.mock.lastCall![1]);
    expect(h.get('authorization')).toBe(
      authorization ?? (token && route !== 'messages' ? `Bearer ${token}` : null),
    );
    expect(h.get('x-api-key')).toBe(route === 'messages' ? token : null);
    expect(h.has('x-proxy-secret')).toBe(false);
  };

  it.each([
    [{}, null, undefined],
    [{ apiKey: 'explicit' }, 'explicit', undefined],
    [{ headers: { Authorization: 'Bearer proxy' } }, null, 'Bearer proxy'],
  ] as const)(
    'sends only explicit auth %j to an optional-auth proxy',
    async (config, token, authorization) => {
      const provider = create[route]({
        config: { apiBaseUrl: 'https://proxy.example/v1', apiKeyRequired: false, ...config },
        env,
      });
      expect(provider.getApiKey()).toBe(token ?? undefined);
      expect((await provider.callApi('Capital?')).output).toBe('Paris');
      assertKey(token, authorization);
      expect(getTokenProvider).not.toHaveBeenCalled();
    },
  );

  it('generates from the configured session instead of the ambient bearer', async () => {
    const provider = create[route]({ config: { ...credentials, region: 'us-east-1' }, env });
    expect(provider.requiresApiKey()).toBe(false);
    expect(provider.getApiKey()).toBeUndefined();
    expect((await provider.callApi('Capital?')).output).toBe('Paris');
    assertKey('generated');
    expect(getTokenProvider).toHaveBeenCalledExactlyOnceWith({ region: 'us-east-1', credentials });
    expect(provider.config.apiKey).toBeUndefined();
  });
});

it.each([
  ['/v1/responses', () => new BedrockGptOssResponsesProvider('openai.gpt-oss-120b')],
  ['/v1/chat/completions', () => new BedrockMantleChatProvider(chat)],
  [
    '/anthropic/v1/messages',
    () => new BedrockAnthropicMessagesProvider(messages, { config: { stream: false } }),
  ],
] as const)(
  'pins the direct constructor to AWS at %s despite ambient vendor hosts',
  async (path, make) => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: undefined });
    expect((await make().callApi('Capital?')).output).toBe('Paris');
    expect(send.mock.lastCall![0]).toBe(`https://bedrock-mantle.us-east-1.api.aws${path}`);
    expect(getTokenProvider).toHaveBeenCalledExactlyOnceWith({ region: 'us-east-1' });
  },
);

it.each(routes)(
  '%s refreshes the profile token on retry and on the next request with caching enabled',
  async (route) => {
    vi.useFakeTimers();
    generateToken
      .mockResolvedValueOnce('first')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('next');
    send.mockResolvedValueOnce(
      route === 'messages'
        ? Response.json(
            { error: { type: 'overloaded_error', message: 'retry' } },
            { status: 529, headers: { 'retry-after-ms': '1' } },
          )
        : limited(),
    );
    const provider = create[route]({ config: profile });
    const calls = withCacheEnabled(true, async () => {
      expect((await provider.callApi('Capital?')).output).toBe('Paris');
      expect((await provider.callApi('Capital?')).output).toBe('Paris');
    });
    await vi.runAllTimersAsync();
    await calls;
    expect(getTokenProvider).toHaveBeenCalledExactlyOnceWith(profile);
    expect(generateToken).toHaveBeenCalledTimes(3);
    if (route === 'messages') {
      expect(send.mock.calls.map(([, init]) => headers(init).get('x-api-key'))).toEqual([
        'first',
        'retry',
        'next',
      ]);
    } else {
      expect(authentication()).toEqual(['Bearer first', 'Bearer retry', 'Bearer next']);
      for (const [, init] of send.mock.calls) {
        expect(init).not.toHaveProperty('getAuthHeaders');
      }
    }
  },
);

it.each(['chat', 'responses'] as const)(
  '%s stops during credential generation before sending HTTP',
  async (route) => {
    const pending = createDeferred<string>();
    const started = createDeferred<void>();
    generateToken.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const controller = new AbortController();
    const call = create[route]({ config: profile }).callApi('Capital?', undefined, {
      abortSignal: controller.signal,
    });
    await started.promise;
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    pending.resolve('late');
    expect(send).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'refreshes auth during polling retries and cancels after denial (denied=%s)',
  async (denied) => {
    vi.useFakeTimers();
    generateToken
      .mockResolvedValueOnce('create')
      .mockResolvedValueOnce('poll')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('cancel');
    send
      .mockResolvedValueOnce(Response.json({ id: 'abc', status: 'queued' }))
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(
        denied ? Response.json({ error: { message: 'denied' } }, { status: 403 }) : reply(),
      );
    const provider = create.responses({ config: { ...profile, background: true } });
    const call = provider.callApi('Capital?');
    await vi.runAllTimersAsync();
    const result = await call;
    if (denied) {
      expect(result.error).toContain('403');
    } else {
      expect(result.output).toBe('Paris');
    }
    const base = '/openai/v1/responses';
    expect(
      send.mock.calls.map(([url, init]) => [
        init?.method,
        new URL(String(url)).pathname,
        headers(init).get('authorization'),
      ]),
    ).toEqual([
      ['POST', base, 'Bearer create'],
      ['GET', `${base}/abc`, 'Bearer poll'],
      ['GET', `${base}/abc`, 'Bearer retry'],
      ...(denied ? [['POST', `${base}/abc/cancel`, 'Bearer cancel']] : []),
    ]);
  },
);

it('refreshes auth after a connection reset while reading an idempotent response body', async () => {
  const broken = new Response();
  vi.spyOn(broken, 'text').mockRejectedValue(
    Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
  );
  send.mockResolvedValueOnce(broken).mockResolvedValueOnce(Response.json({ ok: true }));
  const getAuthHeaders = vi
    .fn()
    .mockResolvedValueOnce({ authorization: 'Bearer first' })
    .mockResolvedValueOnce({ authorization: 'Bearer second' });
  const result = await fetchWithCache(
    'https://example.com/status',
    { getAuthHeaders },
    1000,
    'json',
    true,
  );
  expect(result.data).toEqual({ ok: true });
  expect(authentication()).toEqual(['Bearer first', 'Bearer second']);
});

it('fetches Runtime Chat again after truncated streams when caching is enabled', async () => {
  const callback = vi.fn().mockResolvedValue('Paris');
  const provider = new BedrockRuntimeChatProvider('us.xai.grok-4.7', {
    config: { apiKey: 'fixture', stream: true, functionToolCallbacks: { lookup: callback } },
  });
  const chunk = {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'lookup-1',
              type: 'function',
              function: { name: 'lookup', arguments: '{}' },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  };
  const partial = `data: ${JSON.stringify(chunk)}\n\n`;
  send
    .mockResolvedValueOnce(new Response(partial))
    .mockResolvedValueOnce(new Response(partial))
    .mockResolvedValueOnce(new Response(`${partial}data: [DONE]\n\n`));
  await withCacheEnabled(true, async () => {
    const failures = await Promise.all([provider.callApi('Lookup'), provider.callApi('Lookup')]);
    for (const result of failures) {
      expect(result.error).toContain('ended before a complete response');
    }
    expect(callback).not.toHaveBeenCalled();
    expect((await provider.callApi('Lookup')).output).toBe('Paris');
  });
  expect(send).toHaveBeenCalledTimes(3);
  expect(callback).toHaveBeenCalledOnce();
});
