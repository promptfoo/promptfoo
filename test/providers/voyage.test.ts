import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { VoyageEmbeddingProvider } from '../../src/providers/voyage';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const http = mockHttp('VOYAGE_');
const embedding = [0.1, 0.2, 0.3];
const response = { data: [{ embedding }], usage: { total_tokens: 3 } };
const suiteEnv = {
  VOYAGE_API_KEY: 'suite-key',
  VOYAGE_API_BASE_URL: 'https://suite.example/v1',
  CUSTOM_VOYAGE_KEY: 'suite-custom',
};
const providerEnv = {
  VOYAGE_API_KEY: 'provider-key',
  VOYAGE_API_BASE_URL: 'https://provider.example/v1',
  CUSTOM_VOYAGE_KEY: 'provider-custom',
};
const nativeEnv = { VOYAGE_API_KEY: 'provider-default' };
const named = { apiKeyEnvar: 'CUSTOM_VOYAGE_KEY' };
const options = { input_type: 'query', truncation: false, output_dimension: 256 };
const explicit = {
  ...options,
  ...named,
  apiKey: 'config-key',
  apiBaseUrl: 'https://config.example/v1',
  headers: { 'X-Request-Namespace': 'voyage-fixture' },
};

describe('Voyage embeddings', () => {
  aroundEach(withCompletedCache);
  beforeEach(() => {
    vi.stubEnv('CUSTOM_VOYAGE_KEY', 'ambient-custom');
    return () => vi.unstubAllEnvs();
  });

  it.each([
    { config: explicit, env: providerEnv, host: 'config.example', key: 'config-key' },
    { env: providerEnv, host: 'provider.example', key: 'provider-key' },
    { host: 'suite.example', key: 'suite-key' },
    { config: named, env: providerEnv, host: 'provider.example', key: 'provider-custom' },
    { config: named, env: nativeEnv, host: 'suite.example', key: 'suite-custom' },
    {
      config: named,
      env: nativeEnv,
      suite: { VOYAGE_API_KEY: 'suite-default' },
      host: 'api.voyageai.com',
      key: 'ambient-custom',
    },
  ])('uses $key and its endpoint', async ({ config, env, host, key, suite }) => {
    http.mockResolvedValueOnce(Response.json(response));
    const provider = await loadApiProvider('voyage:voyage-4-large', {
      options: { config, env },
      env: suite ?? suiteEnv,
    });
    expect((await provider.callEmbeddingApi!('input')).embedding).toEqual(embedding);
    expect(http).toHaveBeenCalledOnce();
    const request = http.mock.lastCall![0];
    expect(request.url).toBe('https://' + host + '/v1/embeddings');
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(request.headers.get('authorization')).toBe('Bearer ' + key);
    expect(request.headers.get('x-request-namespace')).toBe(
      config === explicit ? 'voyage-fixture' : null,
    );
    expect(await request.json()).toEqual({
      input: ['input'],
      model: 'voyage-4-large',
      ...(config === explicit ? options : {}),
    });
  });

  it('does not send a request when the named credential is explicitly masked', async () => {
    const provider = await loadApiProvider('voyage:voyage-4-large', {
      options: { config: named, env: { ...providerEnv, CUSTOM_VOYAGE_KEY: '' } },
      env: suiteEnv,
    });
    await expect(provider.callEmbeddingApi!('masked key fixture')).rejects.toThrow(
      'Voyage API key must be set for similarity comparison',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('reports usage and latency from a cached embedding', async () => {
    using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    http.mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.now() + 42);
      return Response.json(response);
    });
    const provider = new VoyageEmbeddingProvider('voyage-2', {}, { VOYAGE_API_KEY: 'test-key' });
    const receipt = { embedding, latencyMs: 42, tokenUsage: { total: 3 } };
    const fresh = await provider.callEmbeddingApi('hello');
    expect(fresh).toMatchObject({ ...receipt, cached: false });
    expect(fresh.tokenUsage?.numRequests).toBe(1);
    expect(await provider.callEmbeddingApi('hello')).toMatchObject({ ...receipt, cached: true });
    expect(http).toHaveBeenCalledOnce();
  });

  it.each([
    [400, 'Bad Request', 'Invalid model', 'Voyage API error: 400 Bad Request\nInvalid model'],
    [
      500,
      'Internal Server Error',
      'Backend offline',
      'Voyage API error: 500 Internal Server Error\nBackend offline',
    ],
    [429, 'Too Many Requests', 'Too many requests', /rate limit exceeded.*429/i],
  ] as const)('surfaces a descriptive %s error', async (status, statusText, message, expected) => {
    http.mockResolvedValueOnce(Response.json({ error: { message } }, { status, statusText }));
    const provider = new VoyageEmbeddingProvider('voyage-2', { apiKey: 'test-key' });
    await expect(
      withFetchRetryContext(0, () => provider.callEmbeddingApi('hello')),
    ).rejects.toThrow(expected);
    expect(http).toHaveBeenCalledOnce();
  });
});
