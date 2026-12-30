import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getGoogleVertexEmbeddingProvider,
  getGoogleVertexProviders,
  VertexEmbeddingProvider,
} from '../../../src/providers/google/vertex';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import type { JSONClient } from 'google-auth-library/build/src/auth/googleauth';

const embedding = [0.1, 0.2];
const prediction = {
  predictions: [{ embeddings: { values: embedding, statistics: { token_count: 4 } } }],
};
const content = { embedding: { values: embedding } };

function attachSdk(provider: VertexEmbeddingProvider, data: unknown) {
  const adapter = vi.fn().mockResolvedValue({ data, status: 200, headers: new Headers() });
  const client = new OAuth2Client({ transporterOptions: { adapter } });
  client.setCredentials({ access_token: 'test-token', expiry_date: Date.now() + 3_600_000 });
  vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue(client as unknown as JSONClient);
  return { client, adapter };
}

beforeEach(() =>
  mockProcessEnv(
    {
      VERTEX_PROJECT_ID: 'test-project',
      REQUEST_TIMEOUT_MS: '5000',
    },
    { clearPrefixes: ['VERTEX_', 'GOOGLE_'] },
  ),
);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Vertex embeddings request contracts', () => {
  it('passes task, title, dimensions and truncation to text prediction models', async () => {
    const provider = new VertexEmbeddingProvider('gemini-embedding-001', {
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        title: 'Manual',
        outputDimensionality: 768,
        autoTruncate: true,
      },
    });
    const { adapter } = attachSdk(provider, prediction);
    expect(await provider.callEmbeddingApi('document text')).toEqual({
      embedding: [0.1, 0.2],
      tokenUsage: { total: 4, numRequests: 1 },
    });
    const request = adapter.mock.calls[0][0];
    expect(String(request.url)).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/gemini-embedding-001:predict',
    );
    expect(request.method).toBe('POST');
    expect(JSON.parse(request.body)).toEqual({
      instances: [{ content: 'document text', task_type: 'RETRIEVAL_DOCUMENT', title: 'Manual' }],
      parameters: { autoTruncate: true, outputDimensionality: 768 },
    });
  });

  it.each(['gemini-embedding-2', 'gemini-embedding-2-preview'])(
    'uses embedContent and usage metadata for %s',
    async (model) => {
      const provider = new VertexEmbeddingProvider(model, {
        config: { outputDimensionality: 768 },
      });
      const { adapter } = attachSdk(provider, {
        ...content,
        usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 },
      });
      const controller = new AbortController();
      expect(
        await provider.callEmbeddingApi('task: search result | query: text', undefined, {
          abortSignal: controller.signal,
        }),
      ).toEqual({
        embedding,
        tokenUsage: { total: 3, prompt: 3, numRequests: 1 },
        cost: expect.closeTo(0.0000006, 12),
      });
      expect(adapter).toHaveBeenCalledOnce();
      const request = adapter.mock.calls[0][0];
      expect(request.headers.get('authorization')).toBe('Bearer test-token');
      expect(String(request.url)).toBe(
        `https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/${model}:embedContent`,
      );
      expect(JSON.parse(request.body)).toEqual({
        content: { parts: [{ text: 'task: search result | query: text' }] },
        embedContentConfig: { outputDimensionality: 768 },
      });
    },
  );

  it('bills prompt tokens when a scoped EU endpoint reports a different total', async () => {
    const provider = new VertexEmbeddingProvider('gemini-embedding-2', {
      env: { GOOGLE_CLOUD_LOCATION: 'eu' },
    });
    const { adapter } = attachSdk(provider, {
      ...content,
      usageMetadata: { promptTokenCount: 1000, totalTokenCount: 9000 },
    });
    expect(await provider.callEmbeddingApi('text')).toEqual({
      embedding,
      tokenUsage: { prompt: 1000, total: 9000, numRequests: 1 },
      cost: expect.closeTo(0.0002, 12),
    });
    const request = adapter.mock.calls[0][0];
    expect(String(request.url)).toContain(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/test-project/locations/eu/',
    );
    expect(JSON.parse(request.body)).toEqual({ content: { parts: [{ text: 'text' }] } });
  });

  const promptOnly = { promptTokenCount: 1000 };
  it.each([
    [promptOnly, {}, 1000, 0.0002],
    [{ promptTokenCount: 0 }, {}, 0, 0],
    [{ totalTokenCount: 1000 }, {}, 1000, undefined],
    [undefined, {}, undefined, undefined],
    [promptOnly, { inputCost: 0.000001 }, 1000, 0.001],
    [promptOnly, { cost: 0.000002 }, 1000, 0.002],
    [promptOnly, { inputCost: 0 }, 1000, 0],
  ] as const)(
    'reports usage and cost for %j with overrides %j',
    async (usageMetadata, config, total, cost) => {
      const provider = new VertexEmbeddingProvider('gemini-embedding-2', { config });
      attachSdk(provider, { ...content, usageMetadata });
      const result = await provider.callEmbeddingApi('text');
      expect(result.tokenUsage?.total).toBe(total);
      expect(result.cost).toEqual(cost === undefined ? undefined : expect.closeTo(cost, 12));
    },
  );

  it.each([{ taskType: 'RETRIEVAL_QUERY' }, { title: 'Title' }, { autoTruncate: false }])(
    'rejects unsupported Embedding 2 config before authentication: %j',
    async (config) => {
      const provider = new VertexEmbeddingProvider('gemini-embedding-2', { config });
      attachSdk(provider, {});
      await expect(provider.callEmbeddingApi('text')).rejects.toThrow('does not support');
      expect(provider.getClientWithCredentials).not.toHaveBeenCalled();
    },
  );

  it.each([
    {},
    { embedding: { values: [] } },
    { embedding: { values: [null] } },
    { embedding: { values: 'bad' } },
  ])('rejects missing or invalid vectors: %j', async (data) => {
    const provider = new VertexEmbeddingProvider('gemini-embedding-2');
    attachSdk(provider, data);
    await expect(provider.callEmbeddingApi('text')).rejects.toThrow('No valid embeddings');
  });

  it('preserves API failures and cancellation', async () => {
    const provider = new VertexEmbeddingProvider('gemini-embedding-2');
    const { adapter } = attachSdk(provider, {});
    adapter.mockRejectedValue(new Error('permission denied'));
    await expect(provider.callEmbeddingApi('text')).rejects.toThrow('permission denied');
    const controller = new AbortController();
    controller.abort(new Error('evaluation cancelled'));
    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: controller.signal }),
    ).rejects.toThrow('evaluation cancelled');
    expect(adapter).toHaveBeenCalledOnce();
  });

  it('routes default embeddings to each scoped project and location after creating both providers', async () => {
    mockProcessEnv({ VERTEX_REGION: 'us-central1' });
    const eu = getGoogleVertexProviders({
      GOOGLE_CLOUD_LOCATION: 'eu',
      GOOGLE_CLOUD_PROJECT: 'tenant-eu',
    }).embeddingProvider;
    const us = getGoogleVertexEmbeddingProvider({
      VERTEX_REGION: 'us',
      VERTEX_PROJECT_ID: 'tenant-us',
    });
    for (const [provider, location] of [
      [eu, 'eu'],
      [us, 'us'],
    ] as const) {
      const { adapter } = attachSdk(provider, prediction);
      expect(provider.id()).toBe('vertex:gemini-embedding-001');
      expect((await provider.callEmbeddingApi('text')).embedding).toEqual(embedding);
      expect(String(adapter.mock.calls[0][0].url)).toBe(
        `https://aiplatform.${location}.rep.googleapis.com/v1/projects/tenant-${location}/locations/${location}/publishers/google/models/gemini-embedding-001:predict`,
      );
    }
  });

  it.each(['gemini-embedding-001', 'gemini-embedding-2'])(
    'sends %s to the explicit host and location ahead of scoped settings',
    async (model) => {
      const provider = new VertexEmbeddingProvider(model, {
        config: { region: 'us', apiHost: 'custom.example.com/' },
        env: { VERTEX_REGION: 'eu', VERTEX_API_HOST: 'scoped.example.com' },
      });
      const { adapter } = attachSdk(
        provider,
        model === 'gemini-embedding-2' ? content : prediction,
      );
      await provider.callEmbeddingApi('text');
      expect(String(adapter.mock.calls[0][0].url)).toContain(
        'https://custom.example.com/v1/projects/test-project/locations/us/',
      );
    },
  );
});

