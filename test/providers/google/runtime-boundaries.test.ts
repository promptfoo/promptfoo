import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { loadApiProvider } from '../../../src/providers';
import { mockGoogleMedia, serviceAccount } from './mediaFixtures';

const model = 'gemini-3.5-flash-lite';
const gateway = 'vertex-gateway.example.test';
const tierHeader = 'X-Vertex-AI-LLM-Shared-Request-Type';
type Transport = 'OAuth' | 'Express';

function modelResponse(
  text: string,
  trafficType?: string,
  headers?: Record<string, string>,
  serviceTier?: string,
) {
  return Response.json(
    {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: {
        promptTokenCount: 1_000,
        candidatesTokenCount: 100,
        trafficType,
        serviceTier,
      },
    },
    { headers },
  );
}

describe('Google public request boundaries', () => {
  const { http } = mockGoogleMedia();
  const account = serviceAccount('reader');

  beforeEach(() => {
    const previousConfig = cliState.config;
    cliState.config = undefined;
    http.mockImplementation(async ({ headers }) =>
      modelResponse(headers.get('X-Tenant-Id') ?? headers.get(tierHeader) ?? 'response'),
    );
    return () => {
      cliState.config = previousConfig;
    };
  });

  function loadVertex(transport: Transport, config: Record<string, unknown> = {}) {
    return loadApiProvider(`vertex:${model}`, {
      options: {
        config: {
          region: 'global',
          projectId: 'configured-project',
          ...(transport === 'Express'
            ? { expressMode: true, apiKey: 'test-api-key' }
            : { expressMode: false, credentials: account }),
          ...config,
        },
      },
    });
  }

  async function expectVertexRequest(
    transport: Transport,
    expectedTier: string | null,
    host = 'aiplatform.googleapis.com',
  ) {
    const [request] = http.mock.lastCall!;
    const suffix = transport === 'OAuth' ? 'projects/configured-project/locations/global/' : '';
    expect(request.url).toBe(
      `https://${host}/v1/${suffix}publishers/google/models/${model}:generateContent`,
    );
    const { headers } = request;
    expect(request.method).toBe('POST');
    expect(headers.has('X-Vertex-AI-LLM-Request-Type')).toBe(false);
    expect(headers.get(tierHeader)).toBe(expectedTier);
    expect(headers.get('Authorization')).toBe(
      transport === 'OAuth' ? 'Bearer reader@fixture.invalid' : null,
    );
    expect(headers.get('x-goog-api-key')).toBe(transport === 'Express' ? 'test-api-key' : null);
    const body = await request.json();
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'same prompt' }] }]);
    expect(body).not.toHaveProperty('service_tier');
    expect(body).not.toHaveProperty('serviceTier');
    return { headers, body };
  }

  it.each<Transport>(['OAuth', 'Express'])(
    'bypasses the response cache for provider-owned routing headers over %s',
    async (transport) => {
      await withCacheEnabled(true, async () => {
        const cache = await getCache();
        const cacheGet = vi.spyOn(cache, 'get');
        const cacheSet = vi.spyOn(cache, 'set');
        const loadTenant = (tenant: string) =>
          loadVertex(transport, {
            service_tier: 'priority',
            apiHost: gateway,
            headers: { 'X-Tenant-Id': tenant },
          });
        const first = await loadTenant('tenant-a');
        const second = await loadTenant('tenant-b');

        const a = await first.callApi('same prompt');
        await expectVertexRequest(transport, 'priority', gateway);
        const b = await second.callApi('same prompt');
        await expectVertexRequest(transport, 'priority', gateway);
        const repeated = await second.callApi('same prompt');

        expect([a.output, b.output, repeated.output]).toEqual(['tenant-a', 'tenant-b', 'tenant-b']);
        expect([a.cached, b.cached, repeated.cached]).toEqual([false, false, false]);
        expect(http).toHaveBeenCalledTimes(3);
        expect(cacheGet).not.toHaveBeenCalled();
        expect(cacheSet).not.toHaveBeenCalled();
      });
    },
  );

  it.each<Transport>(['OAuth', 'Express'])(
    'isolates tiers and only caches identifiable credentials over %s',
    async (transport) => {
      await withCacheEnabled(true, async () => {
        const cache = await getCache();
        const cacheSet = vi.spyOn(cache, 'set');
        const priority = await loadVertex(transport, { service_tier: 'priority' });
        const flex = await loadVertex(transport, {
          service_tier: 'priority',
          headers: { 'x-VeRtEx-Ai-LlM-ShArEd-ReQuEsT-TyPe': 'flex' },
        });

        expect(await priority.callApi('same prompt')).toMatchObject({
          cached: false,
          output: 'priority',
        });
        const priorityBody = (await expectVertexRequest(transport, 'priority')).body;
        expect(await flex.callApi('same prompt')).toMatchObject({ cached: false, output: 'flex' });
        expect((await expectVertexRequest(transport, 'flex')).body).toEqual(priorityBody);
        // Inline OAuth credentials must bypass the response cache.
        const reusable = transport === 'Express';
        expect(await flex.callApi('same prompt')).toMatchObject({
          cached: reusable,
          output: 'flex',
        });

        expect(http).toHaveBeenCalledTimes(reusable ? 2 : 3);
        expect(cacheSet).toHaveBeenCalledTimes(reusable ? 2 : 0);
        const keys = cacheSet.mock.calls.map(([key]) => key);
        expect(new Set(keys).size).toBe(keys.length);
        for (const key of keys) {
          expect(key).not.toContain('reader@fixture.invalid');
          expect(key).not.toContain('test-api-key');
        }
      });
    },
  );

  it.each([
    ['OAuth', { service_tier: 'standard' }, null, 'ON_DEMAND', 'standard', 0.00055],
    ['Express', {}, null, undefined, undefined, 0.00055],
    ['Express', { service_tier: 'flex' }, 'flex', 'ON_DEMAND_FLEX', 'flex', 0.000275],
    [
      'OAuth',
      { service_tier: 'priority', passthrough: { serviceTier: 'flex' } },
      'flex',
      undefined,
      undefined,
      0.000275,
    ],
    [
      'Express',
      { service_tier: 'flex', passthrough: { service_tier: 'priority' } },
      'priority',
      'ON_DEMAND_PRIORITY',
      'priority',
      0.00099,
    ],
  ] as const)(
    'routes %s configuration %j through the Vertex tier header',
    async (transport, config, requested, trafficType, actual, cost) => {
      const provider = await loadVertex(transport, config);
      http.mockResolvedValueOnce(modelResponse('response', trafficType));

      const result = await withCacheEnabled(false, () => provider.callApi('same prompt'));

      await expectVertexRequest(transport, requested);
      expect(result.output).toBe('response');
      expect(result.metadata?.trafficType).toBe(trafficType);
      expect(result.metadata?.serviceTier).toBe(actual);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it.each<Transport>(['OAuth', 'Express'])(
    'uses the %s response tier header ahead of usage metadata and the requested tier',
    async (transport) => {
      const provider = await loadVertex(transport, { service_tier: 'priority' });
      http.mockResolvedValueOnce(
        modelResponse(
          'response',
          'ON_DEMAND_FLEX',
          { 'x-gemini-service-tier': 'standard' },
          'SERVICE_TIER_PRIORITY',
        ),
      );

      const result = await withCacheEnabled(false, () => provider.callApi('same prompt'));

      await expectVertexRequest(transport, 'priority');
      expect(result.metadata).toMatchObject({
        trafficType: 'ON_DEMAND_FLEX',
        serviceTier: 'standard',
      });
      expect(result.cost).toBeCloseTo(0.00055, 12);
    },
  );

  it.each([
    ['OAuth', 'flex', 'priority', undefined, 0.000275],
    ['Express', 'priority', 'flex', 'FUTURE_TRAFFIC_TYPE', 0.00099],
    ['OAuth', 'flex', 'priority', 'PROVISIONED_THROUGHPUT', 0.000275],
    ['Express', 'priority', 'flex', 'ON_DEMAND', 0.00055],
    ['OAuth', 'future-tier', 'priority', undefined, 0.00055],
  ] as const)(
    'prices the effective %s header %s over configured %s with actual traffic %s',
    async (transport, requested, configured, trafficType, cost) => {
      http.mockResolvedValueOnce(modelResponse('response', trafficType));
      const provider = await loadVertex(transport, {
        service_tier: configured,
        headers: { 'x-VeRtEx-Ai-LlM-ShArEd-ReQuEsT-TyPe': requested, 'X-Request-Tag': 'retained' },
      });

      const result = await withCacheEnabled(false, () =>
        provider.callApi('same prompt', {
          vars: {},
          prompt: {
            raw: 'same prompt',
            label: 'same prompt',
            config: { headers: { [tierHeader]: configured } },
          },
        }),
      );

      expect(result.output).toBe('response');
      expect(http).toHaveBeenCalledOnce();
      expect((await expectVertexRequest(transport, requested)).headers.get('X-Request-Tag')).toBe(
        'retained',
      );
      expect(result.cost).toBeCloseTo(cost, 12);
      expect(result.metadata?.trafficType).toBe(trafficType);
      if (trafficType === 'ON_DEMAND') {
        expect(result.metadata?.serviceTier).toBe('standard');
      } else {
        expect(result.metadata).not.toHaveProperty('serviceTier');
      }
    },
  );

  it.each([
    { transport: 'OAuth', pricing: { cost: 0 }, expectedCost: 0 },
    { transport: 'Express', pricing: { inputCost: 0.001, outputCost: 0.002 }, expectedCost: 1.2 },
  ] as const)(
    'preserves explicit $transport prices with a tier override: $expectedCost',
    async ({ transport, pricing, expectedCost }) => {
      await withCacheEnabled(true, async () => {
        const provider = await loadVertex(transport, {
          ...pricing,
          service_tier: 'priority',
          headers: { [tierHeader]: 'flex' },
        });

        const result = await provider.callApi('same prompt');

        expect(result.error).toBeUndefined();
        await expectVertexRequest(transport, 'flex');
        expect(result.cost).toBeCloseTo(expectedCost, 12);
        expect(result.metadata).not.toHaveProperty('serviceTier');
      });
    },
  );

  it('keeps native tier pricing separate from Vertex request headers', async () => {
    const provider = await loadApiProvider(`google:${model}`, {
      options: {
        config: {
          apiKey: 'native-api-key',
          apiHost: 'generativelanguage.googleapis.com',
          service_tier: 'priority',
          headers: { [tierHeader]: 'flex' },
        },
      },
    });

    const result = await withCacheEnabled(false, () => provider.callApi('native prompt'));

    expect(result.error).toBeUndefined();
    expect(http).toHaveBeenCalledTimes(1);
    const [request] = http.mock.calls[0];
    expect(request.url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    );
    expect((await request.json()).service_tier).toBe('priority');
    expect(result.cost).toBeCloseTo(0.00099, 12);
    expect(result.metadata).not.toHaveProperty('serviceTier');
  });
});
