import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('HYPERBOLIC_');
aroundEach(withCompletedCache);
function load(model = '', config: Record<string, unknown> = {}) {
  return loadApiProvider(model ? `hyperbolic:image:${model}` : 'hyperbolic:image', {
    env: { HYPERBOLIC_API_KEY: 'suite-key' },
    options: {
      env: { HYPERBOLIC_API_KEY: 'provider-key' },
      config: {
        apiBaseUrl: 'https://custom.example/v1',
        apiKeyEnvar: 'HYPERBOLIC_API_KEY',
        ...config,
      },
    },
  });
}

it('requires an image credential before dispatch', async () => {
  const provider = await loadApiProvider('hyperbolic:image', {
    options: { config: { apiBaseUrl: 'https://custom.example/v1' } },
  });
  await expect(provider.callApi('a cat')).rejects.toThrow('config.apiKeyEnvar');
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['', 'SDXL1.0-base', '/9j/', 'image/jpeg'],
  ['sdxl', 'SDXL1.0-base', 'UklGRg==', 'image/webp'],
  ['org/model:q4', 'org/model:q4', 'AA==', 'image/jpeg'],
] as const)(
  'sends %s as %s without assuming hosted pricing',
  async (model, apiModel, image, mime) => {
    send.mockResolvedValueOnce(Response.json({ images: [{ image }] }));
    const provider = await load(model);
    expect(provider.id()).toBe(`hyperbolic:image:${model || apiModel}`);
    expect(await provider.callApi('a cat')).toMatchObject({
      output: `data:${mime};base64,${image}`,
      cost: undefined,
      cached: false,
    });
    const [request] = send.mock.calls[0];
    expect(request.url).toBe('https://custom.example/v1/image/generation');
    expect(request.headers.get('authorization')).toBe('Bearer provider-key');
    expect(await request.json()).toMatchObject({ model_name: apiModel, prompt: 'a cat' });
  },
);

it.each([
  ['iVBORw0KGgo=', 'image/png'],
  ['R0lGODlh', 'image/gif'],
  ['aBcD+/==', 'image/jpeg'],
])('uses per-prompt settings and replays %s as base64 JSON for free', async (image, mime) => {
  send.mockResolvedValueOnce(Response.json({ images: [{ image }] }));
  const provider = await load('flux-dev', {
    apiKey: 'explicit-key',
    seed: 23,
    cost: 0.1,
    enable_refiner: true,
  });
  expect(provider.id()).toBe('hyperbolic:image:flux-dev');
  const prompt = { raw: 'a cat', label: 'a cat', config: { seed: 0, enable_refiner: false } };
  const first = await provider.callApi('a cat', { prompt, vars: {} });
  expect(first).toMatchObject({
    output: 'data:' + mime + ';base64,' + image,
    cached: false,
    cost: 0.1,
  });
  const replay = await provider.callApi('a cat', {
    prompt: { ...prompt, config: { ...prompt.config, response_format: 'b64_json' } },
    vars: {},
  });
  expect(replay).toMatchObject({ cached: true, cost: 0, isBase64: true, format: 'json' });
  expect(JSON.parse(replay.output)).toEqual({ data: [{ b64_json: image }] });
  expect(send).toHaveBeenCalledOnce();
  const [request] = send.mock.calls[0];
  expect(request.headers.get('authorization')).toBe('Bearer explicit-key');
  expect(await request.json()).toMatchObject({
    model_name: 'Flux.1-dev',
    prompt: 'a cat',
    seed: 0,
    enable_refiner: false,
  });
});

it.each([
  [400, { error: 'unsupported size' }, /400.*unsupported size/s],
  [200, { error: 'render failed' }, /render failed/],
] as const)(
  'reports unsuccessful image generation for HTTP %i with %j',
  async (status, body, error) => {
    send.mockResolvedValueOnce(Response.json(body, { status }));
    const result = await (await load()).callApi('a cat');
    expect(result.error).toMatch(error);
  },
);

it('reports image transport errors', async () => {
  send.mockRejectedValueOnce(new Error('connection reset'));
  const provider = await load();
  const result = await withFetchRetryContext(0, () => provider.callApi('a cat'));
  expect(result.error).toContain('connection reset');
});

it.each([
  null,
  {},
  { images: [] },
  { images: { 0: { image: 'test' } } },
  { images: [null] },
  { images: [{}] },
  { images: [{ image: '' }] },
  { images: [{ image: ' \n\t' }] },
  { images: [{ image: 123 }] },
  { images: [{ image: {} }] },
])('reports missing images for %j in both output modes', async (data) => {
  send.mockImplementation(async () => Response.json(data));
  for (const response_format of ['url', 'b64_json']) {
    const provider = await load('test', { response_format });
    expect(await provider.callApi('a cat')).toEqual({ error: 'No images returned from API' });
  }
});
