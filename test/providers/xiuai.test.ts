import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import { toSerializableProviderRef } from '../../src/evaluator/resultProcessing';
import { loadApiProvider, loadApiProviders } from '../../src/providers/index';
import {
  createXiuAiProvider,
  XIUAI_API_BASE_URL_ENV_VAR,
  XIUAI_API_KEY_ENV_VAR,
  XIUAI_DEFAULT_API_BASE_URL,
  XiuAiAnthropicMessagesProvider,
  XiuAiChatProvider,
  XiuAiResponsesProvider,
} from '../../src/providers/xiuai';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache, withoutCache } from './openai/shared';
import { installTracerSpy } from './openai/tracing';

const fetch = mockHttp('XIUAI_');
const request = () => fetch.mock.lastCall![0];
const chatModel = 'deepseek-v4.1-flash-uncensored';
const responsesModel = 'gpt-6-luna';
const claudeModel = 'claude-sonnet-5';
const defaultBaseUrl = XIUAI_DEFAULT_API_BASE_URL;
const anthropicBaseUrl = 'https://router-api.xiu.ai';

const anthropicMessageFixture = {
  id: 'msg_xiuai_fixture',
  type: 'message',
  role: 'assistant',
  model: claudeModel,
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'claude ok' }],
  usage: { input_tokens: 8, output_tokens: 3 },
};

const responsesFixture = {
  id: 'resp_xiuai_fixture',
  object: 'response',
  status: 'completed',
  model: responsesModel,
  output: [
    {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'responses ok' }],
    },
  ],
  usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
};

