import { fal } from '@fal-ai/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearCache, getCache, withCacheEnabled } from '../../src/cache';
import { FalImageGenerationProvider } from '../../src/providers/fal';
import { loadApiProvider } from '../../src/providers/index';
import { createDeferred } from '../util/utils';

const model = 'fal-ai/fixture';
const id = 'fal:image:' + model;
const fetch = vi.fn<typeof globalThis.fetch>();
const provider = new FalImageGenerationProvider(model, { config: { apiKey: 'secret' } });
const proxy = (account: string) => ({
  proxyUrl: { url: 'https://' + account + '.test', when: 'always' as const },
});

function job(output: unknown = { image: { url: 'photo' } }) {
  fetch
    .mockResolvedValueOnce(Response.json({ request_id: 'job' }))
    .mockResolvedValueOnce(Response.json({ status: 'COMPLETED' }))
    .mockResolvedValueOnce(Response.json(output));
}
beforeEach(() => {
  fetch.mockReset().mockRejectedValue(new Error('Unexpected request'));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('FAL_KEY', 'ambient');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fal.config({});
  await clearCache();
});

it('submits merged model inputs with the configured account and returns the first image', async () => {
  const loaded = await loadApiProvider(id, {
    options: {
      id: 'designer',
      env: { FAL_KEY: 'scope' },
      config: {
        apiKey: 'explicit',
        seed: 5,
        guidance_scale: 2,
        client: proxy('app'),
      },
    },
  });
  expect(loaded.id()).toBe('designer');
  const prompt = 'Paint [gray]\r\nclouds\nabove\ra field';
  job({ images: [{ url: 'first' }, { url: 'second' }] });
  const result = await loaded.callApi(prompt, {
    vars: {},
    prompt: {
      raw: prompt,
      label: 'job',
      config: { apiKey: 'other', client: proxy('other'), seed: 0, num_inference_steps: 3 },
    },
  });
  const [url, opts] = fetch.mock.calls[0];
  const headers = new Headers(opts?.headers);
  expect(String(url)).toBe('https://app.test');
  expect(headers.get('x-fal-target-url')).toBe('https://queue.fal.run/fal-ai/fixture');
  expect(headers.get('authorization')).toBe('Key explicit');
  expect(JSON.parse(String(opts?.body))).toEqual({
    prompt,
    seed: 0,
    guidance_scale: 2,
    num_inference_steps: 3,
  });
  expect(result.output).toBe('![Paint (gray) clouds above a field](first)');
});

it.each([
  ['scope', 'scope'],
  [undefined, 'ambient'],
])('uses the available credential with override %s', async (override, key) => {
  const loaded = await loadApiProvider(id, { options: { env: { FAL_KEY: override } } });
  expect(loaded.id()).toBe(id);
  job();
  await loaded.callApi('photo');
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Key ' + key);
});

it('requires a key before submitting', async () => {
  vi.stubEnv('FAL_KEY', undefined);
  await expect((await loadApiProvider(id)).callApi('photo')).rejects.toThrow('FAL_KEY');
  expect(fetch).not.toHaveBeenCalled();
});
it('truncates the label for a single image', async () => {
  job({ images: [], image: { url: 'solo' } });
  expect((await provider.callApi('a'.repeat(51))).output).toBe(
    '![' + 'a'.repeat(47) + '...](solo)',
  );
});
it('rejects a result without an image', async () => {
  job({ images: [] });
  await expect(provider.callApi('photo')).rejects.toThrow('image URL');
});
it('propagates SDK cancellation', async () => {
  const abort = new DOMException('Cancelled', 'AbortError');
  fetch.mockRejectedValue(abort);
  await expect(provider.callApi('photo')).rejects.toBe(abort);
});
it('delivers a paid result despite a failed cache write', async () => {
  job();
  const set = vi.spyOn(getCache(), 'set').mockRejectedValue(new Error('disk full'));
  expect(await withCacheEnabled(true, () => provider.callApi('paint'))).toEqual({
    cached: false,
    output: '![paint](photo)',
  });
  expect(set).toHaveBeenCalled();
});

it('reuses private results only for the same account, endpoint, model and effective input', async () => {
  const read = vi.spyOn(getCache(), 'get');
  const submit = (
    settings: {
      account?: string;
      endpoint?: string;
      model?: string;
      text?: string;
      negative?: string;
    } = {},
  ) => {
    const instance = new FalImageGenerationProvider(settings.model ?? model, {
      config: {
        apiKey: settings.account ?? 'PRIVATE_KEY',
        client: proxy(settings.endpoint ?? 'private-endpoint'),
      },
    });
    return withCacheEnabled(true, () =>
      instance.callApi(settings.text ?? 'PRIVATE_PROMPT', {
        prompt: {
          raw: '',
          label: 'job',
          config: { negative_prompt: settings.negative ?? 'PRIVATE_EXCLUSION' },
        },
        vars: {},
      }),
    );
  };
  job();
  const first = await submit();
  expect(first).toEqual({ cached: false, output: '![PRIVATE_PROMPT](photo)' });
  expect(read.mock.calls[0][0]).not.toMatch(/private/i);
  for (const settings of [
    { account: 'other' },
    { endpoint: 'other' },
    { model: 'fal-ai/other' },
    { text: 'other' },
    { negative: 'other' },
  ]) {
    job({ image: { url: 'fresh' } });
    expect(await submit(settings)).toEqual({
      cached: false,
      output: '![' + (settings.text ?? 'PRIVATE_PROMPT') + '](fresh)',
    });
  }
  fetch.mockClear();
  expect(await submit()).toEqual({ ...first, cached: true });
  expect(fetch).not.toHaveBeenCalled();
});

