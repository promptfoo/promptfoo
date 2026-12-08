import { aroundEach, describe, expect, it } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { AzureEmbeddingProvider } from '../../../src/providers/azure/embedding';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const http = mockHttp('AZURE_');
aroundEach(withCompletedCache);

const config = {
  apiKey: 'secret',
  apiHost: 'embed.example',
  apiVersion: 'preview',
  headers: { 'x-tenant': 'qa' },
};
const provider = () => new AzureEmbeddingProvider('vector', { config });

describe('Azure embeddings', () => {
  it('sends the deployment and optional dimensions, reusing only a matching vector', async () => {
    const usage = { prompt_tokens: 7, total_tokens: 7 };
    http
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.1, 0.2] }], usage }))
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.9] }], usage }));
    const full = provider();
    const short = new AzureEmbeddingProvider('vector', { config: { ...config, dimensions: 1 } });

    expect(await full.callEmbeddingApi('sample')).toMatchObject({
      embedding: [0.1, 0.2],
      cached: false,
      tokenUsage: { prompt: 7, total: 7, numRequests: 1 },
    });
    expect(await short.callEmbeddingApi('sample')).toMatchObject({
      embedding: [0.9],
      cached: false,
    });
    expect(await full.callEmbeddingApi('sample')).toMatchObject({
      embedding: [0.1, 0.2],
      cached: true,
      tokenUsage: { cached: 7, total: 7, numRequests: 1 },
    });
    expect(await Promise.all(http.mock.calls.map(([req]) => req.json()))).toEqual([
      { model: 'vector', input: 'sample' },
      { model: 'vector', input: 'sample', dimensions: 1 },
    ]);
    const [req] = http.mock.calls[0];
    expect(req.url).toBe(
      'https://embed.example/openai/deployments/vector/embeddings?api-version=preview',
    );
    expect(req.method).toBe('POST');
    const headers = req.headers;
    expect(headers.get('api-key')).toBe('secret');
    expect(headers.get('x-tenant')).toBe('qa');
  });

  it.each([
    [{ bustCache: true }, false],
    [{ debug: true }, false],
    [{ bustCache: false, debug: true }, true],
  ] as const)('selects a stored or fresh vector for %j', async (settings, cached) => {
    http
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.1] }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.2] }] }));
    const p = provider();
    await p.callEmbeddingApi('sample');
    expect(
      await p.callEmbeddingApi('sample', {
        prompt: { raw: 'sample', label: 'test' },
        vars: {},
        ...settings,
      }),
    ).toMatchObject({ cached, embedding: cached ? [0.1] : [0.2] });
    expect(http).toHaveBeenCalledTimes(cached ? 1 : 2);
  });

  it.each([
    {
      name: 'with usage',
      missing: { data: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
      freshUsage: { prompt: 8, completion: 2, total: 10 },
      cachedUsage: { cached: 10, total: 10 },
    },
    { name: 'without usage', missing: { data: [{}] }, freshUsage: {}, cachedUsage: {} },
    {
      name: 'with an empty embedding',
      missing: { data: [{ embedding: [] }], usage: { prompt_tokens: 7, total_tokens: 7 } },
      freshUsage: { prompt: 7, total: 7 },
      cachedUsage: { cached: 7, total: 7 },
    },
    {
      name: 'with a string embedding',
      missing: { data: [{ embedding: 'invalid' }] },
      freshUsage: {},
      cachedUsage: {},
    },
  ])(
    'reports a missing vector $name and evicts the malformed reply on replay',
    async ({ missing, freshUsage, cachedUsage }) => {
      http
        .mockResolvedValueOnce(Response.json(missing))
        .mockResolvedValueOnce(Response.json(missing))
        .mockResolvedValueOnce(Response.json({ data: [{ embedding: [0.9] }] }));
      const error = expect.stringContaining('No embedding returned');
      const p = provider();
      expect(await p.callEmbeddingApi('sample')).toEqual({
        error,
        tokenUsage: { ...freshUsage, numRequests: 1 },
      });

      // Reissue the same HTTP exchange without the provider's vector validation
      // to populate the cache with a malformed success, as an older client could.
      const [request] = http.mock.calls[0];
      const stale = await fetchWithCache(
        request.url,
        {
          method: request.method,
          headers: request.headers,
          body: await request.text(),
        },
        5000,
      );
      expect(stale).toMatchObject({ data: missing, cached: false });
      expect(await p.callEmbeddingApi('sample')).toEqual({
        error,
        tokenUsage: { ...cachedUsage, numRequests: 1 },
      });
      expect(http).toHaveBeenCalledTimes(2);
      expect(await p.callEmbeddingApi('sample')).toMatchObject({ cached: false, embedding: [0.9] });
      expect(http).toHaveBeenCalledTimes(3);
    },
  );

  it('reports a failed HTTP exchange with zero tokens', async () => {
    http.mockResolvedValueOnce(new Response('broken gateway', { status: 400 }));
    expect(await provider().callEmbeddingApi('sample')).toMatchObject({
      error: expect.stringContaining('broken gateway'),
      tokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 1 },
    });
  });

  it('requires a host before dispatch', async () => {
    const p = new AzureEmbeddingProvider('vector', { config: { apiKey: 'key' } });
    await expect(p.callEmbeddingApi('sample')).rejects.toThrow('Azure API host must be set');
    expect(http).not.toHaveBeenCalled();
  });
});

it('reports the HTTP status and Azure error body when a request is rejected', async () => {
  const data = {
    error: { code: '401', message: 'Access denied due to invalid subscription key' },
  };
  http.mockResolvedValueOnce(Response.json(data, { status: 401, statusText: 'Unauthorized' }));
  expect(await provider().callEmbeddingApi('test text')).toEqual({
    error: `API error: 401 Unauthorized\n${JSON.stringify(data)}`,
    tokenUsage: { total: 0, prompt: 0, completion: 0, numRequests: 1 },
  });
});
