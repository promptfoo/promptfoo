const { createErrorFirstLoggerModule } = await vi.hoisted(
  async () => import('../factories/logger'),
);

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import logger from '../../src/logger';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { createApiKeyOptions } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { createMockChatResponse, createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    fetchWithCache: vi.fn(),
  };
});
vi.mock('../../src/logger', () => createErrorFirstLoggerModule());

describe('AI21ChatCompletionProvider', () => {
  it.each(['transport', 'API'])('preserves a concurrent %s error', async (source) => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async () => {
      controller.abort();
      if (source === 'transport') {
        throw new SyntaxError('Invalid response');
      }
      return createMockFetchResponse({ error: 'Invalid response' }, { status: 503 });
    });
    const provider = new AI21ChatCompletionProvider('jamba-mini', { config: { apiKey: 'test' } });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Invalid response') });
  });

  it.each(['before', 'during', 'late'])('rejects cancellation %s transport', async (stage) => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async (_url, options) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('stop AI21'));
      if (stage === 'during') {
        throw controller.signal.reason;
      }
      return createMockFetchResponse({ choices: [{ message: { content: 'late response' } }] });
    });
    if (stage === 'before') {
      controller.abort(new Error('stop AI21'));
    }
    const provider = new AI21ChatCompletionProvider('jamba-mini', {
      config: { apiKey: 'fixture-key' },
    });
    await expect(
      provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop AI21' });
    expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });

  let restoreEnv: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    restoreEnv = mockProcessEnv({ AI21_API_KEY: undefined });
  });

  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it('should construct with valid model name', () => {
    const provider = new AI21ChatCompletionProvider('jamba-mini');
    expect(provider.modelName).toBe('jamba-mini');
  });

  it('should warn when constructing with unknown model', () => {
    const mockWarn = vi.spyOn(logger, 'warn').mockImplementation(function () {});
    new AI21ChatCompletionProvider('unknown-model');
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('unknown-model'));
    mockWarn.mockRestore();
  });

  it('should get API key from config', () => {
    const provider = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());
    expect(provider.getApiKey()).toBe('test-key');
  });

  it('should get API key from environment variable', () => {
    const restoreApiKey = mockProcessEnv({ AI21_API_KEY: 'env-key' });
    try {
      const provider = new AI21ChatCompletionProvider('jamba-mini');
      expect(provider.getApiKey()).toBe('env-key');
    } finally {
      restoreApiKey();
    }
  });

  it('should get API URL from config', () => {
    const provider = new AI21ChatCompletionProvider('jamba-mini', {
      config: { apiBaseUrl: 'https://custom-api.ai21.com' },
    });
    expect(provider.getApiUrl()).toBe('https://custom-api.ai21.com');
  });

  it('should get default API URL when not configured', () => {
    const provider = new AI21ChatCompletionProvider('jamba-mini');
    expect(provider.getApiUrl()).toBe('https://api.ai21.com/studio/v1');
  });

  it('should throw error when API key is not set', async () => {
    const provider = new AI21ChatCompletionProvider('jamba-mini');
    await expect(provider.callApi('test prompt')).rejects.toThrow('AI21 API key is not set');
  });

  it.each(['test response', ''])('returns completion %j with usage and cost', async (content) => {
    vi.mocked(fetchWithCache).mockResolvedValue(createMockChatResponse(content));
    const provider = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());

    const result = await provider.callApi('test prompt');
    expect(result).toMatchObject({
      output: content,
      cached: false,
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });
    expect(result.error).toBeUndefined();
    expect(result.cost).toBeGreaterThan(0);
  });

  it('should preserve explicit zero for top_p', async () => {
    const mockResponse = createMockChatResponse('test response');

    vi.mocked(fetchWithCache).mockResolvedValue(mockResponse);

    const provider = new AI21ChatCompletionProvider('jamba-mini', {
      config: { apiKey: 'test-key', top_p: 0 },
    });

    await provider.callApi('test prompt');

    const callArgs = vi.mocked(fetchWithCache).mock.calls[0]!;
    const body = JSON.parse((callArgs[1] as RequestInit).body as string);
    expect(body.top_p).toBe(0);
  });

  it('should handle API error response', async () => {
    const mockResponse = createMockFetchResponse(
      {
        error: 'API error message',
      },
      { status: 400, statusText: 'Bad Request' },
    );

    vi.mocked(fetchWithCache).mockResolvedValue(mockResponse);

    const provider = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());

    const result = await provider.callApi('test prompt');
    expect(result.error).toBe('API call error: API error message');
  });

  it.each([
    null,
    { choices: [] },
    { choices: [{ message: {} }] },
    { choices: [{ message: { content: null } }] },
    { choices: [{ message: { content: 0 } }] },
    { choices: [{ message: { content: false } }] },
    { choices: [{ message: { content: { text: 'invalid' } } }] },
  ])('rejects malformed response %j', async (data) => {
    vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse(data));
    const provider = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());

    const result = await provider.callApi('test prompt');
    expect(result.error).toContain('Malformed response data');
    expect(result.output).toBeUndefined();
  });

  it('should handle network errors', async () => {
    vi.mocked(fetchWithCache).mockRejectedValue(new Error('Network error'));

    const provider = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());

    const result = await provider.callApi('test prompt');
    expect(result.error).toBe('API call error: Error: Network error');
  });

  it('should preserve an explicit max_tokens value of 0', async () => {
    const mockResponse = createMockChatResponse('test response');

    vi.mocked(fetchWithCache).mockResolvedValue(mockResponse);

    const provider = new AI21ChatCompletionProvider('jamba-mini', {
      config: { apiKey: 'test-key', max_tokens: 0 },
    });

    await provider.callApi('test prompt');

    expect(vi.mocked(fetchWithCache)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"max_tokens":0'),
      }),
      expect.any(Number),
      'json',
      undefined,
    );
  });

  it('invokes fetchWithCache once per call site even for duplicate provider configs', async () => {
    const mockResponse = createMockChatResponse('test response');

    vi.mocked(fetchWithCache).mockResolvedValue(mockResponse);

    const provider1 = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());
    const provider2 = new AI21ChatCompletionProvider('jamba-mini', createApiKeyOptions());

    await Promise.all([provider1.callApi('test prompt'), provider2.callApi('test prompt')]);

    // Each provider call delegates to fetchWithCache; the cache layer itself
    // is responsible for collapsing identical requests, not the provider.
    expect(vi.mocked(fetchWithCache)).toHaveBeenCalledTimes(2);
  });
});

it('keeps mutable prices independent across model aliases', () => {
  const costs = AI21ChatCompletionProvider.AI21_CHAT_MODELS.map(({ cost }) => cost);
  expect(new Set(costs).size).toBe(costs.length);
});
