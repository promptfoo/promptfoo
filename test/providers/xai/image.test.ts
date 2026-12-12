import { aroundEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createXAIImageProvider, type XAIImageProvider } from '../../../src/providers/xai/image';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('OPENAI_');
aroundEach(withCompletedCache);
const url = 'https://example.com/image.jpg';
const source = { url: 'https://example.com/source.png' };
const mask = { url: 'https://example.com/mask.png' };
const imagine = 'grok-imagine-image';
const v2 = 'grok-imagine-image-2.0';
const quality = 'grok-imagine-image-quality';
const pro = 'grok-imagine-image-pro';
const future = 'grok-imagine-image-future-preview';
const legacy = 'grok-2-image';
const generation = { prompt: 'Cat', n: 1, response_format: 'url' };
const bill = { data: [{ url }], usage: { cost_in_usd_ticks: 123000000 } };
const request = () => send.mock.lastCall![0];

function provider(model: string, config: XAIImageProvider['config'] = {}) {
  return createXAIImageProvider('xai:image:' + model, {
    config: { apiKey: 'test-key', ...config },
  });
}

describe('xAI image', () => {
  beforeEach(() => {
    send.mockImplementation(async () => Response.json({ data: [{ url }] }));
    return mockProcessEnv({ XAI_API_KEY: undefined });
  });

  it('requires a model and an xAI credential', async () => {
    expect(() => provider('')).toThrow('Model name is required');
    mockProcessEnv({ OPENAI_API_KEY: 'other-key' });
    await expect(provider(legacy, { apiKey: undefined }).callApi('Cat')).rejects.toThrow(
      'XAI_API_KEY',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('sends generation settings and bills each authenticated request to xAI', async () => {
    using clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    send.mockImplementation(async () => {
      clock.mockReturnValue(Date.now() + 321);
      return Response.json(bill);
    });
    const settings = { aspect_ratio: '16:9', resolution: '2k' as const, user: 'user-a' };
    const client = provider(imagine, { ...settings, headers: { 'X-Custom': 'value' } });
    expect(String(client)).toContain('xAI Image Provider grok-imagine-image');
    const first = await client.callApi('Cat');
    const second = await client.callApi('Cat');
    expect(first).toMatchObject({ cost: 0.0123, latencyMs: 321, cached: false });
    expect(second).toMatchObject({ cost: 0.0123, cached: false });
    expect(send).toHaveBeenCalledTimes(2);
    expect(request().url).toBe('https://api.x.ai/v1/images/generations');
    expect(request().method).toBe('POST');
    expect(request().headers.get('content-type')).toBe('application/json');
    expect(request().headers.get('authorization')).toBe('Bearer test-key');
    expect(request().headers.get('x-custom')).toBe('value');
    expect(await request().json()).toEqual({ model: imagine, ...generation, ...settings });
  });

  // v2 rates from xAI's model catalog on 2026-08-31.
  it.each([
    [legacy, legacy, {}, 0.07],
    ['grok-image', legacy, {}, 0.07],
    ['unknown-model', legacy, {}, 0.07],
    [imagine, imagine, {}, 0.02],
    ['grok-imagine-image-2026-03-02', imagine, {}, 0.02],
    ['grok-imagine-image-quality-latest', quality, {}, 0.05],
    ['grok-imagine-image-quality-20260403', quality, {}, 0.05],
    [pro, pro, {}, 0.05],
    [future, future, {}, 0.05],
    [quality, quality, { resolution: '2k' }, 0.07],
    [v2, v2, {}, 0.04],
    [v2, v2, { quality: 'auto', resolution: '1k' }, 0.04],
    [v2, v2, { quality: 'low', resolution: '1k' }, 0.04],
    [v2, v2, { quality: 'low', resolution: '2k' }, 0.06],
    [v2, v2, { quality: 'medium', resolution: '1k' }, 0.06],
    [v2, v2, { quality: 'medium', resolution: '2k' }, 0.08],
  ] as const)(
    'routes %s to %s and prices generation with %j',
    async (model, sent, options, cost) => {
      const client = provider(model, options);
      expect(client.id()).toBe('xai:image:' + model);
      expect(await client.callApi('Cat')).toMatchObject({ output: `![Cat](${url})`, cost });
      expect(await request().json()).toEqual({ model: sent, ...generation, ...options });
    },
  );

  it.each([
    [imagine, { image: source, mask, quality: 'high' }, 0.022],
    [quality, { images: [source, { url }] }, 0.07],
    [pro, { image: source }, 0.06],
    [v2, { quality: 'auto', resolution: '1k', image: source }, 0.07],
  ] satisfies [string, XAIImageProvider['config'], number][])(
    'sends a regional %s edit and includes its input charges',
    async (model, inputs, cost) => {
      const result = await provider(model, { region: 'eu-west-1', ...inputs }).callApi('Cat');
      expect(request().url).toBe('https://eu-west-1.api.x.ai/v1/images/edits');
      expect(await request().json()).toEqual({ model, ...generation, ...inputs });
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  it.each([
    ['OPENAI_BASE_URL', 'https://openai-proxy.example/v1'],
    ['OPENAI_API_HOST', 'openai-proxy.example'],
  ])('keeps the default and regional image requests on xAI when %s is set', async (name, value) => {
    mockProcessEnv({ [name]: value });
    await provider(imagine).callApi('Cat');
    await provider(imagine, { region: 'eu-west-1' }).callApi('Cat');
    expect(send.mock.calls.map(([req]) => req.url)).toEqual([
      'https://api.x.ai/v1/images/generations',
      'https://eu-west-1.api.x.ai/v1/images/generations',
    ]);
  });

  it('honors the prompt count at the configured proxy and returns all images', async () => {
    send.mockResolvedValueOnce(Response.json({ data: [{ url }, source] }));
    const image = provider(legacy, {
      region: 'eu-west-1',
      apiBaseUrl: 'https://proxy.example/v1',
      n: 3,
    });
    const result = await image.callApi('Cat', {
      prompt: { raw: 'Cat', label: 'Cat', config: { n: 2 } },
      vars: {},
    });
    expect(request().url).toBe('https://proxy.example/v1/images/generations');
    expect((await request().json()).n).toBe(2);
    expect(result).toEqual({
      latencyMs: expect.any(Number),
      output: `![Cat](${url})`,
      cached: false,
      cost: 0.14,
      images: [
        { data: url, mimeType: 'image/jpeg' },
        { data: source.url, mimeType: 'image/png' },
      ],
    });
  });

  it('sends the configured count and base64 format and returns structured images', async () => {
    send.mockResolvedValueOnce(
      Response.json({ data: [{ b64_json: 'AA==' }, { b64_json: 'AQ==' }, { b64_json: 'Ag==' }] }),
    );
    const image = provider(legacy, { n: 3, response_format: 'b64_json' });
    expect(await image.callApi('Cat')).toMatchObject({
      output: 'data:image/png;base64,AA==',
      images: [
        { data: 'data:image/png;base64,AA==', mimeType: 'image/png' },
        { data: 'data:image/png;base64,AQ==', mimeType: 'image/png' },
        { data: 'data:image/png;base64,Ag==', mimeType: 'image/png' },
      ],
      isBase64: true,
      format: 'json',
      cached: false,
      cost: expect.closeTo(0.21, 10),
    });
    expect(await request().json()).toMatchObject({ n: 3, response_format: 'b64_json' });
  });

  it('replays a billed image from a public proxy for free', async () => {
    send.mockResolvedValueOnce(Response.json(bill));
    const image = provider(legacy, {
      apiKeyRequired: false,
      apiKey: undefined,
      apiBaseUrl: 'https://proxy.example/v1',
    });
    expect(await image.callApi('Cat')).toMatchObject({ cached: false, cost: 0.0123 });
    expect(await image.callApi('Cat')).toMatchObject({
      output: `![Cat](${url})`,
      images: [{ data: url, mimeType: 'image/jpeg' }],
      cached: true,
      cost: 0,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(request().headers.has('authorization')).toBe(false);
  });

  it.each([
    ['url', 'No image URL'],
    ['b64_json', 'No base64 image data'],
  ] as const)('reports a missing %s payload', async (response_format, error) => {
    send.mockResolvedValueOnce(Response.json({ data: [{}] }));
    expect((await provider(legacy, { response_format }).callApi('Cat')).error).toContain(error);
  });

  it.each([
    [
      400,
      'Bad Request',
      { error: { message: 'Invalid prompt' } },
      /400 Bad Request.*Invalid prompt/s,
    ],
    [500, 'Internal Server Error', 'Unavailable', /500 Internal Server Error.*Unavailable/s],
  ] as const)(
    'includes HTTP %s and upstream details',
    async (status, statusText, data, message) => {
      send.mockResolvedValueOnce(Response.json(data, { status, statusText }));
      const result = await withFetchRetryContext(0, () => provider(legacy).callApi('Cat'));
      expect(result.error).toMatch(message);
    },
  );

  it('aborts a stalled image request at the configured timeout', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mockProcessEnv({ REQUEST_TIMEOUT_MS: '10' });
    const started = createDeferred<void>();
    send.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const pending = withFetchRetryContext(0, () => provider(legacy).callApi('Cat'));
    await started.promise;
    await vi.advanceTimersByTimeAsync(9);
    expect(request().signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.error).toMatch(/API call error.*timed out after 10 ms/);
    expect(request().signal.aborted).toBe(true);
  });

  it.each(['before', 'during'])('cancels an image request %s transport', async (stage) => {
    const controller = new AbortController();
    const stop = () => controller.abort(new Error('stop image'));
    send.mockImplementationOnce(async (request) => {
      stop();
      expect(request.signal.aborted).toBe(true);
      throw controller.signal.reason;
    });
    if (stage === 'before') {
      stop();
    }
    await expect(
      withFetchRetryContext(0, () =>
        provider(imagine).callApi('Cat', undefined, { abortSignal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop image' });
    expect(send).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });
});
