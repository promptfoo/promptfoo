import { aroundEach, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';

const send = mockHttp('HYPERBOLIC_');
aroundEach(withCompletedCache);
const selector = 'hyperbolic:audio';
const custom = 'https://custom.example/v2';
const env = { HYPERBOLIC_API_KEY: 'scoped-key' };
const data = 'YXVk';

it('requires an audio credential before dispatch', async () => {
  const p = await loadApiProvider(selector, { options: { config: { apiBaseUrl: custom } } });
  await expect(p.callApi('Hello')).rejects.toThrow('API key is not set');
  expect(send).not.toHaveBeenCalled();
});

it('sends the prompt audio controls and replays the WAV for free', async () => {
  const p = await loadApiProvider(selector, {
    env,
    options: {
      config: {
        apiKey: 'configured-key',
        cost: 0.002,
        apiBaseUrl: custom,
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
  const result = { isBase64: true, output: data, audio: { data, format: 'wav' } };
  expect(await call()).toMatchObject({ ...result, cached: false, cost: 0.01 });
  expect(await call()).toMatchObject({ ...result, cached: true, cost: 0 });
  expect(send).toHaveBeenCalledOnce();
  const [request] = send.mock.calls[0];
  expect(request.url).toBe(custom + '/audio/generation');
  expect(request.method).toBe('POST');
  expect(request.headers.get('authorization')).toBe('Bearer configured-key');
  expect(await request.json()).toEqual({ text: 'Hello', language: 'EN', ...config });
});

it('leaves an overflowing audio charge unknown', async () => {
  const p = await loadApiProvider(selector, {
    options: { config: { apiKey: 'fixture', apiBaseUrl: custom, cost: Number.MAX_VALUE } },
  });
  send.mockResolvedValueOnce(Response.json({ audio: data }));
  expect(await p.callApi('hello')).toMatchObject({ output: data, cost: undefined });
});

it('keeps custom audio model and voice overrides on the configured endpoint', async () => {
  const apiBaseUrl = custom + '/';
  const path = 'hyperbolic:audio:custom:model';
  const p = await loadApiProvider(path, {
    env,
    options: {
      config: {
        apiBaseUrl,
        apiKeyEnvar: 'HYPERBOLIC_API_KEY',
        model: 'provider-model',
        voice: 'alloy',
        speaker: 'EN-US',
      },
    },
  });
  expect(p.id()).toBe(path);
  const fields = { model: 'tenant:custom/model', voice: 'custom-voice' };
  const config = { ...fields, apiBaseUrl: 'https://other.example', speaker: 'EN-AU' };
  send.mockResolvedValueOnce(Response.json({ audio: data }));
  const result = await p.callApi('Hello', {
    prompt: { label: 'Hello', raw: 'Hello', config },
    vars: {},
  });
  const [request] = send.mock.calls[0];
  expect(request.headers.get('authorization')).toBe('Bearer scoped-key');
  expect(request.url).toBe(custom + '/audio/generation');
  expect(await request.json()).toEqual({
    text: 'Hello',
    speaker: 'EN-AU',
    ...fields,
  });
  expect(result).toMatchObject({ audio: { data, format: 'wav' }, cost: undefined });
});

it.each([
  [
    { error: 'API Error' },
    { status: 400, statusText: 'Bad Request' },
    'API error: 400 Bad Request\n{"error":"API Error"}',
  ],
  [{}, {}, 'No audio data returned from API'],
  [{ audio: 42 }, {}, 'No audio data returned from API'],
] as const)('returns the error for %j', async (body, init, error) => {
  const p = await loadApiProvider(selector, {
    env,
    options: { config: { apiBaseUrl: custom, apiKeyEnvar: 'HYPERBOLIC_API_KEY' } },
  });
  send.mockResolvedValueOnce(Response.json(body, init));
  expect(await p.callApi('Hello')).toEqual({ error });
});

it('passes an explicitly selected model to the custom endpoint', async () => {
  const p = await loadApiProvider('hyperbolic:audio:org:model', {
    options: { config: { apiKey: 'test', apiBaseUrl: custom } },
  });
  send.mockResolvedValueOnce(Response.json({ audio: data }));
  await p.callApi('hello');
  expect(await send.mock.calls[0][0].json()).toEqual({ text: 'hello', model: 'org:model' });
});
