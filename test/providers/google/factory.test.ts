import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { GeminiProviderOptionsInputSchema } from '../../../src/contracts';
import { loadApiProvider } from '../../../src/providers';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { mockProcessEnv } from '../../util/utils';

const auth = vi.hoisted(() => ({ request: vi.fn(), getClient: vi.fn() }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    getClient = auth.getClient;
    getProjectId = async () => 'adc-project';
  },
}));

const http = vi.fn<typeof fetch>();
const studio = 'https://generativelanguage.googleapis.com/v1beta/models/';
const vertex = 'https://aiplatform.googleapis.com/v1/';
const publishers = 'publishers/google/models/';
const text = 'gemini-2.5-flash';
const tts = 'gemini-3.8-flash-tts';
const lite = 'gemini-3.8-flash-lite-tts';
const image = 'gemini-nano-banana-2.1';
const instruction = { parts: [{ text: 'Read warmly' }] };
const wav = 'UklGRiwAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQgAAAABAAIAAwAEAA==';

const content = (part: object) => ({ candidates: [{ content: { parts: [part] } }] });
const inline = (mimeType: string, data: string) => content({ inlineData: { mimeType, data } });
const usage = {
  usageMetadata: {
    promptTokenCount: 3,
    candidatesTokenCount: 5,
    totalTokenCount: 8,
    candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 5 }],
  },
};

let restoreEnv: () => void;
aroundEach((run) => withCacheEnabled(false, run));
beforeEach(() => {
  vi.resetAllMocks();
  restoreEnv = mockProcessEnv({}, { clearPrefixes: ['GEMINI_', 'GOOGLE_', 'PALM_', 'VERTEX_'] });
  vi.stubGlobal('fetch', http);
  auth.getClient.mockResolvedValue({ request: auth.request });
  const data = {
    ...content({ text: 'reply' }),
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  };
  http.mockImplementation(async () => Response.json(data));
  auth.request.mockResolvedValue({ data });
});
afterEach(() => {
  vi.unstubAllGlobals();
  restoreEnv();
});

function load(id: string, config: Record<string, unknown> = {}) {
  return loadApiProvider(id, { options: { config: { apiKey: 'test-key', ...config } } });
}

function sent() {
  expect(http).toHaveBeenCalledOnce();
  const [url, options] = http.mock.calls[0];
  expect(new Headers(options?.headers).get('x-goog-api-key')).toBe('test-key');
  return { url: String(url), body: JSON.parse(String(options?.body)) };
}

describe('Google text and image routing', () => {
  it.each([
    ['google:', studio],
    ['palm:', studio],
    ['vertex:', vertex + publishers],
    ['vertex:chat:', vertex + publishers],
  ])('sends %s text to the key-authenticated endpoint', async (prefix, endpoint) => {
    const id = prefix + text;
    const config = {
      apiKey: 'test-key',
      ...(endpoint === studio ? {} : { region: 'global' }),
      systemInstruction: 'Read warmly',
    };
    const options =
      endpoint === studio ? GeminiProviderOptionsInputSchema.parse({ id, config }) : { id, config };
    const provider = await loadApiProvider(id, { options });
    await expect(provider.callApi('hello')).resolves.toMatchObject({
      output: 'reply',
      tokenUsage: { prompt: 10, completion: 5, total: 15 },
    });
    const { url, body } = sent();
    expect(url).toBe(endpoint + text + ':generateContent');
    expect(body.systemInstruction ?? body.system_instruction).toEqual(instruction);
    expect(auth.request).not.toHaveBeenCalled();
  });

  it('sends Vertex text to the selected OAuth project when Express is disabled', async () => {
    const provider = await load('vertex:' + text, {
      projectId: 'chosen',
      region: 'global',
      expressMode: false,
    });
    await expect(provider.callApi('hello')).resolves.toMatchObject({ output: 'reply' });
    expect(auth.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: vertex + 'projects/chosen/locations/global/' + publishers + text + ':generateContent',
        method: 'POST',
      }),
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('reports the HTTP status and detail from a failed Express request', async () => {
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'invalid request' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    const provider = await load('vertex:' + text);
    expect(await provider.callApi('hello')).toEqual({
      error: 'API call error: 400 Bad Request: {"error":{"message":"invalid request"}}',
      metadata: { http: { status: 400, statusText: 'Bad Request' } },
    });
  });

  it.each([
    ['studio', { vertexai: false }, studio],
    ['express', { vertexai: true }, vertex + publishers],
    [
      'oauth',
      { vertexai: true, projectId: 'chosen', expressMode: false },
      vertex + 'projects/chosen/locations/global/' + publishers,
    ],
  ] as const)('renders prompt image instructions for %s', async (mode, config, endpoint) => {
    const data = inline('image/png', 'aW1hZ2U=');
    auth.request.mockResolvedValue({ data });
    http.mockResolvedValueOnce(Response.json(data));
    const provider = await load('google:' + image, {
      ...config,
      systemInstruction: 'Blue feathers',
      imageSize: '2K',
    });
    const result = await provider.callApi('Draw', {
      vars: { shade: 'red' },
      prompt: {
        raw: 'Draw',
        label: 'Draw',
        config: { systemInstruction: 'Use {{shade}} feathers' },
      },
    });
    expect(result.images).toHaveLength(1);
    const expectedUrl = endpoint + image + ':generateContent';
    const expectedBody = {
      systemInstruction: { parts: [{ text: 'Use red feathers' }] },
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: '2K' } },
    };
    if (mode === 'oauth') {
      expect(auth.request.mock.calls[0][0]).toMatchObject({ url: expectedUrl, data: expectedBody });
    } else {
      expect(sent()).toMatchObject({ url: expectedUrl, body: expectedBody });
    }
  });
});

