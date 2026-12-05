import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { GeminiProviderOptionsInputSchema } from '../../../src/contracts';
import { loadApiProvider } from '../../../src/providers';
import {
  AIStudioChatProvider,
  getGoogleAiStudioProviders,
} from '../../../src/providers/google/ai.studio';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import * as googleUtil from '../../../src/providers/google/util';
import { getGoogleVertexProviders, VertexChatProvider } from '../../../src/providers/google/vertex';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import * as fetchUtil from '../../../src/util/fetch/index';
import { createMockFetchResponse } from '../mockProviderResponses';

vi.mock('../../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
  isCacheEnabled: () => false,
}));

vi.mock('../../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithProxy: vi.fn(),
}));

vi.mock('../../../src/providers/google/util', async (importOriginal) => ({
  ...(await importOriginal()),
  getGoogleClient: vi.fn(),
}));

describe('Google provider factories', () => {
  const data = {
    candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('VERTEX_REGION', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(data));
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(Response.json(data));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('Gemini text API selection', () => {
    const interaction = {
      id: 'i-123',
      status: 'completed',
      steps: [
        { type: 'thought', signature: 'signature' },
        { type: 'model_output', content: [{ type: 'text', text: 'answer' }] },
      ],
      usage: {
        total_input_tokens: 10,
        total_output_tokens: 3,
        total_thought_tokens: 2,
        total_tokens: 15,
      },
    };
    const config = { apiKey: 'key' };
    const messages = `- role: system
  content: Cite a page.
- role: user
  content: What is the topic?
- role: assistant
  content: Biology.
- role: user
  content: Which chapter?`;

    beforeEach(() => {
      for (const name of [
        'GOOGLE_API_HOST',
        'GOOGLE_API_BASE_URL',
        'PALM_API_HOST',
        'VERTEX_API_HOST',
        'VERTEX_API_VERSION',
        'VERTEX_PUBLISHER',
      ]) {
        vi.stubEnv(name, undefined);
      }
    });

    it.each(['google:gemini-3.8-flash', 'palm:gemini-4-argon', 'vertex:gemini-4-hydrogen'])(
      'sends a stateless interaction through the native credentials for %s',
      async (id) => {
        vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(interaction));
        vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(Response.json(interaction));
        const provider = await loadApiProvider(id, {
          options: {
            id: 'grader',
            config: { ...config, systemInstruction: 'Be brief.', maxOutputTokens: 256 },
          },
        });
        expect(provider.id()).toBe('grader');
        const result = await provider.callApi(messages, {
          vars: {},
          prompt: {
            raw: messages,
            label: 'test',
            config: {
              maxOutputTokens: 128,
              generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
            },
          },
        });
        const vertex = id.startsWith('vertex:');
        const [url, options] = vertex
          ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0]
          : vi.mocked(cache.fetchWithCache).mock.calls[0];
        expect(url).toBe(
          vertex
            ? 'https://aiplatform.googleapis.com/v1beta1/interactions'
            : 'https://generativelanguage.googleapis.com/v1beta/interactions',
        );
        expect(options?.headers).toMatchObject({ 'x-goog-api-key': 'key' });
        expect(JSON.parse(String(options?.body))).toEqual({
          model: id.split(':')[1],
          input: [
            { type: 'user_input', content: [{ type: 'text', text: 'What is the topic?' }] },
            { type: 'model_output', content: [{ type: 'text', text: 'Biology.' }] },
            { type: 'user_input', content: [{ type: 'text', text: 'Which chapter?' }] },
          ],
          store: false,
          system_instruction: 'Be brief.\nCite a page.',
          generation_config: { max_output_tokens: 128, thinking_level: 'low' },
        });
        expect(result).toMatchObject({
          output: 'answer',
          tokenUsage: { prompt: 10, completion: 3, total: 15, completionDetails: { reasoning: 2 } },
          metadata: { thoughtSignatures: ['signature'] },
        });
        expect(result.cost).toBeGreaterThan(0);
      },
    );

    it('uses the same routing policy for built-in Gemini text providers', async () => {
      const env = { GOOGLE_API_KEY: 'key' };
      const studio = getGoogleAiStudioProviders(env);
      const vertex = getGoogleVertexProviders(env);
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(createMockFetchResponse(interaction));
      vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValueOnce(Response.json(interaction));
      expect((await studio.llmRubricProvider.callApi('hello')).output).toBe('answer');
      expect((await vertex.gradingProvider.callApi('hello')).output).toBe('answer');
      expect((await studio.gradingJsonProvider.callApi('hello')).output).toBe('hello');
      expect(vi.mocked(cache.fetchWithCache).mock.calls[0][0]).toMatch(/\/interactions$/);
      expect(vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0][0]).toMatch(/\/interactions$/);
      expect(vi.mocked(cache.fetchWithCache).mock.calls[1][0]).toMatch(/:generateContent$/);
    });

    it.each(['google:gemini-3.8-flash', 'google:interactions:gemini-3.8-flash'])(
      'preserves inline PDF and image inputs on %s',
      async (id) => {
        const provider = await loadApiProvider(id, { options: { config } });
        await provider.callApi(`- role: system
  parts:
    - text: Compare the figures.
- role: user
  parts:
    - inlineData:
        mimeType: application/pdf
        data: YQ==
    - inlineData:
        mimeType: image/png
        data: Yg==`);
        const body = JSON.parse(String(vi.mocked(cache.fetchWithCache).mock.calls[0][1]?.body));
        expect(body.system_instruction).toBe('Compare the figures.');
        expect(body.input).toEqual([
          {
            type: 'user_input',
            content: [
              { type: 'document', mime_type: 'application/pdf', data: 'YQ==' },
              { type: 'image', mime_type: 'image/png', data: 'Yg==' },
            ],
          },
        ]);
        expect(body.store).toBe(id.includes(':interactions:') ? undefined : false);
      },
    );

    it.each(['google', 'palm', 'vertex'])(
      'pins GenerateContent for %s:chat: and preserves its ID',
      async (prefix) => {
        const id = prefix + ':chat:gemini-4-argon';
        const provider = await loadApiProvider(id, { options: { config } });
        expect(provider.id()).toBe(id);
        expect(await provider.callApi('hello')).toMatchObject({ output: 'hello' });
        const [url] =
          prefix === 'vertex'
            ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0]
            : vi.mocked(cache.fetchWithCache).mock.calls[0];
        expect(url).toMatch(/\/models\/gemini-4-argon:generateContent$/);
      },
    );

    it('chooses the API for each rendered prompt on a shared provider', async () => {
      const provider = await loadApiProvider('google:gemini-4-argon', { options: { config } });
      const tool = { functionDeclarations: [{ name: 'lookup', description: 'Fetch a record' }] };
      for (const requestConfig of [
        { streaming: true },
        { tools: [tool] },
        { responseSchema: { type: 'OBJECT' } },
        { passthrough: { cachedContent: 'cache' } },
        {},
      ]) {
        await provider.callApi('hello', {
          vars: {},
          prompt: { raw: 'hello', label: 'test', config: requestConfig },
        });
      }
      const calls = vi.mocked(cache.fetchWithCache).mock.calls;
      expect(calls.map(([url]) => String(url).split('/').at(-1))).toEqual([
        'gemini-4-argon:streamGenerateContent',
        'gemini-4-argon:generateContent',
        'gemini-4-argon:generateContent',
        'gemini-4-argon:generateContent',
        'interactions',
      ]);
      expect(JSON.parse(String(calls[1][1]?.body)).tools[0].functionDeclarations[0].name).toBe(
        'lookup',
      );
      expect(JSON.parse(String(calls[2][1]?.body)).generationConfig.response_schema).toEqual({
        type: 'OBJECT',
      });
      expect(JSON.parse(String(calls[3][1]?.body)).cachedContent).toBe('cache');
    });

    it('sends stateful follow-ups outside the local cache', async () => {
      const provider = await loadApiProvider('google:gemini-3.8-flash', {
        options: { config: { ...config, previousInteractionId: 'parent' } },
      });
      vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(interaction));
      expect(await provider.callApi('hello')).toMatchObject({
        metadata: { interactionId: 'i-123' },
      });
      const [, options, , , bust] = vi.mocked(cache.fetchWithCache).mock.calls[0];
      expect(JSON.parse(String(options?.body))).toMatchObject({
        store: true,
        previous_interaction_id: 'parent',
      });
      expect(bust).toBe(true);
    });

    it.each([
      ['google:gemini-3.8-flash', { previousInteractionId: 'parent', streaming: true }],
      ['vertex:gemini-4-argon', { store: true, responseSchema: { type: 'OBJECT' } }],
      ['google:chat:gemini-3.8-flash', { previousInteractionId: 'parent' }],
      ['vertex:chat:gemini-4-argon', { store: true }],
    ] as const)('rejects incompatible stored turns before sending %s', async (id, overrides) => {
      const provider = await loadApiProvider(id, {
        options: { config: { ...config, ...overrides } },
      });
      expect((await provider.callApi('hello')).error).toContain('require Interactions');
      expect(cache.fetchWithCache).not.toHaveBeenCalled();
      expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
    });

    it.each([undefined, { total_input_tokens: 10 }, { total_output_tokens: 2 }])(
      'keeps truncated output and reports only known usage for %j',
      async (usage) => {
        const provider = await loadApiProvider('google:gemini-4-argon', { options: { config } });
        vi.mocked(cache.fetchWithCache).mockResolvedValue(
          createMockFetchResponse({ ...interaction, status: 'incomplete', usage }),
        );
        const result = await provider.callApi('hello');
        expect(result).toMatchObject({ output: 'answer', metadata: { status: 'incomplete' } });
        expect(result.tokenUsage?.prompt).toBe(usage?.total_input_tokens);
        expect(result.tokenUsage?.completion).toBe(usage?.total_output_tokens);
        expect(result.tokenUsage?.total).toBeUndefined();
        expect(result.cost).toBeUndefined();
      },
    );

    it('preserves Vertex safety feedback for guardrails assertions in an assertion set', async () => {
      const provider = await loadApiProvider('vertex:gemini-4-argon', { options: { config } });
      vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(
        Response.json({ promptFeedback: { blockReason: 'SAFETY' } }),
      );
      const test = { vars: {}, assert: [{ type: 'assert-set', assert: [{ type: 'guardrails' }] }] };
      const result = await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test' },
        vars: {},
        test,
      });
      expect(result.guardrails).toMatchObject({ flagged: true, flaggedInput: true });
      expect(vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0][0]).toMatch(/:generateContent$/);
    });

    it('scopes cached Vertex interactions to the project and account', async () => {
      vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(true);
      vi.spyOn(cache, 'getCache').mockReturnValue(
        new Map() as unknown as ReturnType<typeof cache.getCache>,
      );
      const request = vi.fn().mockResolvedValue({ data: interaction });
      const run = async (projectId: string, email: string) => {
        vi.mocked(googleUtil.getGoogleClient).mockResolvedValue({
          client: { email, request },
          projectId,
        });
        const provider = await loadApiProvider('vertex:gemini-3.8-flash', {
          options: { config: { projectId, expressMode: false } },
        });
        return provider.callApi('hello');
      };
      expect((await run('first', 'reader@example.com')).cached).toBe(false);
      expect((await run('first', 'reader@example.com')).cached).toBe(true);
      expect((await run('second', 'reader@example.com')).cached).toBe(false);
      expect((await run('first', 'editor@example.com')).cached).toBe(false);
      expect(request).toHaveBeenCalledTimes(3);
    });

    it('scopes Express replays to the provider instance and current configured key', async () => {
      vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(true);
      vi.spyOn(cache, 'getCache').mockReturnValue(
        new Map() as unknown as ReturnType<typeof cache.getCache>,
      );
      vi.mocked(fetchUtil.fetchWithProxy).mockImplementation(async () =>
        Response.json(interaction),
      );
      const load = () =>
        loadApiProvider('vertex:gemini-3.8-flash', { options: { config: { ...config } } });
      const first = await load();
      expect((await first.callApi('hello')).cached).toBe(false);
      expect((await first.callApi('hello')).cached).toBe(true);
      const second = await load();
      expect((await second.callApi('hello')).cached).toBe(false);
      (first as VertexChatProvider).config.apiKey = 'another';
      expect((await first.callApi('hello')).cached).toBe(false);
      expect(fetchUtil.fetchWithProxy).toHaveBeenCalledTimes(3);
    });

    it('preserves the GenerateContent route on a gateway', async () => {
      const provider = await loadApiProvider('google:gemini-3.8-flash', {
        env: { GOOGLE_API_HOST: 'gateway.example' },
        options: { config },
      });
      expect(await provider.callApi('hello')).toMatchObject({ output: 'hello' });
      expect(vi.mocked(cache.fetchWithCache).mock.calls[0][0]).toBe(
        'https://gateway.example/v1beta/models/gemini-3.8-flash:generateContent',
      );
    });

    it.each([
      'google:interactions:gemini-4-argon',
      'google:gemini-3.8-flash',
      'vertex:gemini-4-hydrogen',
    ])('skips transport when %s is already aborted', async (id) => {
      const provider = await loadApiProvider(id, { options: { config } });
      await expect(
        provider.callApi('hello', undefined, { abortSignal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(cache.fetchWithCache).not.toHaveBeenCalled();
      expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
    });

    it('halts explicit Interactions polling on cancellation', async () => {
      const controller = new AbortController();
      const provider = await loadApiProvider('google:interactions:gemini-3.8-flash', {
        options: { config },
      });
      vi.mocked(cache.fetchWithCache)
        .mockResolvedValueOnce(createMockFetchResponse({ id: 'active', status: 'in_progress' }))
        .mockImplementationOnce(async (_url, options) => {
          expect(options?.signal).toBe(controller.signal);
          controller.abort();
          throw controller.signal.reason;
        });
      await expect(
        provider.callApi('hello', undefined, { abortSignal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(cache.fetchWithCache).toHaveBeenCalledTimes(2);
    });

    it('reports an unsupported explicit stream before HTTP', async () => {
      const provider = await loadApiProvider('google:interactions:gemini-3.8-flash', {
        options: { config: { ...config, streaming: true } },
      });
      expect((await provider.callApi('hello')).error).toMatch(/:chat:/);
      expect(cache.fetchWithCache).not.toHaveBeenCalled();
    });
  });

  it.each(['google:gemini-2.5-flash', 'palm:gemini-2.5-flash'])(
    'evaluates %s through AI Studio',
    async (id) => {
      expect(
        GeminiProviderOptionsInputSchema.safeParse({ id, config: { apiKey: 'test-key' } }).success,
      ).toBe(true);
      const provider = await loadApiProvider(id, { options: { config: { apiKey: 'test-key' } } });

      expect(provider).toBeInstanceOf(AIStudioChatProvider);
      expect(await provider.callApi('hello')).toMatchObject({
        output: 'hello',
        tokenUsage: { prompt: 10, completion: 5, total: 15 },
      });
      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-goog-api-key': 'test-key' }),
        }),
        expect.any(Number),
        'json',
        false,
      );
      expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
    },
  );

  it.each(['vertex:gemini-2.5-flash', 'vertex:chat:gemini-2.5-flash'])(
    'evaluates %s through Vertex Express with an API key',
    async (id) => {
      const provider = await loadApiProvider(id, { options: { config: { apiKey: 'test-key' } } });

      expect(provider).toBeInstanceOf(VertexChatProvider);
      expect(await provider.callApi('hello')).toMatchObject({
        output: 'hello',
        tokenUsage: { prompt: 10, completion: 5, total: 15 },
      });
      expect(fetchUtil.fetchWithProxy).toHaveBeenCalledWith(
        expect.stringMatching(
          /\/v1\/publishers\/google\/models\/gemini-2\.5-flash:generateContent$/,
        ),
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-goog-api-key': 'test-key' }),
        }),
      );
      expect(googleUtil.getGoogleClient).not.toHaveBeenCalled();
    },
  );

  it('routes Nano Banana 2.1 to image generation and retains system instructions', async () => {
    const provider = await loadApiProvider('google:gemini-nano-banana-2.1', {
      options: {
        config: {
          apiKey: 'test-key',
          vertexai: false,
          systemInstruction: 'Use a blue background',
          imageSize: '2K',
        },
      },
    });
    vi.mocked(cache.fetchWithCache).mockResolvedValue(
      createMockFetchResponse({
        candidates: [
          { content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] } },
        ],
      }),
    );
    const response = await provider.callApi('Draw a circle');
    expect(response.images).toHaveLength(1);
    expect(
      JSON.parse(vi.mocked(cache.fetchWithCache).mock.calls[0][1]?.body as string),
    ).toMatchObject({
      systemInstruction: { parts: [{ text: 'Use a blue background' }] },
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: '2K' } },
    });
  });

  it.each([
    'google:gemini-3.8-flash-tts',
    'palm:gemini-3.8-flash-lite-tts',
    'vertex:gemini-3.8-flash-tts',
    'vertex:chat:gemini-3.8-flash-lite-tts',
  ])('preserves speech metadata, WAV bytes, and modern voice defaults through %s', async (id) => {
    const wav = Buffer.from('RIFF....WAVEfmt ....data....');
    const audioResponse = {
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 25,
        totalTokenCount: 35,
        candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 25 }],
      },
    };
    vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(audioResponse));
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(Response.json(audioResponse));
    const provider = await loadApiProvider(id, { options: { config: { apiKey: 'test-key' } } });
    const parts = [{ text: 'Hello.', speechMetadata: { style: 'cheerful', speaker: 'Narrator' } }];
    const response = await provider.callApi(JSON.stringify([{ role: 'user', parts }]));
    expect(response.error).toBeUndefined();
    expect(response.audio).toEqual({ data: wav.toString('base64'), format: 'wav' });
    expect(response.cost).toBeGreaterThan(0);
    const request = id.startsWith('vertex:')
      ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0]
      : vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(request[0]).toMatch(/:generateContent$/);
    if (id.startsWith('vertex:')) {
      expect(new URL(String(request[0])).hostname).toBe('aiplatform.googleapis.com');
    }
    expect(JSON.parse(request[1]?.body as string)).toMatchObject({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { voice: 'Kore' } },
      },
    });
  });

  it.each([
    'google:gemini-3.8-flash-lite-tts',
    'palm:gemini-3.8-flash-lite-tts',
    'vertex:gemini-3.8-flash-lite-tts',
  ])('selects the streaming endpoint and assembles PCM chunks for %s', async (id) => {
    const chunks = [Buffer.from([1, 0, 2, 0]), Buffer.from([3, 0, 4, 0])];
    const data = chunks.map((bytes) => ({
      candidates: [
        {
          content: {
            parts: [
              { inlineData: { mimeType: 'audio/pcm;rate=24000', data: bytes.toString('base64') } },
            ],
          },
        },
      ],
    }));
    data.push({
      usageMetadata: {
        promptTokenCount: 3,
        candidatesTokenCount: 5,
        totalTokenCount: 8,
        candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 5 }],
      },
    } as any);
    vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(data));
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(Response.json(data));
    const provider = await loadApiProvider(id, {
      options: { config: { apiKey: 'test-key', streaming: false } },
    });
    const response = await provider.callApi('Hello', {
      prompt: { raw: 'Hello', label: 'Hello', config: { streaming: true } },
      vars: {},
    });
    expect(response.error).toBeUndefined();
    const request = id.startsWith('vertex:')
      ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0]
      : vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(request[0]).toMatch(/:streamGenerateContent$/);
    const wav = Buffer.from(response.audio!.data!, 'base64');
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(44)).toEqual(Buffer.concat(chunks));
    expect(response.tokenUsage).toMatchObject({ prompt: 3, completion: 5, total: 8 });
    expect(response.cost).toBeGreaterThan(0);
  });

  it.each(
    [
      { source: 'provider config', config: { systemInstruction: 'Read warmly' } },
      {
        source: 'prompt config',
        promptConfig: { systemInstruction: 'Read warmly' },
      },
      {
        source: 'system turn',
        prompt: JSON.stringify([
          { role: 'system', content: 'Read warmly' },
          { role: 'user', content: 'Hello' },
        ]),
      },
      {
        source: 'native prompt envelope',
        prompt: JSON.stringify({
          system_instruction: { parts: [{ text: 'Read warmly' }] },
          contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        }),
      },
      {
        source: 'camel-case passthrough',
        config: { passthrough: { systemInstruction: { parts: [{ text: 'Read warmly' }] } } },
      },
      {
        source: 'snake-case passthrough',
        config: { passthrough: { system_instruction: { parts: [{ text: 'Read warmly' }] } } },
      },
    ].flatMap((testCase) =>
      ['vertex:gemini-3.8-flash-tts', 'vertex:chat:gemini-3.8-flash-lite-tts'].map((id) => ({
        id,
        ...testCase,
      })),
    ),
  )('rejects $source system instructions before $id transport', async ({ id, ...testCase }) => {
    const provider = await loadApiProvider(id, {
      options: { config: { apiKey: 'test-key', ...testCase.config } },
    });
    const prompt = testCase.prompt ?? 'Hello';
    const response = await provider.callApi(prompt, {
      prompt: { raw: prompt, label: prompt, config: testCase.promptConfig },
      vars: {},
    });
    expect(response.error).toContain('does not support system instructions');
    expect(response.error).toContain('speechMetadata.style');
    expect(response.output).toBeUndefined();
    expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
    expect(googleUtil.getGoogleClient).not.toHaveBeenCalled();
  });

  it('rejects Vertex TTS system instructions before resolving OAuth credentials', async () => {
    vi.mocked(googleUtil.getGoogleClient).mockResolvedValue({
      client: { request: vi.fn().mockResolvedValue({ data }) } as unknown as Awaited<
        ReturnType<typeof googleUtil.getGoogleClient>
      >['client'],
      projectId: 'test-project',
    });
    const provider = await loadApiProvider('vertex:gemini-3.8-flash-tts', {
      options: {
        config: {
          projectId: 'test-project',
          expressMode: false,
          systemInstruction: 'Read warmly',
        },
      },
    });
    expect((await provider.callApi('Hello')).error).toContain(
      'does not support system instructions',
    );
    expect(googleUtil.getGoogleClient).not.toHaveBeenCalled();
  });

  it('preserves Vertex text-model instructions and explicit TTS instruction clearing', async () => {
    vi.mocked(fetchUtil.fetchWithProxy).mockImplementation(async () => Response.json(data));
    const text = await loadApiProvider('vertex:gemini-2.5-flash', {
      options: { config: { apiKey: 'test-key', systemInstruction: 'Be concise' } },
    });
    expect((await text.callApi('Hello')).error).toBeUndefined();
    expect(
      JSON.parse(vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0][1]?.body as string),
    ).toMatchObject({ systemInstruction: { parts: [{ text: 'Be concise' }] } });

    const tts = await loadApiProvider('vertex:gemini-3.8-flash-tts', {
      options: {
        config: {
          apiKey: 'test-key',
          systemInstruction: 'Inherited instruction',
          passthrough: { systemInstruction: null },
        },
      },
    });
    expect((await tts.callApi('Hello')).error).toBeUndefined();
    expect(
      JSON.parse(vi.mocked(fetchUtil.fetchWithProxy).mock.calls[1][1]?.body as string),
    ).toHaveProperty('systemInstruction', null);
  });

  it.each([
    'google:gemini-3.8-flash-tts',
    'palm:gemini-3.8-flash-lite-tts',
    'vertex:gemini-3.8-flash-tts',
    'vertex:chat:gemini-3.8-flash-lite-tts',
  ])('preserves the documented two-speaker voice schema through %s', async (id) => {
    const vertex = id.startsWith('vertex:');
    const speakerVoiceConfigs = [
      {
        speaker: 'Joe',
        voiceConfig: vertex ? { voice: 'Puck' } : { prebuiltVoiceConfig: { voiceName: 'Puck' } },
      },
      {
        speaker: 'Jane',
        voiceConfig: vertex ? { voice: 'Kore' } : { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      },
    ];
    const provider = await loadApiProvider(id, {
      options: {
        config: {
          apiKey: 'test-key',
          generationConfig: { speechConfig: { multiSpeakerVoiceConfig: { speakerVoiceConfigs } } },
        },
      },
    });
    const parts = [
      { text: 'Hello, Jane.', speechMetadata: { speaker: 'Joe', style: 'cheerful' } },
      { text: 'Hello, Joe.', speechMetadata: { speaker: 'Jane', style: 'calm' } },
    ];
    expect(
      (await provider.callApi(JSON.stringify([{ role: 'user', parts }]))).error,
    ).toBeUndefined();
    const request = vertex
      ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls[0]
      : vi.mocked(cache.fetchWithCache).mock.calls[0];
    const body = JSON.parse(request[1]?.body as string);
    expect(body.contents).toEqual([{ role: 'user', parts }]);
    expect(body.generationConfig).toMatchObject({
      responseModalities: ['AUDIO'],
      speechConfig: { multiSpeakerVoiceConfig: { speakerVoiceConfigs } },
    });
    expect(body.generationConfig.speechConfig).not.toHaveProperty('voiceConfig');
  });

  it.each(['native', 'express', 'oauth'] as const)(
    'preserves prompt-owned image instructions on %s',
    async (mode) => {
      const data = {
        candidates: [
          {
            content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] },
            finishReason: 'STOP',
          },
        ],
      };
      vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(data));
      const request = vi.fn().mockResolvedValue({ data });
      vi.mocked(googleUtil.getGoogleClient).mockResolvedValue({
        client: { request } as unknown as Awaited<
          ReturnType<typeof googleUtil.getGoogleClient>
        >['client'],
        projectId: 'test-project',
      });
      const provider = await loadApiProvider('google:gemini-nano-banana-2.1', {
        options: {
          config: {
            vertexai: mode !== 'native',
            ...(mode === 'oauth'
              ? { projectId: 'test-project', expressMode: false }
              : { apiKey: 'test-key' }),
            systemInstruction: 'Provider instruction',
          },
        },
      });
      const result = await provider.callApi('Draw a bird', {
        vars: { shade: 'red' },
        prompt: {
          raw: 'Draw a bird',
          label: 'Draw',
          config: { systemInstruction: 'Use {{shade}} feathers' },
        },
      });
      expect(result.error).toBeUndefined();
      const body =
        mode === 'oauth'
          ? request.mock.calls[0][0].data
          : JSON.parse(vi.mocked(cache.fetchWithCache).mock.calls[0][1]?.body as string);
      expect(body.systemInstruction).toEqual({ parts: [{ text: 'Use red feathers' }] });
    },
  );

  it('uses OAuth when Vertex Express is explicitly disabled', async () => {
    const request = vi.fn().mockResolvedValue({ data });
    vi.mocked(googleUtil.getGoogleClient).mockResolvedValue({
      client: { request } as unknown as Awaited<
        ReturnType<typeof googleUtil.getGoogleClient>
      >['client'],
      projectId: 'test-project',
    });
    vi.spyOn(GoogleAuthManager, 'getOAuthClient').mockResolvedValue({
      client: { request } as unknown as Awaited<
        ReturnType<typeof googleUtil.getGoogleClient>
      >['client'],
      projectId: 'test-project',
    });
    const provider = await loadApiProvider('vertex:gemini-2.5-flash', {
      options: {
        config: {
          apiKey: 'test-key',
          projectId: 'test-project',
          region: 'global',
          expressMode: false,
        },
      },
    });

    expect(await provider.callApi('hello')).toMatchObject({ output: 'hello' });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-2.5-flash:generateContent',
        method: 'POST',
      }),
    );
    expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
  });

  it('preserves a Vertex Express HTTP 429 with no error body for the scheduler', async () => {
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(
      new Response(null, { status: 429, statusText: 'Resource Exhausted' }),
    );
    const provider = await loadApiProvider('vertex:gemini-2.5-flash', {
      options: { config: { apiKey: 'test-key' } },
    });

    const result = await provider.callApi('hello');
    expect(isProviderResponseRateLimited(result, undefined)).toBe(true);
  });

  it('returns Vertex Express API errors', async () => {
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(
      Response.json(
        { error: { message: 'invalid request' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    const provider = await loadApiProvider('vertex:gemini-2.5-flash', {
      options: { config: { apiKey: 'test-key' } },
    });

    expect(await provider.callApi('hello')).toEqual({
      error: 'API call error: 400 Bad Request: {"error":{"message":"invalid request"}}',
      metadata: { http: { status: 400, statusText: 'Bad Request' } },
    });
  });
});
