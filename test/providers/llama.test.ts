import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { LlamaProvider } from '../../src/providers/llama';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from './mockHttp';
import { createMockFetchResponse } from './mockProviderResponses';
import { withCompletedCache } from './openai/shared';

const http = mockHttp('LLAMA_');
aroundEach(withCompletedCache);

it('sends native sampling options to llama.cpp and replays the completion', async () => {
  http.mockResolvedValueOnce(Response.json({ content: 'answer' }));
  const config = {
    temperature: 0.7,
    mirostat: 2,
    logit_bias: [
      [15043, false],
      ['hello', -0.5],
    ],
  };
  const provider = await loadApiProvider('llama:model:quantized', { options: { config } });
  expect(provider.id()).toBe('llama:model:quantized');
  const fresh = await provider.callApi('prompt');
  expect(fresh).toMatchObject({ output: 'answer', cached: false });
  expect(fresh.latencyMs).toBeGreaterThanOrEqual(0);
  expect(await provider.callApi('prompt')).toMatchObject({
    output: 'answer',
    cached: true,
    latencyMs: fresh.latencyMs,
  });
  expect(http).toHaveBeenCalledOnce();
  const [req] = http.mock.calls[0];
  expect(req.url).toBe('http://localhost:8080/completion');
  expect(req.method).toBe('POST');
  expect(req.headers.get('content-type')).toBe('application/json');
  expect(await req.json()).toEqual({ prompt: 'prompt', n_predict: 512, ...config });
});

it.each([0, -1, 128])('preserves n_predict=%i in the native request', async (n_predict) => {
  http.mockResolvedValueOnce(Response.json({ content: '' }));
  const provider = await loadApiProvider('llama', {
    options: { id: 'custom', config: { n_predict } },
  });
  expect(provider.id()).toBe('custom');
  expect((await provider.callApi('prompt')).output).toBe('');
  expect((await http.mock.lastCall![0].json()).n_predict).toBe(n_predict);
});

it('reports transport failures', async () => {
  http.mockRejectedValueOnce(new Error('unreachable'));
  const result = await withFetchRetryContext(0, () => new LlamaProvider('model').callApi('prompt'));
  expect(result.error).toContain('unreachable');
});

it('reports a null completion as an error', async () => {
  http.mockResolvedValueOnce(Response.json(null));
  const result = await new LlamaProvider('model').callApi('prompt');
  expect(result.error).toMatch(/response|content/i);
  expect(result.output).toBeUndefined();
});

describe('completion response handling', () => {
  const modelName = 'testModel';
  const prompt = 'test prompt';
  const config = { temperature: 0.7 };
  const response = { data: { content: 'test response' } };

  beforeEach(() => {
    const fetch = vi.spyOn(cache, 'fetchWithCache');
    return () => fetch.mockRestore();
  });

  it('should return the correct response on success', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...createMockFetchResponse(response.data, { cached: true }),
      latencyMs: 42,
    });

    const provider = new LlamaProvider(modelName, { config });
    const result = await provider.callApi(prompt);
    expect(result).toEqual({
      output: response.data.content,
      cached: true,
      latencyMs: 42,
    });
  });

  it.each([
    [
      400,
      'Bad Request',
      { error: { message: 'context size exceeded' } },
      '400 Bad Request: context size exceeded',
    ],
    [401, 'Unauthorized', { error: 'invalid API key' }, '401 Unauthorized: invalid API key'],
    [403, 'Forbidden', { message: 'access denied' }, '403 Forbidden: access denied'],
    [503, '', { content: 'partial output', prompt: 'original prompt' }, '503'],
    [
      200,
      'OK',
      { content: 'partial output', error: { message: 'generation failed' } },
      '200 OK: generation failed',
    ],
  ])('returns the server error for %i %s', async (status, statusText, data, expected) => {
    const deleteFromCache = vi.fn().mockResolvedValue(undefined);
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...createMockFetchResponse(data, { status, statusText }),
      deleteFromCache,
    });

    expect(await new LlamaProvider(modelName).callApi(prompt)).toEqual({
      error: `API response error: ${expected}`,
      cached: false,
    });
    expect(deleteFromCache).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it.each([null, {}, { content: 0 }])('evicts a malformed completion %j', async (data) => {
    const deleteFromCache = vi.fn().mockResolvedValue(undefined);
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...createMockFetchResponse(data),
      deleteFromCache,
    });

    expect(await new LlamaProvider(modelName).callApi(prompt)).toEqual({
      error: 'API response error: expected a string in the content field',
      cached: false,
    });
    expect(deleteFromCache).toHaveBeenCalledOnce();
  });

  it.each([
    [{}, 'API response error: expected a string in the content field'],
    [{ error: 'generation failed' }, 'API response error: 200 OK: generation failed'],
  ])('retains cache provenance for a malformed cached completion %j', async (data, error) => {
    const deleteFromCache = vi.fn().mockResolvedValue(undefined);
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...createMockFetchResponse(data, { cached: true }),
      latencyMs: 42,
      deleteFromCache,
    });

    expect(await new LlamaProvider(modelName).callApi(prompt)).toEqual({
      error,
      cached: true,
      latencyMs: 42,
    });
    expect(deleteFromCache).toHaveBeenCalledOnce();
  });

  it('preserves the completion error if cache eviction fails', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...createMockFetchResponse({ error: 'generation failed' }),
      deleteFromCache: vi.fn().mockRejectedValue(new Error('cache unavailable')),
    });

    expect(await new LlamaProvider(modelName).callApi(prompt)).toEqual({
      error: 'API response error: 200 OK: generation failed',
      cached: false,
    });
  });
});
