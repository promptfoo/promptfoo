import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { OpenAiRealtimeProvider } from '../../../src/providers/openai/realtime';
import { type OpenAiTtsOptions, OpenAiTtsProvider } from '../../../src/providers/openai/tts';
import { mockHttp } from '../mockHttp';

const fetchSpeech = mockHttp('OPENAI_');
const mini = 'gpt-4o-mini-tts';
const legacy = 'tts-1';
const gateway = 'https://gateway.example/v1';
const publicGateway = {
  apiBaseUrl: gateway,
  useDefaultApiKey: false,
  apiKeyRequired: false,
  apiKey: undefined,
};
const voice = { id: 'voice_123' };
const prompt = 'Hello';
const create = (config: OpenAiTtsOptions = {}, model = mini) =>
  new OpenAiTtsProvider(model, { config: { apiKey: 'test-key', ...config } });
const context = (config: OpenAiTtsOptions = {}) => ({
  prompt: { raw: prompt, label: 'speech', config },
  vars: {},
});
const request = () => fetchSpeech.mock.calls[0][0];

beforeEach(() => {
  let sequence = 0;
  fetchSpeech.mockImplementation(async () => {
    const sample = ++sequence;
    await setImmediate();
    return new Response(new Uint8Array([sample]));
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await getCache().clear();
});

describe('speech requests and playback', () => {
  it.each([
    { format: 'mp3' },
    { speed: 2 },
    { speed: 0.2 },
    { voice: 'nova' },
    { passthrough: { audio: {} } },
  ])('rejects incompatible native Realtime options %j', async (config) => {
    const p = await loadApiProvider('openai:speech', {
      options: { config: { apiKey: 'test', ...config } },
    });
    expect((await p.callApi(prompt)).error).toMatch(/Realtime/);
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it('does not cache empty or JSON speech bodies on successful HTTP status', async () => {
    fetchSpeech
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(Response.json({ error: 'unavailable' }));
    await withCacheEnabled(true, async () => {
      const provider = create();
      for (let i = 0; i < 2; i++) {
        expect((await provider.callApi(prompt)).error).toContain('no binary audio');
      }
      expect((await provider.callApi(prompt)).audio?.data).toBeTruthy();
    });
  });

  it('caches only successful Realtime audio and accounts for replayed tokens', async () => {
    const turn = vi
      .spyOn(OpenAiRealtimeProvider.prototype, 'callApi')
      .mockResolvedValueOnce({ output: 'text without speech' })
      .mockResolvedValueOnce({ audio: { format: 'wav', data: 'AQ==' }, cost: 0.02 })
      .mockResolvedValue({
        audio: { format: 'wav', data: 'AQ==', transcript: prompt },
        output: prompt,
        tokenUsage: { total: 11, numRequests: 1 },
        cost: 0.01,
      });
    const p = create({}, 'gpt-realtime-2.1-mini');
    await withCacheEnabled(true, async () => {
      expect((await p.callApi(prompt)).error).toMatch(/no audio/);
      expect(await p.callApi(prompt)).toMatchObject({
        error: expect.stringMatching(/no transcript/),
        cost: 0.02,
      });
      expect(await p.callApi(prompt)).toMatchObject({ cost: 0.01 });
      expect(await p.callApi(prompt)).toMatchObject({
        audio: { data: 'AQ==' },
        cached: true,
        tokenUsage: { cached: 11, numRequests: 0 },
        cost: 0,
      });
      expect(turn).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps the HTTP Speech default on a custom gateway', async () => {
    const p = await loadApiProvider('openai:tts', {
      env: { OPENAI_API_BASE_URL: gateway, OPENAI_API_KEY: 'gateway-key' },
    });
    await p.callApi(prompt);
    expect(request().url).toBe(gateway + '/audio/speech');
    expect(await request().json()).toMatchObject({ model: mini });
  });

  it.each([
    ['gpt-4o-mini-tts-2025-12-15', undefined],
    ['tts-1-1106', 0.000075],
    ['tts-1-hd-1106', 0.00015],
  ] as const)(
    'uses the requested %s model and reports the applicable character charge',
    async (model, cost) => {
      const provider = await loadApiProvider('openai:tts:' + model, {
        env: { OPENAI_API_KEY: 'test-key' },
      });
      const result = await provider.callApi(prompt);
      const { url, method, headers } = request();
      expect(url).toBe('https://api.openai.com/v1/audio/speech');
      expect(method).toBe('POST');
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(await request().json()).toEqual({ model, voice: 'alloy', input: prompt });
      expect(result).toMatchObject({
        cached: false,
        output: 'Generated 5 characters of speech',
        audio: { format: 'mp3', data: 'AQ==' },
      });
      expect(result.cost).toBe(cost);
    },
  );

  it.each([{ stream_format: 'sse' } as const, { passthrough: { stream_format: 'sse' } }])(
    'rejects a speech event stream %j before requesting audio',
    async (options) => {
      expect(await create(options).callApi(prompt)).toEqual({
        error: 'The OpenAI TTS provider requires binary speech output. Use stream_format: audio.',
      });
      expect(fetchSpeech).not.toHaveBeenCalled();
    },
  );
  it('forwards controls, honoring header and format overrides', async () => {
    const controls = {
      voice: 'coral',
      instructions: 'Speak warmly',
      speed: 1.25,
      response_format: 'flac',
    } as const;
    const result = await create({
      ...controls,
      format: 'mp3',
      headers: {
        authorization: 'Bearer override',
        'content-type': 'application/json; charset=utf-8',
      },
    }).callApi(prompt);
    expect(request().headers.get('authorization')).toBe('Bearer override');
    expect(request().headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await request().json()).toEqual({ model: mini, input: prompt, ...controls });
    expect(result.audio?.format).toBe('flac');
    expect(result.cost).toBeUndefined();
  });

  it.each([
    { format: 'pcm' },
    { response_format: 'mp3', passthrough: { response_format: 'pcm' } },
  ] as const)('requests raw PCM using %j and returns 24 kHz WAV for playback', async (config) => {
    const pcm = Buffer.from([1, 0, 2, 0, 255, 255]);
    fetchSpeech.mockResolvedValueOnce(new Response(pcm));
    const result = await create({ voice, language: 'fr', ...config }).callApi('Salut');
    expect(await request().json()).toEqual({
      model: mini,
      voice,
      language: 'fr',
      input: 'Salut',
      response_format: 'pcm',
    });
    expect(result.audio?.format).toBe('wav');
    const wav = Buffer.from(result.audio!.data!, 'base64');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(8, 12).toString()).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.subarray(44)).toEqual(pcm);
  });

  it('passes gateway fields through and bills the effective Unicode input and model', async () => {
    const passthrough = { format: 'wav', vendor: 42, input: '😀'.repeat(4096), model: 'tts-1-hd' };
    const result = await create({ apiBaseUrl: gateway, passthrough }).callApi('short');
    expect(await request().json()).toEqual({ voice: 'alloy', ...passthrough });
    expect(result).toMatchObject({
      output: 'Generated 4096 characters of speech',
      cost: 0.12288,
      audio: { format: 'wav' },
    });
  });

  it('requires a key unless the gateway supplies authentication', async () => {
    const noKey = { useDefaultApiKey: false, apiKey: undefined };
    await expect(create(noKey).callApi(prompt)).rejects.toThrow('OPENAI_API_KEY');
    expect(fetchSpeech).not.toHaveBeenCalled();
    const provider = create({
      ...noKey,
      apiBaseUrl: gateway,
      headers: { authorization: 'Bearer route' },
    });
    expect((await provider.callApi(prompt)).audio?.data).toBe('AQ==');
    expect(request().headers.get('authorization')).toBe('Bearer route');
  });

  it('rejects a per-prompt Codex-only model from passthrough', async () => {
    await expect(
      create().callApi(prompt, context({ passthrough: { model: 'gpt-5.3-codex-spark' } })),
    ).rejects.toThrow('only available through openai:codex-sdk');
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it('enforces the character limit after applying passthrough', async () => {
    const input = 'x'.repeat(4097);
    expect((await create().callApi(input)).error).toContain('4096 characters');
    expect((await create({ passthrough: { input } }).callApi(prompt)).error).toContain(
      '4096 characters',
    );
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it.each([
    [{ response_format: 'ogg' }, 'Invalid response_format'],
    [{ format: 'ogg' }, 'Invalid format'],
    [{ speed: 0.2 }, '0.25 and 4'],
    [{ speed: 4.1 }, '0.25 and 4'],
    [{ speed: Number.NaN }, '0.25 and 4'],
    [
      { passthrough: { model: legacy }, instructions: 'Speak warmly' },
      'instructions are only supported',
    ],
  ])('rejects invalid speech settings %j before dispatch', async (config, detail) => {
    expect((await create(config as OpenAiTtsOptions).callApi(prompt)).error).toContain(detail);
    expect(fetchSpeech).not.toHaveBeenCalled();
  });
});

describe('speech caching', () => {
  it('coalesces concurrent calls, replays after completion and leaves the original on cache bust', async () => {
    const provider = create({}, legacy);
    const call = () => provider.callApi(prompt);
    await withCacheEnabled(true, async () => {
      const results = await Promise.all([call(), call(), call()]);
      expect(results.map((r) => r.cached).sort()).toEqual([false, true, true]);
      for (const result of results) {
        expect(result.audio?.data).toBe('AQ==');
        expect(result.cost).toBe(result.cached ? 0 : 0.000075);
      }
      expect(await call()).toMatchObject({ cached: true, cost: 0, audio: { data: 'AQ==' } });
      expect(fetchSpeech).toHaveBeenCalledOnce();
      expect(await request().json()).toEqual({ model: 'tts-1', input: 'Hello', voice: 'alloy' });
      expect(await provider.callApi(prompt, { ...context(), bustCache: true })).toMatchObject({
        cached: false,
        cost: 0.000075,
        audio: { data: 'Ag==' },
      });
      expect(await call()).toMatchObject({ cached: true, audio: { data: 'AQ==' } });
      expect(fetchSpeech).toHaveBeenCalledTimes(2);
    });
  });

  it('partitions both pending and stored speech by the repeat namespace', async () => {
    const provider = create();
    const speak = (repeat: number) =>
      withCacheNamespace(`repeat:${repeat}`, () => provider.callApi(prompt));
    await withCacheEnabled(true, async () => {
      const [first, second] = await Promise.all([speak(0), speak(1)]);
      expect(first.cached).toBe(false);
      expect(second.cached).toBe(false);
      expect(second.audio).not.toEqual(first.audio);
      expect(await speak(1)).toMatchObject({ cached: true, audio: second.audio });
      expect(await speak(0)).toMatchObject({ cached: true, audio: first.audio });
      expect(fetchSpeech).toHaveBeenCalledTimes(2);
    });
  });

  it('isolates voices, tenants and ordered options across credential rotations', async () => {
    fetchSpeech.mockImplementation(async (req) => {
      const { voice, vendor } = await req.json();
      return new Response(
        Buffer.from([req.headers.get('x-tenant-id'), voice.id, ...vendor.beta].join(' ')),
      );
    });
    const first = {
      voice,
      headers: { 'X-Tenant-Id': 'one', Authorization: 'Bearer a' },
      passthrough: { vendor: { alpha: 1, beta: [2, 3] } },
    };
    const other = { ...first, headers: { ...first.headers, 'X-Tenant-Id': 'two' } };
    const rotated = {
      ...first,
      headers: { 'x-tenant-id': 'one', Authorization: 'Bearer c' },
      passthrough: { vendor: { beta: [2, 3], alpha: 1 } },
    };
    const reordered = { ...first, passthrough: { vendor: { alpha: 1, beta: [3, 2] } } };
    await withCacheEnabled(true, async () => {
      for (const [config, cached, samples] of [
        [first, false, 'one voice_123 2 3'],
        [other, false, 'two voice_123 2 3'],
        [rotated, true, 'one voice_123 2 3'],
        [{ ...first, voice: { id: 'other' } }, false, 'one other 2 3'],
        [reordered, false, 'one voice_123 3 2'],
      ] as const) {
        const result = await create(config).callApi(prompt);
        expect(result.cached).toBe(cached);
        expect(Buffer.from(result.audio!.data!, 'base64').toString()).toBe(samples);
      }
      expect(fetchSpeech).toHaveBeenCalledTimes(4);
    });
  });

  it('reuses a public gateway response and isolates authenticated per-prompt calls in the same tenant', async () => {
    const tenant = { 'X-Tenant-Id': 'tenant-a' };
    const provider = create({ ...publicGateway, headers: tenant });
    const speak = (authorization: string) =>
      provider.callApi(prompt, context({ headers: { ...tenant, authorization } }));
    await withCacheEnabled(true, async () => {
      const initial = await provider.callApi(prompt);
      expect(initial.cached).toBe(false);
      expect(request().url).toBe(`${gateway}/audio/speech`);
      expect(request().headers.has('authorization')).toBe(false);
      const read = vi.spyOn(getCache(), 'get');
      const write = vi.spyOn(getCache(), 'set');
      fetchSpeech.mockImplementation(
        async (req) => new Response(Buffer.from(req.headers.get('authorization')!)),
      );
      const [alice, bob] = await Promise.all([speak('Bearer alice'), speak('Bearer bob')]);
      expect(Buffer.from(alice.audio!.data!, 'base64').toString()).toBe('Bearer alice');
      expect(Buffer.from(bob.audio!.data!, 'base64').toString()).toBe('Bearer bob');
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(await provider.callApi(prompt)).toMatchObject({
        cached: true,
        cost: 0,
        audio: initial.audio,
      });
    });
  });

  it('keeps the query credential on the speech path and bypasses the cache', async () => {
    const speak = (token: string) =>
      create({ ...publicGateway, apiBaseUrl: `${gateway}?api_key=${token}` }).callApi(prompt);
    const write = vi.spyOn(getCache(), 'set');
    await withCacheEnabled(true, async () => {
      expect((await speak('alice')).audio?.data).toBe('AQ==');
      expect((await speak('bob')).audio?.data).toBe('Ag==');
      expect(fetchSpeech.mock.calls.map(([req]) => req.url)).toEqual([
        `${gateway}/audio/speech?api_key=alice`,
        `${gateway}/audio/speech?api_key=bob`,
      ]);
      expect(write).not.toHaveBeenCalled();
    });
  });

  const key = 'sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const privateCalls: [OpenAiTtsOptions, string?][] = [
    [{ voice, headers: { 'X-Tenant-Id': '' } }],
    [{ voice, organization: 'shared-org' }],
    [{ passthrough: { voice } }],
    [{ apiBaseUrl: gateway }],
    [{ apiBaseUrl: 'https://api.openai.com:8443/v1' }],
    [{ headers: { 'X-Tenant-Id': key } }],
    [{}, 'Read this link: https://files.example/report?access_token=tenant-a'],
    [{}, `Read this key: ${key}`],
    [{ passthrough: { vendor: [{ token: 'private' }] } }],
    [{ headers: { 'OpenAI-Project': 'project-a', 'X-Route': 'Basic dXNlcjpwdw==' } }],
    [{ ...publicGateway, apiBaseUrl: gateway + '/token_2e163f4d28e24f84b6d205e13058d6aa' }],
    [{ ...publicGateway, apiBaseUrl: gateway + '/%32e163f4d-28e2-4f84-b6d2-05e13058d6aa' }],
  ];

  it.each(privateCalls.map(([config, text = prompt]) => [config, text] as const))(
    'excludes private settings %j and text %s from storage',
    async (config, text) => {
      const read = vi.spyOn(getCache(), 'get');
      const write = vi.spyOn(getCache(), 'set');
      const speak = (apiKey: string) => create({ apiKey, ...config }).callApi(text);
      await withCacheEnabled(true, async () => {
        expect(await speak('alice')).toMatchObject({ cached: false, audio: { data: 'AQ==' } });
        expect(await speak('bob')).toMatchObject({ cached: false, audio: { data: 'Ag==' } });
        const credentials = fetchSpeech.mock.calls.map(([req]) => req.headers.get('authorization'));
        expect(credentials).toEqual(
          config.apiKeyRequired === false ? [null, null] : ['Bearer alice', 'Bearer bob'],
        );
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      });
    },
  );
});

describe('speech cancellation and failures', () => {
  it('normalizes a caller abort before dispatch', async () => {
    const abortSignal = AbortSignal.abort(new Error('caller cancelled'));
    await expect(create().callApi(prompt, undefined, { abortSignal })).rejects.toMatchObject({
      name: 'AbortError',
      message: 'caller cancelled',
    });
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it('discards a Realtime result when cancelled before it reaches the cache', async () => {
    const controller = new AbortController();
    const audio = { format: 'wav', data: 'AQ==', transcript: prompt };
    const turn = vi
      .spyOn(OpenAiRealtimeProvider.prototype, 'callApi')
      .mockImplementationOnce(async () => {
        controller.abort(new Error('caller cancelled'));
        return { audio };
      })
      .mockResolvedValue({ audio });
    const provider = create({}, 'gpt-realtime-2.1-mini');
    await withCacheEnabled(true, async () => {
      await expect(
        provider.callApi(prompt, undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError', message: 'caller cancelled' });
      expect(await provider.callApi(prompt)).toMatchObject({ cached: false });
      expect(turn).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps independently cancellable calls separate during a concurrent body read', async () => {
    const provider = create();
    const first = new AbortController();
    const second = new AbortController();
    const speak = (abortSignal: AbortSignal) =>
      provider.callApi(prompt, undefined, { abortSignal });
    fetchSpeech.mockImplementation(async ({ signal }) => {
      const stream = new ReadableStream(
        {
          async pull(controller) {
            await setImmediate();
            first.abort(new Error('cancelled while reading'));
            signal.throwIfAborted();
            controller.enqueue(new Uint8Array([2]));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream);
    });
    await withCacheEnabled(true, async () => {
      const results = await Promise.allSettled([speak(first.signal), speak(second.signal)]);
      expect(results).toMatchObject([
        { status: 'rejected', reason: { name: 'AbortError', message: 'cancelled while reading' } },
        { status: 'fulfilled', value: { cached: false, audio: { data: 'Ag==' } } },
      ]);
      expect(fetchSpeech.mock.calls.map(([req]) => req.signal.aborted)).toEqual([true, false]);
    });
  });

  it('shares a service diagnostic among waiting callers and retries after failure', async () => {
    fetchSpeech.mockImplementationOnce(async () => {
      await setImmediate();
      return Response.json({ error: { message: 'Unsupported voice' } }, { status: 400 });
    });
    const call = () => create().callApi(prompt);
    await withCacheEnabled(true, async () => {
      const error = { error: 'API error 400: Unsupported voice' };
      expect(await Promise.all([call(), call()])).toEqual([error, error]);
      expect(await call()).toMatchObject({ cached: false, audio: { data: 'AQ==' } });
      expect(fetchSpeech).toHaveBeenCalledTimes(2);
    });
  });

  it('reports Retry-After after a single speech request when retries are disabled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.setTimerTickMode('nextTimerAsync');
    const http = {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '120' },
    };
    fetchSpeech.mockResolvedValueOnce(
      Response.json({ error: { code: 'rate_limit_exceeded', message: 'busy' } }, http),
    );
    const result = await create({ maxRetries: 0 }).callApi(prompt);
    expect(fetchSpeech).toHaveBeenCalledOnce();
    expect(result.error).toContain('Rate limit exceeded');
    expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http });
  });
});
