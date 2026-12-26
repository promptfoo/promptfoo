import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('HYPERBOLIC_');
aroundEach(withCompletedCache);
const selector = 'hyperbolic:audio';
const base = 'https://api.hyperbolic.xyz/v1';
const custom = 'https://custom.example/v2';
const env = { HYPERBOLIC_API_KEY: 'scoped-key' };
const data = 'YXVk';

it('requires an audio credential before dispatch', async () => {
  const p = await loadApiProvider(selector);
  await expect(p.callApi('Hello')).rejects.toThrow('Hyperbolic API key is not set');
  expect(send).not.toHaveBeenCalled();
});

it('sends the prompt audio controls and replays the MP3 for free', async () => {
  const p = await loadApiProvider(selector, {
    env,
    options: {
      config: {
        apiKey: 'configured-key',
        model: 'legacy-model',
        voice: 'alloy',
        language: 'EN',
        speaker: 'EN-US',
        speed: 1,
        sdp_ratio: 0.5,
        noise_scale: 0.5,
        noise_scale_w: 0.5,
      },
    },
  });
  expect(p.id()).toBe('hyperbolic:audio:Melo-TTS');
  const config = { speaker: 'EN-AU', speed: 0.7, sdp_ratio: 0, noise_scale: 0, noise_scale_w: 0 };
  const call = () =>
    p.callApi('Hello', { prompt: { label: 'Hello', raw: 'Hello', config }, vars: {} });
  send.mockResolvedValueOnce(Response.json({ audio: data }));
  const result = { isBase64: true, output: data, audio: { data, format: 'mp3' } };
  expect(await call()).toMatchObject({ ...result, cached: false, cost: 0.000025 });
  expect(await call()).toMatchObject({ ...result, cached: true, cost: 0 });
  expect(send).toHaveBeenCalledOnce();
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(base + '/audio/generation');
  expect(request.method).toBe('POST');
  expect(request.headers.get('authorization')).toBe('Bearer configured-key');
  expect(await request.json()).toEqual({ text: 'Hello', language: 'EN', ...config });
});

it.each([
  [base, 'mp3', 0.000025],
  [base + '/', 'mp3', 0.000025],
  ['https://API.HYPERBOLIC.XYZ:443/v1', 'mp3', 0.000025],
  [custom, 'wav', 0.000005],
] as const)('selects audio fields, format and price for %s', async (apiBaseUrl, format, cost) => {
  const path = 'hyperbolic:audio:custom:model';
  const p = await loadApiProvider(path, {
    env,
    options: { config: { apiBaseUrl, model: 'provider-model', voice: 'alloy', speaker: 'EN-US' } },
  });
  expect(p.id()).toBe(path);
  const fields = { model: 'tenant:custom/model', voice: 'custom-voice' };
  const config = { ...fields, apiBaseUrl: apiBaseUrl === custom ? base : custom, speaker: 'EN-AU' };
  send.mockResolvedValueOnce(Response.json({ audio: data }));
  const result = await p.callApi('Hello', {
    prompt: { label: 'Hello', raw: 'Hello', config },
    vars: {},
  });
  const [request] = send.mock.calls[0];
  expect(request.headers.get('authorization')).toBe('Bearer scoped-key');
  expect(request.url.replace('//audio/', '/audio/')).toBe(
    (format === 'mp3' ? base : custom) + '/audio/generation',
  );
  expect(await request.json()).toEqual({
    text: 'Hello',
    speaker: 'EN-AU',
    ...(format === 'wav' && fields),
  });
  expect(result).toMatchObject({ audio: { data, format }, cost });
});

it.each([
  [
    { error: 'API Error' },
    { status: 400, statusText: 'Bad Request' },
    'API error: 400 Bad Request\n{"error":"API Error"}',
  ],
  [{}, {}, 'No audio data returned from API'],
] as const)('returns the error for %j', async (body, init, error) => {
  const p = await loadApiProvider(selector, { env });
  send.mockResolvedValueOnce(Response.json(body, init));
  expect(await p.callApi('Hello')).toEqual({ error });
});