const context = { vars: {}, prompt: { label: 'paint', raw: 'paint' } };

it.each([
  { flags: undefined, bypass: false },
  { flags: {}, bypass: false },
  { flags: { bustCache: true }, bypass: true },
  { flags: { debug: true }, bypass: true },
  { flags: { debug: false }, bypass: false },
  { flags: { bustCache: false, debug: true }, bypass: false },
  { flags: { bustCache: true, debug: false }, bypass: true },
])('honors $flags without replacing the cached image', async ({ flags, bypass }) => {
  await withCacheEnabled(true, async () => {
    job();
    job({ image: { url: 'new' } });
    const first = await provider.callApi('paint');
    expect(await provider.callApi('paint', flags && { ...context, ...flags })).toEqual({
      output: bypass ? '![paint](new)' : first.output,
      cached: !bypass,
    });
    expect(await provider.callApi('paint')).toEqual({ ...first, cached: true });
  });
});

it.each([{ bustCache: true }, { debug: true }])(
  'does not seed the cache or hide an inference failure with %j',
  async (flags) => {
    await withCacheEnabled(true, async () => {
      const bypass = () => provider.callApi('paint', { ...context, ...flags });
      job();
      job({ image: { url: 'new' } });
      job({ images: [] });
      expect((await bypass()).cached).toBe(false);
      expect(await provider.callApi('paint')).toEqual({ output: '![paint](new)', cached: false });
      await expect(bypass()).rejects.toThrow('image URL');
      expect(await provider.callApi('paint')).toEqual({ output: '![paint](new)', cached: true });
    });
  },
);

it('does not enable caching for an explicit false override', async () => {
  const call = () => provider.callApi('paint', { ...context, bustCache: false });
  for (const enabled of [false, false, true]) {
    job();
    expect((await withCacheEnabled(enabled, call)).cached).toBe(false);
  }
  expect((await withCacheEnabled(true, call)).cached).toBe(true);
});

it('reads a previous client’s cache after reload with no SDK installed and explains how to submit a new job', async () => {
  job();
  await withCacheEnabled(true, () => provider.callApi('paint'));
  vi.resetModules();
  vi.doMock('../../src/cache', () => ({ isCacheEnabled: () => true, getCache }));
  vi.doMock('@fal-ai/client', () => {
    throw new Error('missing package');
  });
  try {
    const fresh = await import('../../src/providers/fal');
    const loaded = new fresh.FalImageGenerationProvider(model, { config: { apiKey: 'secret' } });
    expect(await loaded.callApi('paint')).toEqual({ cached: true, output: '![paint](photo)' });
    await expect(loaded.callApi('new')).rejects.toThrow('npm install @fal-ai/client');
  } finally {
    vi.doUnmock('@fal-ai/client');
    vi.doUnmock('../../src/cache');
    vi.resetModules();
  }
});

it('refreshes rotated credentials and proxy for subsequent jobs', async () => {
  const instance = new FalImageGenerationProvider(model, { config: { apiKey: 'old' } });
  job();
  await instance.callApi('first');
  instance.apiKey = 'rotated';
  instance.clientConfig = proxy('rotated');
  fetch.mockClear();
  job();
  await instance.callApi('second');
  const [url, opts] = fetch.mock.calls[0];
  expect(String(url)).toBe('https://rotated.test');
  expect(new Headers(opts?.headers).get('authorization')).toBe('Key rotated');
});

it('keeps interleaved jobs and cache hits isolated from each other and an external SDK client', async () => {
  const { promise: both, resolve: release } = createDeferred<void>();
  let submitted = 0;
  const requests: { account: string; auth: string | null; url: string }[] = [];
  fetch.mockImplementation(async (url, opts) => {
    const headers = new Headers(opts?.headers);
    const target = headers.get('x-fal-target-url') ?? String(url);
    const account = opts?.body
      ? JSON.parse(String(opts.body)).prompt
      : target.match(/requests\/([ab])/)?.[1];
    requests.push({ account, auth: headers.get('authorization'), url: String(url) });
    if (opts?.body) {
      if (++submitted === 2) {
        release();
      }
      await both;
      return Response.json({ request_id: account });
    }
    return Response.json(
      target.includes('/status') ? { status: 'COMPLETED' } : { image: { url: account + '.png' } },
    );
  });
  fal.config({ credentials: 'external', ...proxy('external'), fetch });
  const paint = (account: string) =>
    withCacheEnabled(true, () =>
      new FalImageGenerationProvider(model, {
        config: { apiKey: account, client: proxy(account) },
      }).callApi(account),
    );
  expect(await Promise.all([paint('a'), paint('b')])).toEqual([
    { cached: false, output: '![a](a.png)' },
    { cached: false, output: '![b](b.png)' },
  ]);
  await fal.run(model, { input: { prompt: 'external' } });
  expect(await paint('a')).toEqual({ cached: true, output: '![a](a.png)' });
  await fal.run(model, { input: { prompt: 'external' } });
  expect(submitted).toBe(4);
  for (const { account, auth, url } of requests) {
    expect(auth).toBe('Key ' + account);
    expect(url).toBe('https://' + account + '.test');
  }
});
