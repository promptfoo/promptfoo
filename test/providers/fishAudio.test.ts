import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { FishAudioTtsProvider } from '../../src/providers/fishAudio';
import { encodePcmToWav } from '../../src/providers/pcm';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { checkProviderApiKeys } from '../../src/util/provider';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('FISH_');
aroundEach(withCompletedCache);
const id = 'fish-audio:tts:s3-pro';
const mp3 = Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 0, 0x80, 0x01]);
const wav = new Uint8Array(encodePcmToWav(Buffer.alloc(24), 44100));
const provider = () => new FishAudioTtsProvider({ env: { FISH_API_KEY: 'fixture' } });
const prompt = { raw: 'Hello', label: 'speech' };

it('sends the exact text and model header to Fish Audio and preserves the MP3 bytes', async () => {
  http.mockResolvedValueOnce(new Response(mp3));
  const api = await loadApiProvider(id, {
    env: { FISH_API_KEY: 'suite-key' },
    options: { env: { FISH_API_KEY: 'provider-key' } },
  });
  const result = await api.callApi('Hi 🐟');
  const [request] = http.mock.calls[0];
  expect(request.method).toBe('POST');
  expect(request.url).toBe('https://api.fish.audio/v1/tts');
  expect(request.redirect).toBe('error');
  expect(request.headers.get('authorization')).toBe('Bearer provider-key');
  expect(request.headers.get('model')).toBe('s3-pro');
  expect(request.headers.get('content-type')).toBe('application/json');
  expect(await request.json()).toEqual({ text: 'Hi 🐟', format: 'mp3' });
  expect(result).toMatchObject({
    cached: false,
    output: 'Generated 4 characters of speech',
    audio: { format: 'mp3', data: Buffer.from(mp3).toString('base64') },
  });
  expect(await api.callApi('Hi 🐟')).toMatchObject({ cached: true, audio: result.audio });
  expect(http).toHaveBeenCalledOnce();
});

it('isolates model caches and estimates Fish Audio charges in UTF-8 bytes', async () => {
  const text = '你好🐟'; // Ten UTF-8 bytes
  for (const [model, rate] of [
    ['s3-pro', 15],
    ['s3-pro-free', 0],
    ['drama-3', 50],
  ] as const) {
    const api = await loadApiProvider(`fish-audio:tts:${model}`, { env: { FISH_API_KEY: 'test' } });
    http.mockResolvedValueOnce(new Response(mp3));
    const result = await api.callApi(text);
    expect(result).toMatchObject({ cached: false, cost: (10 * rate) / 1e6 });
    expect(http.mock.lastCall![0].headers.get('model')).toBe(model);
    expect(await api.callApi(text)).toMatchObject({ cached: true });
  }
  expect(http).toHaveBeenCalledTimes(3);
  await expect(loadApiProvider('fish-audio:tts:s3-pro-fre')).rejects.toThrow('Invalid Fish Audio');
});

it('uses prompt-level WAV settings and bypasses caching for a private voice', async () => {
  const api = new FishAudioTtsProvider({
    config: { apiKey: 'explicit', reference_id: 'voice-id' },
  });
  for (let index = 0; index < 2; index++) {
    http.mockResolvedValueOnce(new Response(wav));
    const result = await api.callApi('Hello', {
      vars: {},
      prompt: { ...prompt, config: { format: 'wav' } },
    });
    expect(result).toMatchObject({
      cached: false,
      audio: { format: 'wav', data: Buffer.from(wav).toString('base64') },
    });
  }
  expect(http).toHaveBeenCalledTimes(2);
  expect(await http.mock.calls[0][0].json()).toEqual({
    text: 'Hello',
    format: 'wav',
    reference_id: 'voice-id',
  });
});

it('honors bustCache on reads and writes, and isolates audio formats', async () => {
  const api = provider();
  const context = { vars: {}, prompt, bustCache: true };
  http
    .mockResolvedValueOnce(new Response(mp3))
    .mockResolvedValueOnce(new Response(mp3))
    .mockResolvedValueOnce(new Response(wav));
  expect((await api.callApi('Hello', context)).cached).toBe(false);
  expect((await api.callApi('Hello')).cached).toBe(false);
  const wavProvider = new FishAudioTtsProvider({ config: { apiKey: 'fixture', format: 'wav' } });
  expect((await wavProvider.callApi('Hello')).audio?.format).toBe('wav');
  http.mockResolvedValueOnce(new Response(mp3));
  expect((await api.callApi('Hello', context)).cached).toBe(false);
  expect(http).toHaveBeenCalledTimes(4);
});

it('reports missing keys before evaluation and respects an explicit credential selector', async () => {
  const api = await loadApiProvider(id);
  expect(checkProviderApiKeys([api]).get('FISH_API_KEY')).toEqual([id]);
  await expect(api.callApi('Hello')).rejects.toThrow('FISH_API_KEY');
  const alternate = new FishAudioTtsProvider({
    env: { FISH_API_KEY: 'do-not-use' },
    config: { apiKeyEnvar: 'FISH_ALT_KEY' },
  });
  await expect(alternate.callApi('Hello')).rejects.toThrow('FISH_ALT_KEY');
  expect(http).not.toHaveBeenCalled();
});

it.each([
  ['Hello', { format: 'pcm' }],
  ['Hello', { model: 's3-pro-free' }],
  ['Hello', { reference_id: ' ' }],
  ['Hello', { reference_id: ['a', 'b'] }],
  ['  ', {}],
] as const)('rejects invalid speech requests before billing: %j %j', async (text, config) => {
  const api = await loadApiProvider(id, { options: { config: { ...config, apiKey: 'test' } } });
  expect((await api.callApi(text)).error).toMatch(/Fish Audio/);
  expect(http).not.toHaveBeenCalled();
});

it.each([null, '{"message":"failed"}', wav])(
  'rejects empty or mismatched MP3 responses',
  async (data) => {
    const api = provider();
    http.mockResolvedValueOnce(new Response(data)).mockResolvedValueOnce(new Response(mp3));
    expect(await api.callApi('Hello')).toEqual({ error: 'Fish Audio returned invalid mp3 audio.' });
    expect((await api.callApi('Hello')).cached).toBe(false);
  },
);

it('reports HTTP failures without echoing sensitive error content', async () => {
  http.mockResolvedValueOnce(Response.json({ detail: 'private text' }, { status: 402 }));
  expect(await provider().callApi('Hello')).toEqual({
    error: 'Fish Audio speech request failed (HTTP 402).',
  });
});

it('preserves structured rate limit information when retries are exhausted', async () => {
  http.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '3' } }));
  const result = await withFetchRetryContext(0, () => provider().callApi('Hello'));
  expect(result.error).toMatch(/HTTP 429/);
  expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http: { status: 429 } });
});

it.each([
  ['Invalid header: Bearer private-key', 'Fish Audio speech request failed.'],
  ['Request timed out', 'Fish Audio speech request timed out.'],
  ['TimeoutError', 'Fish Audio speech request timed out.'],
])('reports a safe error for %s', async (message, error) => {
  http.mockRejectedValueOnce(new Error(message));
  const result = await withFetchRetryContext(0, () => provider().callApi('Hello'));
  expect(result).toEqual({ error });
});

it('forwards cancellation to the HTTP request', async () => {
  const controller = new AbortController();
  const pending = holdRequest(http);
  const result = provider().callApi('Hello', undefined, { abortSignal: controller.signal });
  const signal = await pending.started;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal.aborted).toBe(true);
});
