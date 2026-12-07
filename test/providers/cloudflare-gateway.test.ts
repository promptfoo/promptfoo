import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, enableCache } from '../../src/cache';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import {
  CloudflareGatewayAnthropicProvider,
  type CloudflareGatewayConfig,
  CloudflareGatewayOpenAiProvider,
  createCloudflareGatewayProvider,
} from '../../src/providers/cloudflare-gateway';
import { loadApiProviders } from '../../src/providers/index';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';

import type { AnthropicMessageOptions } from '../../src/providers/anthropic/types';
import type { ProviderOptionsMap } from '../../src/types/index';

const createAnthropicResponse = () => ({
  id: 'msg_123',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'Test' }],
  model: 'claude-sonnet-4-20250514',
  stop_reason: 'end_turn',
  usage: { input_tokens: 5, output_tokens: 5 },
});

vi.mock('../../src/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/logger')>();
  return {
    ...actual,
    default: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('proxy-agent', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    ProxyAgent: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

vi.mock('../../src/esm', async () => {
  const actual = await vi.importActual<typeof import('../../src/esm')>('../../src/esm');
  return {
    ...actual,
    importModule: vi.fn(),
  };
});

vi.mock('fs', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    readFileSync: vi.fn(),
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

vi.mock('glob/raw', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    globSync: vi.fn(),
  };
});

vi.mock('../../src/database', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    getDb: vi.fn(),
  };
});

const mockFetch = vi.mocked(vi.fn());
(global as typeof globalThis).fetch = mockFetch as unknown as typeof fetch;

const defaultMockResponse = {
  status: 200,
  statusText: 'OK',
  headers: {
    get: vi.fn().mockReturnValue(null),
    entries: vi.fn().mockReturnValue([]),
  },
};

