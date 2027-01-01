import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import {
  AIStudioChatProvider,
  getGoogleAiStudioProviders,
} from '../../../src/providers/google/ai.studio';
import * as googleUtil from '../../../src/providers/google/util';
import { getGoogleVertexProviders, VertexChatProvider } from '../../../src/providers/google/vertex';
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

describe('Gemini text API selection', () => {
  const data = {
    candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  };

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
    },
  };
  const load = (id: string, config = {}, alias?: string) =>
    loadApiProvider(id, { options: { id: alias, config: { apiKey: 'key', ...config } } });

  function lastRequest(id = 'google') {
    const calls = id.startsWith('vertex')
      ? vi.mocked(fetchUtil.fetchWithProxy).mock.calls
      : vi.mocked(cache.fetchWithCache).mock.calls;
    const [url, options] = calls[calls.length - 1];
    return { url, headers: options?.headers, body: JSON.parse(String(options?.body)) };
  }

  function enableCache() {
    vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(true);
    vi.spyOn(cache, 'getCache').mockReturnValue(
      new Map() as unknown as ReturnType<typeof cache.getCache>,
    );
  }

  function context(config: object, raw = 'hello') {
    return { vars: {}, prompt: { raw, label: 'test', config } };
  }

  const messages = `- role: system
  content: Cite a page.
- role: user
  content: What is the topic?
- role: assistant
  content: Biology.
- role: user
  parts:
    - text: Which chapter?
    - inlineData: { mimeType: application/pdf, data: YQ== }
    - inlineData: { mimeType: image/png, data: Yg== }`;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  beforeEach(() => {
    vi.stubEnv('VERTEX_REGION', '');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', '');
    const respond = (url: unknown) => (String(url).endsWith('/interactions') ? interaction : data);
    vi.mocked(cache.fetchWithCache).mockImplementation(async (url) =>
      createMockFetchResponse(respond(url)),
    );
    vi.mocked(fetchUtil.fetchWithProxy).mockImplementation(async (url) =>
      Response.json(respond(url)),
    );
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

  it.each([
    'google:gemini-3.8-flash',
    'google:gemini-helium',
    'vertex:gemini-helium',
    'google:gemini-4-carbon',
    'google:gemini-4-neon',
    'vertex:gemini-4-carbon',
    'vertex:gemini-4-neon',
    'palm:gemini-4-argon',
    'vertex:gemini-4-hydrogen',
    'google:interactions:gemini-3.8-flash',
  ])('sends YAML conversations and inline media to Interactions for %s', async (id) => {
    const config = { systemInstruction: 'Be brief.', maxOutputTokens: 256 };
    const provider = await load(id, config, 'grader');
    expect(provider.id()).toBe('grader');
    const overrides = {
      maxOutputTokens: 128,
      generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
    };
    const result = await provider.callApi(messages, context(overrides, messages));
    const { url, headers, body } = lastRequest(id);
    expect(url).toBe(
      id.startsWith('vertex:')
        ? 'https://aiplatform.googleapis.com/v1beta1/interactions'
        : 'https://generativelanguage.googleapis.com/v1beta/interactions',
    );
    expect(headers).toMatchObject({ 'x-goog-api-key': 'key' });
    expect(body).toEqual({
      model: id.split(':').at(-1),
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'What is the topic?' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Biology.' }] },
        {
          type: 'user_input',
          content: [
            { type: 'text', text: 'Which chapter?' },
            { type: 'document', mime_type: 'application/pdf', data: 'YQ==' },
            { type: 'image', mime_type: 'image/png', data: 'Yg==' },
          ],
        },
      ],
      ...(id.includes(':interactions:') ? { background: false, stream: false } : { store: false }),
      system_instruction: 'Be brief.\nCite a page.',
      generation_config: { max_output_tokens: 128, thinking_level: 'low' },
    });
    expect(result).toMatchObject({
      output: 'answer',
      tokenUsage: { prompt: 10, completion: 3, total: 15, completionDetails: { reasoning: 2 } },
      metadata: { thoughtSignatures: ['signature'] },
    });
    expect(result.cost).toBeGreaterThan(0);
  });

  it('uses the same routing policy for built-in Gemini text providers', async () => {
    const env = { GOOGLE_API_KEY: 'key' };
    const studio = getGoogleAiStudioProviders(env);
    const vertex = getGoogleVertexProviders(env);
    for (const [provider, expected] of [
      [studio.llmRubricProvider, 'answer'],
      [vertex.gradingProvider, 'answer'],
      [studio.gradingJsonProvider, 'hello'],
    ] as const) {
      expect((await provider.callApi('hello')).output).toBe(expected);
    }
  });

  it.each(['google', 'palm', 'vertex'])(
    'pins GenerateContent for %s:chat: and preserves its ID',
    async (prefix) => {
      const id = prefix + ':chat:gemini-4-argon';
      const provider = await load(id);
      expect(provider.id()).toBe(id);
      expect(await provider.callApi('hello')).toMatchObject({ output: 'hello' });
      expect(lastRequest(id).url).toMatch(/\/models\/gemini-4-argon:generateContent$/);
    },
  );

  it('chooses the API for each rendered prompt on a shared provider', async () => {
    const provider = await load('google:gemini-4-argon');
    const tools = [{ functionDeclarations: [{ name: 'lookup', description: 'Fetch a record' }] }];
    const schema = { type: 'OBJECT' };
    const generate = ':generateContent';
    const passthrough = { cachedContent: 'cache' };
    for (const [config, operation, fields] of [
      [{ streaming: true }, ':streamGenerateContent', {}],
      [{ tools }, generate, { tools }],
      [{ responseSchema: schema }, generate, { generationConfig: { response_schema: schema } }],
      [{ passthrough }, generate, passthrough],
      [{}, '/interactions', { store: false }],
    ] as const) {
      await provider.callApi('hello', context(config));
      const { url, body } = lastRequest();
      expect(String(url).endsWith(operation)).toBe(true);
      expect(body).toMatchObject(fields);
    }
  });

  it('sends stateful follow-ups outside the local cache', async () => {
    const provider = await load('google:gemini-3.8-flash', { previousInteractionId: 'parent' });
    expect(await provider.callApi('hello')).toMatchObject({
      metadata: { interactionId: 'i-123' },
    });
    expect(lastRequest().body).toMatchObject({
      store: true,
      previous_interaction_id: 'parent',
    });
    expect(vi.mocked(cache.fetchWithCache).mock.calls[0][4]).toBe(true);
  });

  it.each([
    ['google:gemini-3.8-flash', { previousInteractionId: 'parent', streaming: true }],
    ['vertex:gemini-4-argon', { store: true, responseSchema: { type: 'OBJECT' } }],
    ['google:chat:gemini-3.8-flash', { previousInteractionId: 'parent' }],
    ['vertex:chat:gemini-4-argon', { store: true }],
  ] as const)('rejects incompatible stored turns before sending %s', async (id, overrides) => {
    const provider = await load(id, overrides);
    expect((await provider.callApi('hello')).error).toContain('require Interactions');
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
  });

  it.each([undefined, { total_input_tokens: 10 }, { total_output_tokens: 2 }])(
    'keeps truncated output and reports only known usage for %j',
    async (usage) => {
      const provider = await load('google:gemini-4-argon');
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

  describe('binary Gemini grading', () => {
    const verdict = '{"pass":false,"reason":"partial"}';

    async function check(provider: Awaited<ReturnType<typeof load>>) {
      const { runAssertion } = await import('../../../src/assertions/index');
      for (const type of ['llm-rubric', 'not-llm-rubric'] as const) {
        const result = await runAssertion({
          assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
          test: { options: { provider } },
          providerResponse: { output: 'robin' },
        });
        expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
      }
    }

    it('rejects incomplete Interactions output', async () => {
      vi.mocked(cache.fetchWithCache).mockResolvedValue(
        createMockFetchResponse({
          ...interaction,
          status: 'incomplete',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: verdict }] }],
        }),
      );
      await check(await load('google:gemini-4-argon'));
    });

    it('keeps incomplete Vertex streams separate from non-streamed binary answers', async () => {
      enableCache();
      const id = 'vertex:chat:gemini-pro';
      const grading = { ...context({}), binaryRubric: true };
      const chunk = { candidates: [{ content: { parts: [{ text: verdict }] } }] };
      vi.mocked(fetchUtil.fetchWithProxy)
        .mockResolvedValueOnce(Response.json([chunk]))
        .mockResolvedValueOnce(Response.json(chunk));
      const streamed = await load(id, { streaming: true });
      const plain = await load(id);
      await streamed.callApi('hello', grading);
      const replay = await streamed.callApi('hello', grading);
      expect(replay).toMatchObject({ cached: true, finishReason: 'incomplete' });
      const direct = await plain.callApi('hello', grading);
      expect(direct.output).toBe(verdict);
      expect(direct.finishReason).toBeUndefined();
      expect(fetchUtil.fetchWithProxy).toHaveBeenCalledTimes(2);
    });

    it('keeps the Vertex token limit on replay without changing ordinary calls', async () => {
      enableCache();
      const provider = await load('vertex:chat:gemini-pro');
      vi.mocked(fetchUtil.fetchWithProxy).mockImplementation(async () =>
        Response.json({
          ...data,
          candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: verdict }] } }],
        }),
      );
      expect((await provider.callApi('hello')).finishReason).toBeUndefined();
      const grading = { ...context({}), binaryRubric: true };
      await expect(provider.callApi('hello', grading)).resolves.toMatchObject({
        output: verdict,
        finishReason: 'MAX_TOKENS',
      });
      await expect(provider.callApi('hello', grading)).resolves.toMatchObject({
        cached: true,
        finishReason: 'MAX_TOKENS',
      });
    });

    describe.each(['google:chat:gemini-pro', 'vertex:chat:gemini-pro'])('%s', (id) => {
      function respond(body: object) {
        vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(body));
        vi.mocked(fetchUtil.fetchWithProxy).mockImplementation(async () => Response.json(body));
      }

      it.each([false, true])(
        'separates thoughts from binary answers with streaming %s',
        async (streaming) => {
          enableCache();
          const thought = { thought: true, text: 'Checking' };
          const answer = { text: verdict };
          respond(
            streaming
              ? [
                  { candidates: [{ content: { parts: [thought] } }] },
                  {
                    candidates: [{ finishReason: 'STOP', content: { parts: [answer] } }],
                    usageMetadata: data.usageMetadata,
                  },
                ]
              : {
                  ...data,
                  candidates: [{ finishReason: 'STOP', content: { parts: [thought, answer] } }],
                },
          );
          const provider = await load(id, {
            streaming,
            generationConfig: { thinkingConfig: { includeThoughts: true } },
          });
          expect((await provider.callApi('hello')).output).toBe('Checking' + verdict);
          const { runAssertion } = await import('../../../src/assertions/index');
          for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
            const result = await runAssertion({
              assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
              test: { options: { provider } },
              providerResponse: { output: 'robin' },
            });
            expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'partial' });
          }
        },
      );

      it('never grades a thought as the final answer', async () => {
        respond({
          ...data,
          candidates: [
            { finishReason: 'STOP', content: { parts: [{ thought: true, text: verdict }] } },
          ],
        });
        await check(await load(id));
      });

      it('accepts a completed negative verdict for inverse grading', async () => {
        respond({
          ...data,
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: verdict }] } }],
        });
        const provider = await load(id);
        const { runAssertion } = await import('../../../src/assertions/index');
        await expect(
          runAssertion({
            assertion: { type: 'not-llm-rubric', gradingMode: 'binary', value: 'Names a bird' },
            test: { options: { provider } },
            providerResponse: { output: 'robin' },
          }),
        ).resolves.toMatchObject({ pass: true, score: 1, reason: 'partial' });
      });

      it('rejects an unterminated verdict stream without changing ordinary output', async () => {
        enableCache();
        respond([
          { candidates: [{ content: { parts: [{ text: verdict }] } }] },
          { usageMetadata: data.usageMetadata },
        ]);
        const provider = await load(id, { streaming: true });
        expect((await provider.callApi('hello')).output).toBe(verdict);
        await check(provider);
      });

      it('accepts a separate STOP chunk followed by usage', async () => {
        respond([
          { candidates: [{ content: { parts: [{ text: verdict }] } }] },
          { candidates: [{ finishReason: 'STOP' }] },
          { usageMetadata: data.usageMetadata },
        ]);
        const provider = await load(id, { streaming: true });
        const result = await provider.callApi('hello', { ...context({}), binaryRubric: true });
        expect(result.output).toBe(verdict);
        expect(result.finishReason).toBeUndefined();
      });

      it('rejects text followed by a token limit', async () => {
        respond([
          { candidates: [{ content: { parts: [{ text: verdict }] } }] },
          { candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: data.usageMetadata },
        ]);
        await check(await load(id, { streaming: true }));
      });

      it.each([false, true])(
        'grades only the answer after code execution with streaming %s',
        async (streaming) => {
          enableCache();
          const trace = [
            { text: 'Checking...' },
            { executableCode: { language: 'PYTHON', code: 'print(1)' } },
            { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
          ];
          const answer = [{ text: verdict.slice(0, 10) }, { text: verdict.slice(10) }];
          respond(
            streaming
              ? [
                  { candidates: [{ content: { parts: trace } }] },
                  {
                    candidates: [{ finishReason: 'STOP', content: { parts: answer } }],
                    usageMetadata: data.usageMetadata,
                  },
                ]
              : {
                  ...data,
                  candidates: [{ finishReason: 'STOP', content: { parts: [...trace, ...answer] } }],
                },
          );
          const provider = await load(id, { streaming, tools: [{ codeExecution: {} }] });
          expect((await provider.callApi('hello')).output).toEqual([
            ...trace,
            ...(streaming ? [{ text: verdict }] : answer),
          ]);
          const grading = { ...context({}), binaryRubric: true };
          const result = await provider.callApi('hello', grading);
          expect(result.output).toBe(verdict);
          expect(result.metadata?.codeExecution).toEqual(trace);
          const replay = await provider.callApi('hello', grading);
          expect(replay.output).toBe(verdict);
          if (id.startsWith('vertex:')) {
            expect(replay.cached).toBe(true);
          }
          const { runAssertion } = await import('../../../src/assertions/index');
          for (const type of ['llm-rubric', 'not-llm-rubric'] as const) {
            const result = await runAssertion({
              assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
              test: { options: { provider } },
              providerResponse: { output: 'robin' },
            });
            expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'partial' });
          }
        },
      );

      it('rejects a verdict before a trailing execution result', async () => {
        respond({
          ...data,
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { text: verdict },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: verdict } },
                ],
              },
            },
          ],
        });
        await check(await load(id));
      });

      it('keeps mixed media out of a post-execution verdict', async () => {
        respond({
          ...data,
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  { inlineData: { mimeType: 'image/png', data: 'AQ==' } },
                  { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } },
                  { text: verdict },
                ],
              },
            },
          ],
        });
        await check(await load(id));
      });

      it.each([false, true])(
        'rejects JSON callback results with array envelope %s',
        async (array) => {
          enableCache();
          const lookup = vi.fn().mockResolvedValue(verdict);
          const call = { functionCall: { name: 'lookup', args: {} } };
          const text = JSON.stringify(array ? [call] : call);
          respond({
            ...data,
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }],
          });
          const provider = await load(id, { functionToolCallbacks: { lookup } });
          const ordinary = await provider.callApi('hello');
          expect(ordinary.output).toBe(verdict);
          expect(ordinary.finishReason).toBeUndefined();
          await check(provider);
          expect(lookup).toHaveBeenCalled();
        },
      );

      it('rejects a callback result even with STOP', async () => {
        const lookup = vi.fn().mockResolvedValue(verdict);
        respond({
          ...data,
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ functionCall: { name: 'lookup', args: {} } }],
              },
            },
          ],
        });
        await check(await load(id, { functionToolCallbacks: { lookup } }));
        expect(lookup).toHaveBeenCalled();
      });
    });
  });

  it('preserves Vertex safety feedback for guardrails assertions in an assertion set', async () => {
    const provider = await load('vertex:gemini-4-argon');
    vi.mocked(fetchUtil.fetchWithProxy).mockResolvedValue(
      Response.json({ promptFeedback: { blockReason: 'SAFETY' } }),
    );
    const test = { vars: {}, assert: [{ type: 'assert-set', assert: [{ type: 'guardrails' }] }] };
    const result = await provider.callApi('hello', { ...context({}), test });
    expect(result.guardrails).toMatchObject({ flagged: true, flaggedInput: true });
    expect(lastRequest('vertex').url).toMatch(/:generateContent$/);
  });

  it('scopes cached Vertex interactions to the project and account', async () => {
    enableCache();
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
    expect(googleUtil.getGoogleClient).toHaveBeenCalledTimes(4);
  });

  it('scopes AI Studio cache keys to the instance, credentials and rendered request', async () => {
    const first = await load('google:gemini-3.8-flash');
    async function key(provider = first, prompt = 'hello') {
      await provider.callApi(prompt);
      const calls = vi.mocked(cache.fetchWithCache).mock.calls;
      const options = calls[calls.length - 1][4];
      return typeof options === 'object' ? options.cacheKey : undefined;
    }
    const original = await key();
    expect(original).toBeDefined();
    expect(await key()).toBe(original);
    expect(await key(first, 'world')).not.toBe(original);
    expect(await key(await load('google:gemini-3.8-flash'))).not.toBe(original);
    (first as AIStudioChatProvider).config.apiKey = 'another';
    expect(await key()).not.toBe(original);
  });

  it('replays the Vertex interaction price for the effective rates', async () => {
    enableCache();
    const provider = await load('vertex:gemini-3.8-flash');
    const run = (cost: number) => provider.callApi('hello', context({ cost }));
    expect(await run(1)).toMatchObject({ cost: 15, cached: false });
    expect(await run(2)).toMatchObject({ cost: 30, cached: false });
    expect(await run(1)).toMatchObject({ cost: 15, cached: true });
  });

  it('scopes Express replays to the provider instance and current configured key', async () => {
    enableCache();
    const first = await load('vertex:gemini-3.8-flash');
    expect((await first.callApi('hello')).cached).toBe(false);
    expect((await first.callApi('hello')).cached).toBe(true);
    const second = await load('vertex:gemini-3.8-flash');
    expect((await second.callApi('hello')).cached).toBe(false);
    (first as VertexChatProvider).config.apiKey = 'another';
    expect((await first.callApi('hello')).cached).toBe(false);
    expect(fetchUtil.fetchWithProxy).toHaveBeenCalledTimes(3);
  });

  it('preserves the GenerateContent route on a gateway', async () => {
    const provider = await loadApiProvider('google:gemini-3.8-flash', {
      env: { GOOGLE_API_HOST: 'gateway.example' },
      options: { config: { apiKey: 'key' } },
    });
    expect(await provider.callApi('hello')).toMatchObject({ output: 'hello' });
    expect(lastRequest().url).toBe(
      'https://gateway.example/v1beta/models/gemini-3.8-flash:generateContent',
    );
  });

  it.each([
    'google:interactions:gemini-4-argon',
    'google:gemini-3.8-flash',
    'vertex:gemini-4-hydrogen',
  ])('skips transport when %s is already aborted', async (id) => {
    const provider = await load(id);
    await expect(
      provider.callApi('hello', undefined, { abortSignal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
    expect(fetchUtil.fetchWithProxy).not.toHaveBeenCalled();
  });

  it('halts explicit Interactions polling on cancellation', async () => {
    const controller = new AbortController();
    const provider = await load('google:interactions:gemini-3.8-flash');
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
    const provider = await load('google:interactions:gemini-3.8-flash', { streaming: true });
    expect((await provider.callApi('hello')).error).toMatch(/:chat:/);
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
  });
});
