import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { disableCache, enableCache, fetchWithCache } from '../../../src/cache';
import logger from '../../../src/logger';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { createMockChatResponse } from '../mockProviderResponses';

vi.mock('../../../src/cache', async (original) => ({
  ...(await original()),
  fetchWithCache: vi.fn(),
}));

const mockFetchWithCache = vi.mocked(fetchWithCache);

describe('OpenAI reasoning effort', () => {
  beforeEach(() => {
    disableCache();
    vi.stubEnv('OPENAI_API_KEY', 'test-api-key');
  });

  afterEach(() => {
    enableCache();
    vi.unstubAllEnvs();
  });

  it('should handle reasoning_effort for reasoning models', async () => {
    const mockResponse = createMockChatResponse();
    mockFetchWithCache.mockResolvedValue(mockResponse);

    // Test O3 model with reasoning_effort
    const o3Provider = new OpenAiChatCompletionProvider('o3', {
      config: { reasoning_effort: 'high' },
    });
    await o3Provider.callApi('Test prompt');
    const o3Call = mockFetchWithCache.mock.calls[0] as [string, { body: string }];
    const o3Body = JSON.parse(o3Call[1].body);
    expect(o3Body.reasoning_effort).toBe('high');

    mockFetchWithCache.mockClear();
    const warn = vi.spyOn(logger, 'warn');
    onTestFinished(() => warn.mockRestore());
    const regularProvider = new OpenAiChatCompletionProvider('gpt-4.1', {
      config: { reasoning_effort: 'high' },
    });
    // A prompt override cannot redirect the provider's request.
    await regularProvider.callApi('Test prompt', {
      prompt: { raw: 'hello', label: 'test', config: { apiBaseUrl: 'http://127.0.0.1:8765/v1' } },
      vars: {},
    });
    const regularCall = mockFetchWithCache.mock.calls[0] as [string, { body: string }];
    const regularBody = JSON.parse(regularCall[1].body);
    expect(regularCall[0]).toBe('https://api.openai.com/v1/chat/completions');
    expect(regularBody.reasoning_effort).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring reasoning_effort'), {
      model: 'gpt-4.1',
    });
  });

  it.each(['none', 'low', 'medium', 'high', 'max'] as const)(
    'renders reasoning_effort=%s on a custom endpoint without changing other settings',
    async (effort) => {
      const provider = new OpenAiChatCompletionProvider('qwen3-14b-8k', {
        config: { apiBaseUrl: 'http://127.0.0.1:8765/v1', max_tokens: 512, temperature: 0.5 },
      });
      const { body } = await provider.getOpenAiBody('hello', {
        prompt: { raw: 'hello', label: 'test', config: { reasoning_effort: '{{ effort }}' } },
        vars: { effort },
      });
      expect(body).toMatchObject({ reasoning_effort: effort, max_tokens: 512, temperature: 0.5 });
    },
  );

  it('preserves explicit passthrough reasoning effort on custom endpoints', async () => {
    const provider = new OpenAiChatCompletionProvider('qwen3-14b-8k', {
      config: {
        apiBaseUrl: 'http://127.0.0.1:8765/v1',
        reasoning_effort: 'high',
        passthrough: { reasoning_effort: 'none' },
      },
    });
    const { body } = await provider.getOpenAiBody('hello');
    expect(body.reasoning_effort).toBe('none');
  });

  it.each([
    'https://westus.privatelink.api.openai.com/v1',
    'https://privatelink.enterprise.unified-1.api.openai.com/v1',
    'https://api.openai.com./v1',
    'https://westus.privatelink.api.openai.com./v1',
  ])(
    'does not forward reasoning_effort for gpt-4.1 on first-party endpoint %s',
    async (apiBaseUrl) => {
      const warn = vi.spyOn(logger, 'warn');
      onTestFinished(() => warn.mockRestore());
      const provider = new OpenAiChatCompletionProvider('gpt-4.1', {
        config: { apiBaseUrl, reasoning_effort: 'high' },
      });
      const { body } = await provider.getOpenAiBody('hello');
      expect(body.reasoning_effort).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring reasoning_effort'), {
        model: 'gpt-4.1',
      });
    },
  );
});