describe('CloudflareGateway Provider', () => {
  beforeAll(() => {
    enableCache();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await clearCache();
  });

  const minimumConfig: Required<
    Pick<CloudflareGatewayConfig, 'accountId' | 'gatewayId' | 'apiKey'>
  > = {
    accountId: 'testAccountId',
    gatewayId: 'testGatewayId',
    apiKey: 'testApiKey',
  };

  const tokenUsageDefaultResponse = {
    total: 50,
    prompt: 25,
    completion: 25,
    numRequests: 1,
  };

  const mockChatCompletion = () =>
    mockFetch.mockResolvedValue({
      ...defaultMockResponse,
      text: vi.fn().mockResolvedValue(JSON.stringify(createChatCompletion('Test'))),
      ok: true,
    });

  /** The URL and lowercased headers of the single request the provider sent. */
  const getSentRequest = () => {
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    const headers = Object.fromEntries(
      Object.entries(init.headers).map(([name, value]) => [name.toLowerCase(), value]),
    );
    return { url, headers };
  };

  describe('createCloudflareGatewayProvider', () => {
    it('should create an OpenAI provider for openai type', () => {
      const provider = createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
        config: minimumConfig,
      });

      expect(provider).toBeInstanceOf(CloudflareGatewayOpenAiProvider);
      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o');
    });

    it('should create an Anthropic provider for anthropic type', () => {
      const provider = createCloudflareGatewayProvider(
        'cloudflare-gateway:anthropic:claude-sonnet-4-20250514',
        {
          config: minimumConfig,
        },
      );

      expect(provider).toBeInstanceOf(CloudflareGatewayAnthropicProvider);
      expect(provider.id()).toBe('cloudflare-gateway:anthropic:claude-sonnet-4-20250514');
    });

    it('should create an OpenAI-compatible provider for groq', () => {
      const provider = createCloudflareGatewayProvider(
        'cloudflare-gateway:groq:llama-3.3-70b-versatile',
        {
          config: minimumConfig,
        },
      );

      expect(provider).toBeInstanceOf(CloudflareGatewayOpenAiProvider);
      expect(provider.id()).toBe('cloudflare-gateway:groq:llama-3.3-70b-versatile');
    });

    it('should throw error for invalid provider path format', () => {
      expect(() => createCloudflareGatewayProvider('cloudflare-gateway:openai', {})).toThrow(
        'Invalid cloudflare-gateway provider path',
      );
    });

    it('should throw error for unsupported provider', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:unsupported:model', {
          config: minimumConfig,
        }),
      ).toThrow('Unsupported Cloudflare AI Gateway provider');
    });

    it('should throw error when accountId is missing', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
          config: { gatewayId: 'test', apiKey: 'test' },
        }),
      ).toThrow('Cloudflare account ID required');
    });

    it('should throw error when gatewayId is missing', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
          config: { accountId: 'test', apiKey: 'test' },
        }),
      ).toThrow('Cloudflare AI Gateway ID required');
    });

    it('should handle model names with colons', () => {
      const provider = createCloudflareGatewayProvider(
        'cloudflare-gateway:openai:gpt-4o:with:colons',
        {
          config: minimumConfig,
        },
      );

      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o:with:colons');
    });
  });

  describe('CloudflareGatewayOpenAiProvider', () => {
    it('should handle chat completion', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      const responsePayload = {
        choices: [
          {
            message: {
              content: 'Test response',
            },
          },
        ],
        usage: {
          total_tokens: 50,
          prompt_tokens: 25,
          completion_tokens: 25,
        },
      };
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };

      mockFetch.mockResolvedValue(mockResponse);
      const result = await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.output).toBe('Test response');
      expect(result.tokenUsage).toEqual(tokenUsageDefaultResponse);
    });

    it('should construct correct gateway URL', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/openai/chat/completions',
        expect.any(Object),
      );
    });

    it('should construct correct gateway URL for groq provider', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('groq', 'llama-3.3-70b-versatile', {
        config: minimumConfig,
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/groq/chat/completions',
        expect.any(Object),
      );
    });

    it('keeps requests on the gateway when apiHost is set', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: { ...minimumConfig, apiHost: 'apihost-bypass.example.test' },
      });
      mockChatCompletion();

      await provider.callApi('Test prompt');

      expect(getSentRequest().url).toBe(
        'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/openai/chat/completions',
      );
    });

    it('sends only the gateway token for BYOK when apiKeyRequired is false', async () => {
      const restoreEnv = mockProcessEnv({ OPENAI_API_KEY: undefined });
      try {
        const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
          config: {
            accountId: 'testAccountId',
            gatewayId: 'testGatewayId',
            cfAigToken: 'fake-cf-aig-token-for-test',
            apiKeyRequired: false,
          },
        });
        mockChatCompletion();

        await expect(provider.callApi('Test prompt')).resolves.toMatchObject({ output: 'Test' });

        const { headers } = getSentRequest();
        expect(headers['cf-aig-authorization']).toBe('Bearer fake-cf-aig-token-for-test');
        expect(headers).not.toHaveProperty('authorization');
      } finally {
        restoreEnv();
      }
    });

    it.each([
      ['openai', {}, undefined],
      ['groq', {}, undefined],
      ['openai', { apiKeyEnvar: 'FAKE_CUSTOM_KEY' }, 'Bearer fake-custom-key-for-test'],
      ['groq', { useDefaultApiKey: undefined }, 'Bearer fake-groq-key-for-test'],
    ])(
      'selects the %s route key with useDefaultApiKey: false overridden by %o',
      async (route, keyConfig, expectedAuthorization) => {
        const restoreEnv = mockProcessEnv({
          OPENAI_API_KEY: 'sk-fake-openai-for-test',
          GROQ_API_KEY: 'fake-groq-key-for-test',
          FAKE_CUSTOM_KEY: 'fake-custom-key-for-test',
        });
        try {
          const provider = new CloudflareGatewayOpenAiProvider(route, 'test-model', {
            config: {
              accountId: 'testAccountId',
              gatewayId: 'testGatewayId',
              cfAigToken: 'fake-cf-aig-token-for-test',
              apiKeyRequired: false,
              useDefaultApiKey: false,
              ...keyConfig,
            },
          });
          mockChatCompletion();

          await provider.callApi('Test prompt');

          const { headers } = getSentRequest();
          expect(headers['cf-aig-authorization']).toBe('Bearer fake-cf-aig-token-for-test');
          expect(headers.authorization).toBe(expectedAuthorization);
        } finally {
          restoreEnv();
        }
      },
    );

    it('should add cf-aig-authorization header when token is provided', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: {
          ...minimumConfig,
          cfAigToken: 'test-token',
        },
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'cf-aig-authorization': 'Bearer test-token',
          }),
        }),
      );
    });

    it('should return correct id()', () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o');
    });

    it.each(['openai', 'groq', 'mistral'])(
      'attributes %s gateway telemetry to the underlying provider rather than a custom label',
      (underlyingProvider) => {
        const provider = new CloudflareGatewayOpenAiProvider(underlyingProvider, 'test-model', {
          config: minimumConfig,
          id: 'customer:custom-label',
        });

        expect(provider.id()).toBe('customer:custom-label');
        expect(provider['getGenAISystem']()).toBe(underlyingProvider);
      },
    );

    it.each([
      ['openai', 'org-fake-for-test'],
      ['groq', undefined],
      ['azure-openai', undefined],
    ])(
      'sends OPENAI_ORGANIZATION on the %s route only if it is OpenAI',
      async (route, expected) => {
        const restoreEnv = mockProcessEnv({ OPENAI_ORGANIZATION: 'org-fake-for-test' });
        try {
          const provider = new CloudflareGatewayOpenAiProvider(route, 'test-model', {
            config: {
              ...minimumConfig,
              resourceName: 'my-resource',
              deploymentName: 'my-deployment',
            },
          });
          mockChatCompletion();

          await provider.callApi('Test prompt');

          expect(getSentRequest().headers['openai-organization']).toBe(expected);
        } finally {
          restoreEnv();
        }
      },
    );

    it('should return correct toString()', () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      expect(provider.toString()).toBe('[Cloudflare AI Gateway openai Provider gpt-4o]');
    });

    it('should not expose API key in toJSON()', () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      const json = provider.toJSON();
      expect(json.config.apiKey).toBeUndefined();
      expect(json.provider).toBe('cloudflare-gateway');
      expect(json.underlyingProvider).toBe('openai');
      expect(json.model).toBe('gpt-4o');
    });
  });

  describe('CloudflareGatewayAnthropicProvider', () => {
    it('should return correct id()', () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: minimumConfig,
      });

      expect(provider.id()).toBe('cloudflare-gateway:anthropic:claude-sonnet-4-20250514');
    });

    it('attributes gateway telemetry to Anthropic rather than the gateway or custom label', () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: minimumConfig,
        id: 'customer:custom-label',
      });

      expect(provider.id()).toBe('customer:custom-label');
      expect(provider['getGenAISystem']()).toBe('anthropic');
    });

    it('passes openTelemetry through to the Anthropic client', () => {
      const off = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: { ...minimumConfig, openTelemetry: false },
      });
      const content = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: {
          ...minimumConfig,
          openTelemetry: { traces: { contentMode: 'content' } },
        },
      });

      expect(off.config.openTelemetry).toBe(false);
      expect(off.anthropic.openTelemetry.traces.enabled).toBe(false);
      expect(content.anthropic.openTelemetry.traces).toMatchObject({
        enabled: true,
        contentMode: 'content',
      });
    });

    it('should return correct toString()', () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: minimumConfig,
      });

      expect(provider.toString()).toBe(
        '[Cloudflare AI Gateway Anthropic Provider claude-sonnet-4-20250514]',
      );
    });

    it('should not expose API key in toJSON()', () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
        config: minimumConfig,
      });

      const json = provider.toJSON();
      expect(json.config.apiKey).toBeUndefined();
      expect(json.provider).toBe('cloudflare-gateway');
      expect(json.underlyingProvider).toBe('anthropic');
      expect(json.model).toBe('claude-sonnet-4-20250514');
    });

    it('sends the same Messages body as direct Claude, including native settings', async () => {
      const schema = {
        type: 'object' as const,
        properties: { answer: { type: 'string' } },
        required: ['answer'],
        additionalProperties: false as const,
      };
      const claudeConfig = {
        apiKey: minimumConfig.apiKey,
        tools: [{ name: 'lookup', input_schema: schema }],
        thinking: { type: 'adaptive' },
        effort: 'low',
        stop_sequences: ['END'],
        output_format: { type: 'json_schema', schema },
      } satisfies AnthropicMessageOptions;
      const direct = new AnthropicMessagesProvider('claude-sonnet-5', { config: claudeConfig });
      const gateway = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
        config: { ...minimumConfig, ...claudeConfig, cfAigToken: 'gateway-token' },
      });
      mockFetch.mockImplementation(async () => Response.json(createAnthropicResponse()));

      await direct.callApi('Test prompt');
      await gateway.callApi('Test prompt');

      const [[, directRequest], [gatewayUrl, gatewayRequest]] = mockFetch.mock.calls;
      expect(gatewayUrl).toBe(
        'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/anthropic/v1/messages',
      );
      const gatewayBody = JSON.parse(gatewayRequest.body);
      expect(gatewayBody).toEqual(JSON.parse(directRequest.body));
      expect(gatewayBody).toMatchObject({
        tools: [{ name: 'lookup' }],
        thinking: { type: 'adaptive' },
        stop_sequences: ['END'],
        output_config: { effort: 'low', format: { type: 'json_schema' } },
      });
      const headers = new Headers(gatewayRequest.headers);
      expect(headers.get('cf-aig-authorization')).toBe('Bearer gateway-token');
      expect(headers.get('x-api-key')).toBe('testApiKey');
    });

    it('keeps the gateway token when a prompt sets its own headers', async () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
        config: {
          ...minimumConfig,
          cfAigToken: 'fake-cf-aig-token-for-test',
          headers: { 'x-provider-header': 'from-provider' },
        },
      });
      mockFetch.mockImplementation(async () => Response.json(createAnthropicResponse()));

      await provider.callApi('Test prompt', {
        prompt: {
          raw: 'Test prompt',
          label: 'Test prompt',
          config: { headers: { 'x-prompt-header': 'from-prompt' } },
        },
        vars: {},
      });

      const headers = new Headers(mockFetch.mock.calls[0][1].headers);
      expect(headers.get('cf-aig-authorization')).toBe('Bearer fake-cf-aig-token-for-test');
      expect(headers.get('x-provider-header')).toBe('from-provider');
      expect(headers.get('x-prompt-header')).toBe('from-prompt');
    });

    it('does not cache gateway-token requests when a prompt sets empty headers', async () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
        label: 'gateway-cache-test',
        config: { ...minimumConfig, cfAigToken: 'fake-cf-aig-token-for-test' },
      });
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValue(createAnthropicResponse() as any);
      const context = {
        prompt: { raw: 'Same prompt', label: 'Same prompt', config: { headers: {} } },
        vars: {},
      };

      await provider.callApi('Same prompt', context);
      const second = await provider.callApi('Same prompt', context);

      expect(second.cached).toBeFalsy();
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][1]?.headers).toMatchObject({
        'cf-aig-authorization': 'Bearer fake-cf-aig-token-for-test',
      });
    });

    it('does not send a Claude Code login through the gateway', () => {
      const claudeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-cf-claude-'));
      try {
        fs.writeFileSync(
          path.join(claudeConfigDir, '.credentials.json'),
          JSON.stringify({ claudeAiOauth: { accessToken: 'claude-code-token' } }),
        );
        const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-5', {
          config: { ...minimumConfig, apiKey: undefined, apiKeyRequired: false },
          env: { ANTHROPIC_API_KEY: '', CLAUDE_CONFIG_DIR: claudeConfigDir },
        });

        expect(provider.usingClaudeCodeOAuth).toBe(false);
        expect(provider.requiresApiKey()).toBe(true);
      } finally {
        fs.rmSync(claudeConfigDir, { recursive: true, force: true });
      }
    });

    it('does not forward scoped Anthropic gateway credentials to Cloudflare', async () => {
      const restoreEnv = mockProcessEnv({
        ANTHROPIC_CUSTOM_HEADERS:
          'Authorization: Bearer ambient-secret\nX-Proxy-Secret: ambient-proxy-secret',
      });
      try {
        const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
          config: minimumConfig,
          env: {
            ANTHROPIC_CUSTOM_HEADERS:
              'authorization: Bearer scoped-secret\nx-proxy-secret: scoped-proxy-secret',
          },
        });
        const { req } = await (provider.anthropic as any).buildRequest({
          method: 'post',
          path: '/v1/messages',
          body: { model: 'claude-sonnet-4-20250514', max_tokens: 1, messages: [] },
        });

        expect(req.headers.get('authorization')).toBeNull();
        expect(req.headers.get('x-proxy-secret')).toBeNull();
        expect(req.headers.get('x-api-key')).toBe('testApiKey');
      } finally {
        restoreEnv();
      }
    });

    it('keeps response caching enabled when suppressed Anthropic headers are present', async () => {
      const restoreEnv = mockProcessEnv({
        ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer ambient-secret',
      });
      try {
        const provider = new CloudflareGatewayAnthropicProvider('claude-sonnet-4-20250514', {
          config: minimumConfig,
          env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy-Secret: scoped-secret' },
        });
        const create = vi
          .spyOn(provider.anthropic.messages, 'create')
          .mockResolvedValue(createAnthropicResponse() as any);

        await provider.callApi('Same prompt');
        const cached = await provider.callApi('Same prompt');

        expect(cached).toMatchObject({ output: 'Test', cached: true });
        expect(create).toHaveBeenCalledTimes(1);
      } finally {
        restoreEnv();
      }
    });

    it('keeps future Claude compatibility through the trusted Anthropic passthrough', async () => {
      const provider = new CloudflareGatewayAnthropicProvider('claude-haiku-5', {
        config: { ...minimumConfig, max_tokens: 10000, temperature: 0.5, top_p: 0.9 },
      });
      const responsePayload = {
        id: 'msg_123',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Test' }],
        model: 'claude-haiku-5',
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 5 },
      };
      mockFetch.mockResolvedValue({
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      });

      await provider.callApi(
        JSON.stringify([
          {
            role: 'user',
            content: 'Test prompt',
            thinking: { type: 'enabled', budget_tokens: 5000 },
          },
        ]),
      );

      const requestBody = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(requestBody).toMatchObject({
        model: 'claude-haiku-5',
        thinking: { type: 'adaptive' },
      });
      expect(requestBody).not.toHaveProperty('temperature');
      expect(requestBody).not.toHaveProperty('top_p');
    });
  });

  describe('Error Handling', () => {
    it('should handle API error responses (4xx)', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: minimumConfig,
      });

      const errorPayload = {
        error: {
          message: 'Invalid API key',
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      };
      const mockResponse = {
        ...defaultMockResponse,
        status: 401,
        statusText: 'Unauthorized',
        ok: false,
        text: vi.fn().mockResolvedValue(JSON.stringify(errorPayload)),
      };

      mockFetch.mockResolvedValue(mockResponse);
      const result = await provider.callApi('Test prompt');

      expect(result.error).toBeDefined();
      expect(result.error).toContain('401');
    });
  });

  describe('Config Passthrough', () => {
    it('should pass through temperature and max_tokens in request body', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: {
          ...minimumConfig,
          temperature: 0.8,
          max_tokens: 500,
        },
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(requestBody.temperature).toBe(0.8);
      expect(requestBody.max_tokens).toBe(500);
    });

    it('should merge custom headers with gateway headers', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: {
          ...minimumConfig,
          cfAigToken: 'gateway-token',
          headers: { 'X-Custom-Header': 'custom-value' },
        },
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'cf-aig-authorization': 'Bearer gateway-token',
            'X-Custom-Header': 'custom-value',
          }),
        }),
      );
    });

    it('keeps the gateway credentials when a prompt sets its own headers', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', {
        config: {
          ...minimumConfig,
          apiKey: 'fake-azure-key-for-test',
          cfAigToken: 'fake-cf-aig-token-for-test',
          resourceName: 'my-resource',
          deploymentName: 'my-deployment',
          headers: { 'x-provider-header': 'from-provider', 'X-Tenant': 'from-provider' },
        },
      });
      mockChatCompletion();

      await provider.callApi('Test prompt', {
        prompt: {
          raw: 'Test prompt',
          label: 'Test prompt',
          config: { headers: { 'x-prompt-header': 'from-prompt', 'x-tenant': 'from-prompt' } },
        },
        vars: {},
      });

      const sentHeaders = (mockFetch.mock.calls[0][1] as { headers: Record<string, string> })
        .headers;
      expect(sentHeaders).toMatchObject({
        'api-key': 'fake-azure-key-for-test',
        'cf-aig-authorization': 'Bearer fake-cf-aig-token-for-test',
        'x-provider-header': 'from-provider',
        'x-prompt-header': 'from-prompt',
        'x-tenant': 'from-prompt',
      });
      // A prompt header replaces a provider header of the same name in any letter case.
      expect(sentHeaders).not.toHaveProperty('X-Tenant');
    });
  });

  describe('Provider Loading via loadApiProviders', () => {
    it('should load cloudflare-gateway:openai provider via loadApiProviders', async () => {
      const rawProviderConfigs: ProviderOptionsMap[] = [
        {
          'cloudflare-gateway:openai:gpt-4o': {
            config: minimumConfig,
          },
        },
      ];

      const providers = await loadApiProviders(rawProviderConfigs);
      expect(providers).toHaveLength(1);
      expect(providers[0].id()).toBe('cloudflare-gateway:openai:gpt-4o');
      expect(providers[0].toString()).toContain('Cloudflare AI Gateway');
    });

    it('should load cloudflare-gateway:anthropic provider via loadApiProviders', async () => {
      const rawProviderConfigs: ProviderOptionsMap[] = [
        {
          'cloudflare-gateway:anthropic:claude-sonnet-4-20250514': {
            config: minimumConfig,
          },
        },
      ];

      const providers = await loadApiProviders(rawProviderConfigs);
      expect(providers).toHaveLength(1);
      expect(providers[0].id()).toBe('cloudflare-gateway:anthropic:claude-sonnet-4-20250514');
      expect(providers[0].toString()).toContain('Cloudflare AI Gateway');
    });

    it('should load multiple cloudflare-gateway providers', async () => {
      const rawProviderConfigs: ProviderOptionsMap[] = [
        {
          'cloudflare-gateway:openai:gpt-4o': {
            config: minimumConfig,
          },
        },
        {
          'cloudflare-gateway:anthropic:claude-sonnet-4-20250514': {
            config: minimumConfig,
          },
        },
        {
          'cloudflare-gateway:groq:llama-3.3-70b-versatile': {
            config: minimumConfig,
          },
        },
      ];

      const providers = await loadApiProviders(rawProviderConfigs);
      expect(providers).toHaveLength(3);
      expect(providers[0].id()).toBe('cloudflare-gateway:openai:gpt-4o');
      expect(providers[1].id()).toBe('cloudflare-gateway:anthropic:claude-sonnet-4-20250514');
      expect(providers[2].id()).toBe('cloudflare-gateway:groq:llama-3.3-70b-versatile');
    });
  });

  describe('Supported Providers', () => {
    // Note: bedrock is NOT supported because it requires AWS request signing
    // azure-openai and workers-ai have special URL handling but are supported
    const supportedProviders = [
      'openai',
      'anthropic',
      'groq',
      'perplexity-ai',
      'google-ai-studio',
      'mistral',
      'cohere',
      'azure-openai',
      'workers-ai',
      'huggingface',
      'replicate',
      'grok',
    ];

    it.each(supportedProviders)('should support %s provider', (providerName) => {
      // azure-openai and workers-ai need extra config
      const extraConfig =
        providerName === 'azure-openai'
          ? { resourceName: 'test-resource', deploymentName: 'test-deployment' }
          : {};

      const provider = createCloudflareGatewayProvider(
        `cloudflare-gateway:${providerName}:test-model`,
        {
          config: { ...minimumConfig, ...extraConfig },
        },
      );

      expect(provider.id()).toBe(`cloudflare-gateway:${providerName}:test-model`);
    });

    it('should not support bedrock provider', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:bedrock:anthropic.claude-v2', {
          config: minimumConfig,
        }),
      ).toThrow('Unsupported Cloudflare AI Gateway provider');
    });
  });

  describe('Environment Variable Support', () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      vi.resetModules();
      mockProcessEnv({ ...originalEnv }, { clear: true });
    });

    afterEach(() => {
      mockProcessEnv(originalEnv, { clear: true });
    });

    it('should use environment variables for account ID and gateway ID', () => {
      mockProcessEnv({ CLOUDFLARE_ACCOUNT_ID: 'env-account-id' });
      mockProcessEnv({ CLOUDFLARE_GATEWAY_ID: 'env-gateway-id' });

      const provider = createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
        config: { apiKey: 'test-key' },
      });

      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o');
    });

    it('should prefer config values over environment variables', () => {
      mockProcessEnv({ CLOUDFLARE_ACCOUNT_ID: 'env-account-id' });
      mockProcessEnv({ CLOUDFLARE_GATEWAY_ID: 'env-gateway-id' });

      const provider = new CloudflareGatewayOpenAiProvider('openai', 'gpt-4o', {
        config: {
          accountId: 'config-account-id',
          gatewayId: 'config-gateway-id',
          apiKey: 'test-key',
        },
      });

      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o');
    });

    it('should support custom environment variable names', () => {
      mockProcessEnv({ CUSTOM_ACCOUNT: 'custom-account-id' });
      mockProcessEnv({ CUSTOM_GATEWAY: 'custom-gateway-id' });

      const provider = createCloudflareGatewayProvider('cloudflare-gateway:openai:gpt-4o', {
        config: {
          accountIdEnvar: 'CUSTOM_ACCOUNT',
          gatewayIdEnvar: 'CUSTOM_GATEWAY',
          apiKey: 'test-key',
        },
      });

      expect(provider.id()).toBe('cloudflare-gateway:openai:gpt-4o');
    });
  });

  describe('Azure OpenAI Provider', () => {
    it('should require resourceName for azure-openai', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:azure-openai:gpt-4', {
          config: {
            ...minimumConfig,
            deploymentName: 'my-deployment',
          },
        }),
      ).toThrow('Azure OpenAI requires resourceName');
    });

    it('should require deploymentName for azure-openai', () => {
      expect(() =>
        createCloudflareGatewayProvider('cloudflare-gateway:azure-openai:gpt-4', {
          config: {
            ...minimumConfig,
            resourceName: 'my-resource',
          },
        }),
      ).toThrow('Azure OpenAI requires deploymentName');
    });

    it('should require API key for azure-openai', () => {
      // Clear the environment variable to ensure validation triggers
      const originalAzureKey = process.env.AZURE_OPENAI_API_KEY;
      mockProcessEnv({ AZURE_OPENAI_API_KEY: undefined });

      try {
        expect(() =>
          createCloudflareGatewayProvider('cloudflare-gateway:azure-openai:gpt-4', {
            config: {
              accountId: 'testAccountId',
              gatewayId: 'testGatewayId',
              resourceName: 'my-resource',
              deploymentName: 'my-deployment',
              // No apiKey provided
            },
          }),
        ).toThrow('Azure OpenAI API key is required');
      } finally {
        // Restore the environment variable
        if (originalAzureKey !== undefined) {
          mockProcessEnv({ AZURE_OPENAI_API_KEY: originalAzureKey });
        }
      }
    });

    it('should construct correct URL with resourceName and deploymentName', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', {
        config: {
          ...minimumConfig,
          resourceName: 'my-resource',
          deploymentName: 'my-deployment',
        },
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(
          'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/azure-openai/my-resource/my-deployment',
        ),
        expect.any(Object),
      );
    });

    it('should include api-version query parameter', async () => {
      const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', {
        config: {
          ...minimumConfig,
          resourceName: 'my-resource',
          deploymentName: 'my-deployment',
          apiVersion: '2024-06-01',
        },
      });

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('api-version=2024-06-01'),
        expect.any(Object),
      );
    });

    describe('credentials', () => {
      const azureConfig = {
        accountId: 'testAccountId',
        gatewayId: 'testGatewayId',
        resourceName: 'my-resource',
        deploymentName: 'my-deployment',
      };
      let restoreEnv: (() => void) | undefined;

      afterEach(() => {
        restoreEnv?.();
        restoreEnv = undefined;
      });

      it.each([
        ['OPENAI_API_KEY is set', 'sk-fake-openai-for-test', {}],
        ['OPENAI_API_KEY is unset', undefined, {}],
        ['the key is in config', 'sk-fake-openai-for-test', { apiKey: 'fake-azure-key-for-test' }],
      ])('sends only the Azure api-key header when %s', async (_label, openAiKey, keyConfig) => {
        restoreEnv = mockProcessEnv({
          OPENAI_API_KEY: openAiKey,
          AZURE_OPENAI_API_KEY: 'apiKey' in keyConfig ? undefined : 'fake-azure-key-for-test',
        });
        const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', {
          config: { ...azureConfig, ...keyConfig },
        });
        mockChatCompletion();

        await expect(provider.callApi('Test prompt')).resolves.toMatchObject({ output: 'Test' });

        const { url, headers } = getSentRequest();
        expect(url).toBe(
          'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/azure-openai/my-resource/my-deployment/chat/completions?api-version=2024-12-01-preview',
        );
        expect(headers['api-key']).toBe('fake-azure-key-for-test');
        expect(headers).not.toHaveProperty('authorization');
      });

      it('reads the Azure key from apiKeyEnvar', async () => {
        restoreEnv = mockProcessEnv({
          AZURE_OPENAI_API_KEY: 'fake-azure-key-for-test',
          FAKE_CUSTOM_AZURE_KEY: 'fake-custom-azure-key-for-test',
        });
        const config = { ...azureConfig, apiKeyEnvar: 'FAKE_CUSTOM_AZURE_KEY' };
        const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', { config });
        mockChatCompletion();

        await provider.callApi('Test prompt');

        expect(getSentRequest().headers['api-key']).toBe('fake-custom-azure-key-for-test');

        mockProcessEnv({ FAKE_CUSTOM_AZURE_KEY: undefined });
        expect(
          () => new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-4', { config }),
        ).toThrow('Set the FAKE_CUSTOM_AZURE_KEY environment variable');
      });
    });
  });

  describe('Workers AI Provider', () => {
    it('should construct correct URL with model in path', async () => {
      const provider = new CloudflareGatewayOpenAiProvider(
        'workers-ai',
        '@cf/meta/llama-3.1-8b-instruct',
        {
          config: minimumConfig,
        },
      );

      const responsePayload = createChatCompletion('Test');
      const mockResponse = {
        ...defaultMockResponse,
        text: vi.fn().mockResolvedValue(JSON.stringify(responsePayload)),
        ok: true,
      };
      mockFetch.mockResolvedValue(mockResponse);

      await provider.callApi('Test prompt');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(
          'https://gateway.ai.cloudflare.com/v1/testAccountId/testGatewayId/workers-ai/@cf/meta/llama-3.1-8b-instruct',
        ),
        expect.any(Object),
      );
    });

    it('should return correct id for workers-ai provider', () => {
      const provider = new CloudflareGatewayOpenAiProvider(
        'workers-ai',
        '@cf/meta/llama-3.1-8b-instruct',
        {
          config: minimumConfig,
        },
      );

      expect(provider.id()).toBe('cloudflare-gateway:workers-ai:@cf/meta/llama-3.1-8b-instruct');
    });
  });
});