describe('Gemini speech routing', () => {
  it.each([
    ['google:', tts, studio],
    ['palm:', lite, studio],
    ['vertex:', tts, vertex + publishers],
    ['vertex:chat:', lite, vertex + publishers],
  ])('sends speech metadata and the default voice for %s%s', async (prefix, model, endpoint) => {
    http.mockResolvedValueOnce(Response.json({ ...inline('audio/wav', wav), ...usage }));
    const provider = await load(prefix + model);
    const contents = [
      {
        role: 'user',
        parts: [{ text: 'Hello.', speechMetadata: { style: 'cheerful', speaker: 'Narrator' } }],
      },
    ];
    const result = await provider.callApi(JSON.stringify(contents));
    expect(result.audio).toEqual({ data: wav, format: 'wav' });
    expect(result.cost).toBeGreaterThan(0);
    expect(sent()).toMatchObject({
      url: endpoint + model + ':generateContent',
      body: {
        contents,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { voice: 'Kore' } },
        },
      },
    });
  });

  it.each([
    ['palm:', studio],
    ['vertex:', vertex + publishers],
  ])('streams %s PCM in response to a prompt override', async (prefix, endpoint) => {
    const mime = 'audio/pcm;rate=24000';
    http.mockResolvedValueOnce(
      Response.json([inline(mime, 'AQACAA=='), inline(mime, 'AwAEAA=='), usage]),
    );
    const provider = await load(prefix + lite, { streaming: false });
    const result = await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'hello', config: { streaming: true } },
      vars: {},
    });
    expect(result.tokenUsage).toMatchObject({ prompt: 3, completion: 5, total: 8 });
    expect(result.cost).toBeGreaterThan(0);
    const bytes = Buffer.from(result.audio!.data!, 'base64');
    expect(bytes.subarray(0, 4).toString()).toBe('RIFF');
    expect(bytes.subarray(44)).toEqual(Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]));
    expect(sent().url).toBe(endpoint + lite + ':streamGenerateContent');
  });

  it.each([
    [
      'palm:' + lite,
      [
        { prebuiltVoiceConfig: { voiceName: 'Puck' } },
        { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      ],
    ],
    ['vertex:chat:' + tts, [{ voice: 'Puck' }, { voice: 'Kore' }]],
  ] as const)('retains two-speaker configuration on %s', async (id, [joe, jane]) => {
    const speakerVoiceConfigs = [
      { speaker: 'Joe', voiceConfig: joe },
      { speaker: 'Jane', voiceConfig: jane },
    ];
    const speechConfig = { multiSpeakerVoiceConfig: { speakerVoiceConfigs } };
    const provider = await load(id, { generationConfig: { speechConfig } });
    const contents = [
      {
        role: 'user',
        parts: [
          { text: 'Hi Jane', speechMetadata: { style: 'cheerful', speaker: 'Joe' } },
          { text: 'Hi Joe', speechMetadata: { style: 'calm', speaker: 'Jane' } },
        ],
      },
    ];
    expect((await provider.callApi(JSON.stringify(contents))).error).toBeUndefined();
    const { body } = sent();
    expect(body.contents).toEqual(contents);
    expect(body.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(body.generationConfig.speechConfig).toEqual(speechConfig);
  });

  it('lets Vertex speech clear an inherited instruction', async () => {
    const provider = await load('vertex:' + tts, {
      systemInstruction: 'Inherited instruction',
      passthrough: { systemInstruction: null },
    });
    expect((await provider.callApi('hello')).error).toBeUndefined();
    expect(sent().body.systemInstruction).toBeNull();
  });

  it.each([
    {
      source: 'OAuth provider',
      config: { systemInstruction: 'Read warmly', expressMode: false, projectId: 'chosen' },
    },
    {
      source: 'prompt configuration',
      model: 'chat:' + lite,
      promptConfig: { systemInstruction: 'Read warmly' },
    },
    {
      source: 'system turn',
      prompt: JSON.stringify([
        { role: 'system', content: 'Read warmly' },
        { role: 'user', content: 'hello' },
      ]),
    },
    {
      source: 'native envelope',
      prompt: JSON.stringify({
        system_instruction: instruction,
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      }),
    },
    {
      source: 'passthrough systemInstruction',
      config: { passthrough: { systemInstruction: instruction } },
    },
    {
      source: 'passthrough system_instruction',
      config: { passthrough: { system_instruction: instruction } },
    },
  ])(
    'rejects Vertex speech instructions from $source before making a request',
    async ({ config, model = tts, prompt = 'hello', promptConfig }) => {
      const provider = await load('vertex:' + model, config);
      const response = await provider.callApi(prompt, {
        prompt: { raw: prompt, label: prompt, config: promptConfig },
        vars: {},
      });
      expect(response.error).toMatch(/does not support system instructions.*speechMetadata\.style/);
      expect(response.output).toBeUndefined();
      expect(http).not.toHaveBeenCalled();
      expect(auth.request).not.toHaveBeenCalled();
      expect(auth.getClient).not.toHaveBeenCalled();
    },
  );
});

it('preserves a Vertex Express HTTP 429 with no error body for the scheduler', async () => {
  http.mockResolvedValue(new Response(null, { status: 429, statusText: 'Resource Exhausted' }));
  const provider = await loadApiProvider('vertex:gemini-2.5-flash', {
    options: { config: { apiKey: 'test-key' } },
  });

  const result = await provider.callApi('hello');
  expect(isProviderResponseRateLimited(result, undefined)).toBe(true);
});