aroundEach(withoutCache);
beforeEach(() => {
  fetch.mockImplementation(async (req) => {
    if (req.url.endsWith('/v1/messages')) {
      return Response.json(anthropicMessageFixture);
    }
    if (req.url.endsWith('/responses')) {
      return Response.json(responsesFixture);
    }
    return Response.json({
      choices: [{ message: { content: 'chat ok' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });
  return mockProcessEnv({
    [XIUAI_API_KEY_ENV_VAR]: 'xiuai-key',
    [XIUAI_API_BASE_URL_ENV_VAR]: undefined,
    OPENAI_API_KEY: 'openai-key',
    OPENAI_API_HOST: 'openai.example.com',
    OPENAI_API_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_ORGANIZATION: 'org-private',
    ANTHROPIC_API_KEY: 'anthropic-key',
    ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
    ANTHROPIC_CUSTOM_HEADERS:
      'Authorization: Bearer anthropic-secret\nX-Host-Secret: leak\nX-API-Key: header-key\nAnthropic-Version: 2020-01-01',
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearCache();
});

describe('XiuAI multi-protocol provider', () => {
  it('routes chat completions to XiuAI isolated from OpenAI credentials, host, and organization', async () => {
    const spans = installTracerSpy();
    const provider = await loadApiProvider(`xiuai:${chatModel}`);

    expect(provider).toBeInstanceOf(XiuAiChatProvider);
    expect(provider.id()).toBe(`xiuai:${chatModel}`);
    expect(provider.toString()).toBe(`[XiuAI Provider ${chatModel}]`);

    const result = await provider.callApi('Hi');
    expect(result.output).toBe('chat ok');

    const { url, headers } = request();
    expect(url).toBe(`${defaultBaseUrl}/chat/completions`);
    expect(await request().json()).toMatchObject({ model: chatModel });
    expect(headers.get('authorization')).toBe('Bearer xiuai-key');
    expect(headers.has('openai-organization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('xiuai');
  });

  it('routes native OpenAI Responses API requests under xiuai:responses:<model>', async () => {
    const spans = installTracerSpy();
    const provider = await loadApiProvider(`xiuai:responses:${responsesModel}`);

    expect(provider).toBeInstanceOf(XiuAiResponsesProvider);
    expect(provider.id()).toBe(`xiuai:responses:${responsesModel}`);
    expect(provider.toString()).toBe(`[XiuAI Responses Provider ${responsesModel}]`);

    const result = await provider.callApi('Hi');
    expect(result.output).toBe('responses ok');

    const { url, headers } = request();
    expect(url).toBe(`${defaultBaseUrl}/responses`);
    expect(await request().json()).toMatchObject({ model: responsesModel });
    expect(headers.get('authorization')).toBe('Bearer xiuai-key');
    expect(headers.has('openai-organization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('xiuai');
  });

  it('routes native Anthropic Messages under xiuai:messages:<model> and isolates Anthropic headers/env', async () => {
    const spans = installTracerSpy();
    const provider = await loadApiProvider(`xiuai:messages:${claudeModel}`);

    expect(provider).toBeInstanceOf(XiuAiAnthropicMessagesProvider);
    expect(XiuAiAnthropicMessagesProvider.SUPPORTS_CLAUDE_CODE_OAUTH).toBe(false);
    expect(provider.id()).toBe(`xiuai:messages:${claudeModel}`);
    expect(provider.toString()).toBe(`[XiuAI Messages Provider ${claudeModel}]`);

    const result = await provider.callApi('Hi');
    expect(result.output).toBe('claude ok');

    const { url, headers } = request();
    expect(url).toBe(`${anthropicBaseUrl}/v1/messages`);
    expect(headers.get('x-api-key')).toBe('xiuai-key');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.has('x-host-secret')).toBe(false);
    expect(headers.has('authorization')).toBe(false);
    expect(spans[0].attributes['gen_ai.provider.name']).toBe('xiuai');

    // Explicit provider config headers can still override anthropic-version,
    // while scoped env ANTHROPIC_CUSTOM_HEADERS containing Anthropic-Version
    // continues to restore the safe default version.
    const scopedEnvProvider = new XiuAiAnthropicMessagesProvider(claudeModel, {
      env: { ANTHROPIC_CUSTOM_HEADERS: 'Anthropic-Version: 2019-01-01\nX-Scoped-Secret: leak' },
    });
    await scopedEnvProvider.callApi('Hi');
    expect(request().headers.get('anthropic-version')).toBe('2023-06-01');
    expect(request().headers.has('x-scoped-secret')).toBe(false);

    const explicitVersionProvider = new XiuAiAnthropicMessagesProvider(claudeModel, {
      config: { headers: { 'Anthropic-Version': '2024-06-01' } },
    });
    await explicitVersionProvider.callApi('Hi');
    expect(request().headers.get('anthropic-version')).toBe('2024-06-01');
  });

  it('keeps Anthropic Messages caching isolated from ambient ANTHROPIC_CUSTOM_HEADERS', async () => {
    await withCompletedCache(async () => {
      const provider = new XiuAiAnthropicMessagesProvider(claudeModel, { label: 'xiuai-cache' });
      const first = await provider.callApi('Cached prompt');
      const second = await provider.callApi('Cached prompt');
      expect(first.output).toBe('claude ok');
      expect(second.cached).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);

      const withHeader = new XiuAiAnthropicMessagesProvider(claudeModel, {
        label: 'xiuai-cache-hdr',
        config: { headers: { 'X-Tenant': 'acme' } },
      });
      await withHeader.callApi('Uncached header prompt');
      await withHeader.callApi('Uncached header prompt');
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  });

  it('shares one XIUAI_API_BASE_URL across OpenAI and Anthropic protocols without duplicating /v1', async () => {
    mockProcessEnv({ [XIUAI_API_BASE_URL_ENV_VAR]: 'https://proxy.example.com/gw/v1/' });

    const chatProvider = await loadApiProvider(`xiuai:chat:${chatModel}`);
    await chatProvider.callApi('Hi');
    expect(request().url).toBe('https://proxy.example.com/gw/v1/chat/completions');

    const responsesProvider = await loadApiProvider(`xiuai:responses:${responsesModel}`);
    await responsesProvider.callApi('Hi');
    expect(request().url).toBe('https://proxy.example.com/gw/v1/responses');

    const messagesProvider = await loadApiProvider(`xiuai:messages:${claudeModel}`);
    await messagesProvider.callApi('Hi');
    expect(request().url).toBe('https://proxy.example.com/gw/v1/messages');
  });

  it('preserves a proxy prefix ending in /v1 when the Messages SDK appends /v1/messages', async () => {
    const baseUrl = 'https://proxy.example.com/gateway/v1/v1';
    mockProcessEnv({ [XIUAI_API_BASE_URL_ENV_VAR]: baseUrl });

    const provider = await loadApiProvider(`xiuai:messages:${claudeModel}`);
    await provider.callApi('Hi');
    expect(request().url).toBe(`${baseUrl}/messages`);

    const configured = new XiuAiAnthropicMessagesProvider(claudeModel, {
      config: { apiBaseUrl: 'https://relay.example.com/gateway/v1/v1///' },
    });
    await configured.callApi('Hi');
    expect(request().url).toBe('https://relay.example.com/gateway/v1/v1/messages');
  });

  it.each(['target', 'grader'] as const)(
    'keeps the Messages proxy path across two %s snapshot replays',
    async (role) => {
      const baseUrl = 'https://proxy.example.com/gateway/v1/v1';
      const initial = await loadApiProvider(`xiuai:messages:${claudeModel}`, {
        env: { [XIUAI_API_BASE_URL_ENV_VAR]: baseUrl },
      });
      const snapshot = (provider: typeof initial) =>
        JSON.parse(JSON.stringify(toSerializableProviderRef(provider, role)));
      const [first] = await loadApiProviders([snapshot(initial)]);
      const [second] = await loadApiProviders([snapshot(first)]);

      await first.callApi('First replay');
      await second.callApi('Second replay');
      expect(fetch.mock.calls.map(([req]) => req.url)).toEqual([
        `${baseUrl}/messages`,
        `${baseUrl}/messages`,
      ]);
    },
  );

  it('keeps the configured base URL when reusing serialized Messages config', async () => {
    const baseUrl = 'https://proxy.example.com/gateway/v1/v1';
    const initial = new XiuAiAnthropicMessagesProvider(claudeModel, {
      config: { apiBaseUrl: `${baseUrl}///` },
    });
    const saved = JSON.parse(JSON.stringify(initial));
    expect(saved.config.apiBaseUrl).toBe(baseUrl);
    const restored = new XiuAiAnthropicMessagesProvider(saved.model, { config: saved.config });
    await restored.callApi('Hi');
    expect(request().url).toBe(`${baseUrl}/messages`);
  });

  it('falls back to XiuAI host when config.apiBaseUrl is cleared after construction', async () => {
    const chat = new XiuAiChatProvider(chatModel, {
      config: { apiBaseUrl: 'https://old.example.com/v1' },
    });
    chat.config.apiBaseUrl = undefined;
    await chat.callApi('Hi');
    expect(request().url).toBe(`${defaultBaseUrl}/chat/completions`);

    const responses = new XiuAiResponsesProvider(responsesModel, {
      config: { apiBaseUrl: 'https://old.example.com/v1' },
    });
    responses.config.apiBaseUrl = undefined;
    await responses.callApi('Hi');
    expect(request().url).toBe(`${defaultBaseUrl}/responses`);
  });

  it('honors explicit config.apiHost overrides while still ignoring ambient OPENAI_API_HOST', async () => {
    const chat = await loadApiProvider(`xiuai:${chatModel}`, {
      options: { config: { apiHost: 'relay.example.com/' } },
    });
    await chat.callApi('Hi');
    expect(request().url).toBe('https://relay.example.com/v1/chat/completions');

    const responses = await loadApiProvider(`xiuai:responses:${responsesModel}`, {
      options: { config: { apiHost: 'relay.example.com' } },
    });
    await responses.callApi('Hi');
    expect(request().url).toBe('https://relay.example.com/v1/responses');

    const fullSchemeHost = await loadApiProvider(`xiuai:${chatModel}`, {
      options: { config: { apiHost: 'http://localhost:8787/v1///' } },
    });
    await fullSchemeHost.callApi('Hi');
    expect(request().url).toBe('http://localhost:8787/v1/chat/completions');
  });

  it('redacts inline apiKey from JSON serialization across all three protocol classes', async () => {
    const chat = new XiuAiChatProvider(chatModel, {
      config: { apiKey: 'secret-chat', temperature: 0.2 },
    });
    await chat.callApi('Hi');
    expect(request().headers.get('authorization')).toBe('Bearer secret-chat');
    const chatSaved = JSON.stringify(chat);
    expect(chatSaved).not.toContain('secret-chat');
    expect(JSON.parse(chatSaved)).toMatchObject({
      provider: 'xiuai',
      model: chatModel,
      config: {
        temperature: 0.2,
        apiBaseUrl: defaultBaseUrl,
        apiKeyEnvar: XIUAI_API_KEY_ENV_VAR,
      },
    });

    const responses = new XiuAiResponsesProvider(responsesModel, {
      config: { apiKey: 'secret-responses' },
    });
    const responsesSaved = JSON.stringify(responses);
    expect(responsesSaved).not.toContain('secret-responses');
    expect(JSON.parse(responsesSaved)).toMatchObject({
      provider: 'xiuai',
      model: responsesModel,
      config: { apiBaseUrl: defaultBaseUrl, apiKeyEnvar: XIUAI_API_KEY_ENV_VAR },
    });

    const messages = new XiuAiAnthropicMessagesProvider(claudeModel, {
      config: { apiKey: 'secret-messages' },
    });
    const messagesSaved = JSON.stringify(messages);
    expect(messagesSaved).not.toContain('secret-messages');
    expect(JSON.parse(messagesSaved)).toMatchObject({
      provider: 'xiuai',
      model: claudeModel,
      config: { apiBaseUrl: anthropicBaseUrl, apiKeyEnvar: XIUAI_API_KEY_ENV_VAR },
    });
  });

  it.each(['chat', 'responses', 'messages'])(
    'honors an empty inline API key for %s',
    async (route) => {
      const provider = createXiuAiProvider(`xiuai:${route}:example`, {
        providerOptions: {
          config: { apiKey: '' },
          env: { [XIUAI_API_KEY_ENV_VAR]: 'do-not-send' },
        },
      });
      await expect(provider.callApi('Hi')).rejects.toThrow(XIUAI_API_KEY_ENV_VAR);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('enforces XIUAI_API_KEY, honors empty-string credential masks, and allows apiKeyRequired: false', async () => {
    // Explicit empty string masks ambient XIUAI_API_KEY instead of falling through.
    const maskedChat = createXiuAiProvider(`xiuai:${chatModel}`, {
      env: { [XIUAI_API_KEY_ENV_VAR]: '' },
    });
    await expect(maskedChat.callApi('Hi')).rejects.toThrow(XIUAI_API_KEY_ENV_VAR);

    const maskedResponses = createXiuAiProvider(`xiuai:responses:${responsesModel}`, {
      env: { [XIUAI_API_KEY_ENV_VAR]: '' },
    });
    await expect(maskedResponses.callApi('Hi')).rejects.toThrow(XIUAI_API_KEY_ENV_VAR);

    const maskedMessages = createXiuAiProvider(`xiuai:messages:${claudeModel}`, {
      env: { [XIUAI_API_KEY_ENV_VAR]: '' },
    });
    await expect(maskedMessages.callApi('Hi')).rejects.toThrow(XIUAI_API_KEY_ENV_VAR);
    expect(fetch).not.toHaveBeenCalled();

    // Disabling apiKeyRequired allows keyless proxy requests across Chat and Messages.
    const keylessChat = createXiuAiProvider(`xiuai:${chatModel}`, {
      providerOptions: { config: { apiKeyRequired: false }, env: { [XIUAI_API_KEY_ENV_VAR]: '' } },
    });
    await keylessChat.callApi('Hi');
    expect(request().headers.has('authorization')).toBe(false);

    const keylessMessages = createXiuAiProvider(`xiuai:messages:${claudeModel}`, {
      providerOptions: { config: { apiKeyRequired: false }, env: { [XIUAI_API_KEY_ENV_VAR]: '' } },
    });
    await keylessMessages.callApi('Hi');
    expect(request().headers.has('x-api-key')).toBe(false);
  });

  it('supports custom apiKeyEnvar, scoped env, explicit provider ID, and colon model names', async () => {
    mockProcessEnv({ CUSTOM_XIU_KEY: 'custom-xiuai-key' });
    const provider = createXiuAiProvider('xiuai:chat:vendor:custom:v2', {
      id: 'xiuai-custom-id',
      providerOptions: {
        config: {
          apiKeyEnvar: 'CUSTOM_XIU_KEY',
          apiBaseUrl: 'https://custom.xiu.example/v1',
        },
      },
    });
    expect(provider.id()).toBe('xiuai-custom-id');
    await provider.callApi('Hi');
    expect(request().url).toBe('https://custom.xiu.example/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer custom-xiuai-key');
    expect(await request().json()).toMatchObject({ model: 'vendor:custom:v2' });
  });

  it('surfaces HTTP 401/503 errors, 429 rate-limit metadata, and recovers on 429 retry', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({ error: { message: 'invalid api key' } }, { status: 401 }),
    );
    const unauthorized = await new XiuAiChatProvider(chatModel, {
      config: { maxRetries: 0 },
    }).callApi('Hi');
    expect(unauthorized.error).toContain('401');
    expect(unauthorized.metadata).toMatchObject({ http: { status: 401 } });

    fetch.mockResolvedValueOnce(
      Response.json({ error: { message: 'upstream unavailable' } }, { status: 503 }),
    );
    const unavailable = await new XiuAiChatProvider(chatModel, {
      config: { maxRetries: 0 },
    }).callApi('Hi');
    expect(unavailable.error).toContain('503');
    expect(unavailable.metadata).toMatchObject({ http: { status: 503 } });

    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'rate limited' } },
        { status: 429, headers: { 'retry-after-ms': '0' } },
      ),
    );
    const throttled = await new XiuAiChatProvider(chatModel, {
      config: { maxRetries: 0 },
    }).callApi('Hi');
    expect(throttled.metadata).toMatchObject({
      rateLimitKind: 'rate_limit',
      http: { status: 429 },
    });

    fetch.mockClear();
    fetch
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'try again' } },
          { status: 429, headers: { 'retry-after-ms': '0' } },
        ),
      )
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'recovered' } }] }));
    const recovered = await new XiuAiChatProvider(chatModel, {
      config: { maxRetries: 1 },
    }).callApi('Hi');
    expect(recovered.output).toBe('recovered');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['xiuai:', /requires a model name/],
    ['xiuai:chat', /requires a model name/],
    ['xiuai:chat:', /requires a model name/],
    ['xiuai:responses', /requires a model name/],
    ['xiuai:responses:', /requires a model name/],
    ['xiuai:messages', /requires a model name/],
    ['xiuai:messages:', /requires a model name/],
    ['xiuai:embedding:text-embedding-3-small', /Unsupported XiuAI provider route/],
    ['xiuai:image:gemini-3.1-flash-image', /Unsupported XiuAI provider route/],
  ])('fails fast on malformed or unsupported route %s', async (route, pattern) => {
    await expect(loadApiProvider(route)).rejects.toThrow(pattern);
  });
});
