import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../../src/cache';
import { HyperbolicAudioProvider } from '../../../src/providers/hyperbolic/audio';
import { HyperbolicImageProvider } from '../../../src/providers/hyperbolic/image';
import { createDeferred } from '../../util/utils';
import { createMockFetchResponse } from '../mockProviderResponses';

vi.mock('../../../src/cache');
vi.mock('../../../src/logger');
beforeEach(() => {
  vi.mocked(fetchWithCache).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe.each([
  [
    'audio',
    () =>
      new HyperbolicAudioProvider('Melo-TTS', {
        config: { apiKey: 'fixture', apiBaseUrl: 'https://custom.example/v1/?version=2' },
      }),
    { audio: 'YXVkaW8=' },
    'Invalid JSON response from API',
  ],
  [
    'image',
    () =>
      new HyperbolicImageProvider('SDXL1.0-base', {
        config: { apiKey: 'fixture', apiBaseUrl: 'https://custom.example/v1/?version=2' },
      }),
    { images: [{ image: 'aW1hZ2U=' }] },
    'No images returned from API',
  ],
] as const)('Hyperbolic %s transport', (name, create, data, invalidPayloadError) => {
  it.each([{ bustCache: true }, { debug: true }, { bustCache: false, debug: true }])(
    'forwards cancellation and cache policy %j',
    async (policy) => {
      const controller = new AbortController();
      vi.mocked(fetchWithCache).mockResolvedValue({
        data,
        cached: true,
        status: 200,
        statusText: 'OK',
        latencyMs: 12,
      });
      const response = await create().callApi(
        'hello',
        { prompt: { raw: 'hello', label: 'hello' }, vars: {}, ...policy },
        { abortSignal: controller.signal },
      );
      expect(response).toMatchObject({ cached: true, latencyMs: 12, cost: 0 });
      const request = vi.mocked(fetchWithCache).mock.calls[0];
      expect(request[0]).toBe(`https://custom.example/v1/${name}/generation?version=2`);
      expect(request[1]?.signal).toBe(controller.signal);
      expect(request[4]).toBe(policy.bustCache ?? policy.debug ?? false);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    'leaves invalid media charges unknown for a rate of %s',
    async (cost) => {
      vi.mocked(fetchWithCache).mockResolvedValue(createMockFetchResponse(data));
      const provider = create();
      provider.config.cost = cost;
      const result = await provider.callApi('hello');
      expect(result.output).toBeTruthy();
      expect(result.cost).toBeUndefined();
    },
  );

  it('does not dispatch a cancelled request', async () => {
    await expect(
      create().callApi('hello', undefined, {
        abortSignal: AbortSignal.abort(new Error('cancelled')),
      }),
    ).rejects.toThrow('cancelled');
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('propagates transport cancellation', async () => {
    const controller = new AbortController();
    const started = createDeferred<void>();
    vi.mocked(fetchWithCache).mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
          started.resolve();
        }),
    );
    const pending = create().callApi('hello', undefined, { abortSignal: controller.signal });
    await started.promise;
    controller.abort(new Error('cancelled transport'));
    await expect(pending).rejects.toThrow('cancelled transport');
  });

  it('rejects a cached response when cancellation happens during cache lookup', async () => {
    const controller = new AbortController();
    const cached = createDeferred<Awaited<ReturnType<typeof fetchWithCache>>>();
    vi.mocked(fetchWithCache).mockReturnValueOnce(cached.promise);
    const pending = create().callApi('hello', undefined, { abortSignal: controller.signal });
    await vi.waitFor(() => expect(fetchWithCache).toHaveBeenCalledOnce());
    controller.abort(new Error('cancelled cache lookup'));
    cached.resolve({ data, cached: true, status: 200, statusText: 'OK' });
    await expect(pending).rejects.toThrow('cancelled cache lookup');
  });

  it.each([null, false, 0, '', 'invalid'])('reports a malformed JSON payload: %j', async (data) => {
    vi.mocked(fetchWithCache).mockResolvedValue({
      data,
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    expect(await create().callApi('hello')).toEqual({ error: invalidPayloadError });
  });
});

describe.each([HyperbolicAudioProvider, HyperbolicImageProvider])('%s credentials', (Provider) => {
  afterEach(() => vi.unstubAllEnvs());

  it('requires explicit credentials for a custom endpoint', async () => {
    vi.stubEnv('HYPERBOLIC_API_KEY', 'hosted-key');
    const provider = new Provider('model', { config: { apiBaseUrl: 'https://custom.example' } });
    await expect(provider.callApi('hello')).rejects.toThrow('config.apiKeyEnvar');
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it.each([
    ['explicit', 'scoped', 'named', 'default', 'explicit'],
    [undefined, 'scoped', 'named', 'default', 'scoped'],
    [undefined, undefined, 'named', 'default', 'named'],
    [undefined, undefined, undefined, 'default', undefined],
    [undefined, undefined, undefined, undefined, undefined],
    ['', 'scoped', 'named', 'default', ''],
    [undefined, '', 'named', 'default', ''],
    [undefined, undefined, '', 'default', ''],
    [undefined, undefined, undefined, '', undefined],
  ])(
    'resolves key %j, named %j/%j and default %j',
    async (apiKey, scoped, named, fallback, expected) => {
      vi.stubEnv('HYPERBOLIC_API_KEY', 'ambient');
      vi.stubEnv('CUSTOM_HYPERBOLIC_KEY', named);
      const provider = new Provider('model', {
        config: {
          apiKey,
          apiKeyEnvar: 'CUSTOM_HYPERBOLIC_KEY',
          apiBaseUrl: 'https://custom.example/v1',
        },
        env: { CUSTOM_HYPERBOLIC_KEY: scoped, HYPERBOLIC_API_KEY: fallback },
      });

      expect(provider.getApiKey()).toBe(expected);
      expect(JSON.parse(JSON.stringify(provider))).not.toHaveProperty('env');
      if (apiKey) {
        expect(JSON.stringify(provider)).not.toContain(apiKey);
      }
      if (!expected) {
        await expect(provider.callApi('hello')).rejects.toThrow('API key is not set');
        expect(fetchWithCache).not.toHaveBeenCalled();
        return;
      }
      vi.mocked(fetchWithCache).mockResolvedValue(
        createMockFetchResponse({ audio: 'YXVkaW8=', images: [{ image: 'aW1hZ2U=' }] }),
      );
      expect((await provider.callApi('hello')).error).toBeUndefined();
      expect(vi.mocked(fetchWithCache).mock.calls[0][1]?.headers).toMatchObject({
        Authorization: `Bearer ${expected}`,
      });
    },
  );
});

it.each([
  undefined,
  'https://API.HYPERBOLIC.XYZ:443/v1/',
  'https://api.hyperbolic.ai./inference/v1',
  'https://api.hyperbolic.ai/inference/v1',
])(
  'fails with migration guidance before dispatching hosted media requests to %s',
  async (apiBaseUrl) => {
    const options = { config: { apiBaseUrl } };
    for (const provider of [
      new HyperbolicAudioProvider('Melo-TTS', options),
      new HyperbolicImageProvider('SDXL1.0-base', options),
    ]) {
      await expect(provider.callApi('hello')).rejects.toThrow('Hyperbolic no longer hosts');
    }
    expect(fetchWithCache).not.toHaveBeenCalled();
  },
);

it.each(['https://user:private@custom.example/v1', 'data:text/plain,private'])(
  'rejects unsupported custom URLs without exposing them to the transport',
  async (apiBaseUrl) => {
    const provider = new HyperbolicAudioProvider('model', {
      config: { apiBaseUrl, apiKey: 'test' },
    });
    await expect(provider.callApi('hello')).rejects.toThrow(
      /^Set apiBaseUrl to an HTTP\(S\) endpoint without embedded credentials\.$/,
    );
    expect(fetchWithCache).not.toHaveBeenCalled();
  },
);