describe('Vertex embedding SDK cancellation', () => {
  function createSdkProvider(model = 'gemini-embedding-2') {
    const provider = new VertexEmbeddingProvider(model);
    return {
      provider,
      ...attachSdk(provider, model === 'gemini-embedding-2' ? content : prediction),
    };
  }

  it.each([
    ['gemini-embedding-2', 'credential lookup'],
    ['gemini-embedding-001', 'project lookup'],
    ['gemini-embedding-2', 'OAuth refresh'],
  ])('stops waiting for %s during %s without late dispatch', async (model, phase) => {
    vi.useFakeTimers();
    const { provider, client, adapter } = createSdkProvider(model);
    const controller = new AbortController();
    const reason = new Error('evaluation cancelled');
    const { promise: started, resolve: entered } = createDeferred<void>();
    const { promise: gate, resolve: release } = createDeferred<void>();
    const waitForAuth = async () => {
      entered();
      await gate;
    };
    if (phase === 'credential lookup') {
      vi.mocked(provider.getClientWithCredentials).mockImplementationOnce(async () => {
        await waitForAuth();
        return client as unknown as JSONClient;
      });
    } else if (phase === 'project lookup') {
      vi.spyOn(provider, 'getProjectId').mockImplementationOnce(async () => {
        await waitForAuth();
        return 'test-project';
      });
    } else {
      client.setCredentials({ access_token: 'expired-token', expiry_date: Date.now() - 1 });
      client.refreshHandler = async () => {
        await waitForAuth();
        return { access_token: 'refreshed-token', expiry_date: Date.now() + 3_600_000 };
      };
    }

    const rejected = vi.fn();
    const pending = provider
      .callEmbeddingApi('text', undefined, { abortSignal: controller.signal })
      .catch(rejected);
    try {
      await started;
      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(reason);
      expect(adapter).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, 1000])('preserves SDK timeout %s before the fallback', async (timeout) => {
    const { provider, client, adapter } = createSdkProvider();
    client.transporter.defaults.timeout = timeout;

    await provider.callEmbeddingApi('text');

    expect(adapter.mock.calls[0][0].timeout).toBe(timeout ?? 5000);
    expect(client.transporter.defaults.timeout).toBe(timeout);
  });

  it('keeps cancellation isolated between requests sharing an OAuth client', async () => {
    const { provider, client, adapter } = createSdkProvider();
    const cancelled = new AbortController();
    const active = new AbortController();
    const reason = new Error('only one evaluation cancelled');
    const { promise: started, resolve: entered } = createDeferred<void>();
    const { promise: gate, resolve: release } = createDeferred<void>();
    let refreshes = 0;
    client.setCredentials({ access_token: 'expired-token', expiry_date: Date.now() - 1 });
    client.refreshHandler = async () => {
      if (++refreshes === 2) {
        entered();
      }
      await gate;
      return { access_token: 'refreshed-token', expiry_date: Date.now() + 3_600_000 };
    };
    const first = provider.callEmbeddingApi('cancelled', undefined, {
      abortSignal: cancelled.signal,
    });
    const second = provider.callEmbeddingApi('active', undefined, { abortSignal: active.signal });
    const settled = Promise.allSettled([first, second]);
    await started;
    cancelled.abort(reason);
    release();
    const results = await settled;

    expect(results[0]).toEqual({ status: 'rejected', reason });
    expect(results[1].status).toBe('fulfilled');
    expect(adapter).toHaveBeenCalledOnce();
    expect(adapter.mock.calls[0][0].data.content.parts[0].text).toBe('active');
    expect(client.transporter.defaults.adapter).toBe(adapter);
  });

  it.each(['caller', 'timeout'])(
    'preserves %s cancellation after a timed-out SDK retry backoff',
    async (source) => {
      vi.useFakeTimers();
      const { provider, client } = createSdkProvider();
      const caller = new AbortController();
      const firstDeadline = new AbortController();
      const retryDeadline = new AbortController();
      const reason = new Error(`${source} cancelled`);
      vi.spyOn(AbortSignal, 'timeout')
        .mockReturnValueOnce(firstDeadline.signal)
        .mockReturnValueOnce(retryDeadline.signal);
      const { promise: started, resolve: entered } = createDeferred<void>();
      let retrySignal: AbortSignal | undefined;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockImplementationOnce(
          async (_url, options) =>
            new Promise((_resolve, reject) => {
              retrySignal = options?.signal ?? undefined;
              retrySignal?.addEventListener('abort', () => reject(retrySignal!.reason), {
                once: true,
              });
              entered();
            }),
        );
      delete client.transporter.defaults.adapter;
      client.transporter.defaults.fetchImplementation = fetchMock;
      client.transporter.defaults.retryConfig = {
        retry: 1,
        httpMethodsToRetry: ['POST'],
        retryBackoff: async () => {
          firstDeadline.abort(new DOMException('attempt timed out', 'TimeoutError'));
        },
      };

      const pending = provider.callEmbeddingApi('text', undefined, {
        abortSignal: caller.signal,
      });
      const rejected = expect(pending).rejects.toThrow(reason.message);
      try {
        await started;
        (source === 'caller' ? caller : retryDeadline).abort(reason);
        await rejected;
        expect(retrySignal?.aborted).toBe(true);
        expect(retrySignal?.reason).toBe(reason);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(caller.signal.aborted).toBe(source === 'caller');
      } finally {
        retryDeadline.abort(reason);
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it.each(['caller', 'timeout'])('preserves %s cancellation after dispatch', async (source) => {
    const { provider, adapter } = createSdkProvider();
    const caller = new AbortController();
    const deadline = new AbortController();
    const reason = new Error(`${source} cancelled`);
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const { promise: started, resolve: entered } = createDeferred<void>();
    adapter.mockImplementation(
      async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          entered();
        }),
    );
    const pending = provider.callEmbeddingApi('text', undefined, { abortSignal: caller.signal });
    const rejected = expect(pending).rejects.toThrow(reason.message);
    await started;
    (source === 'caller' ? caller : deadline).abort(reason);
    await rejected;

    expect(adapter).toHaveBeenCalledOnce();
    expect(adapter.mock.calls[0][0].signal.reason).toBe(reason);
    expect(AbortSignal.timeout).toHaveBeenCalledWith(5000);
    expect(caller.signal.aborted).toBe(source === 'caller');
  });
});
