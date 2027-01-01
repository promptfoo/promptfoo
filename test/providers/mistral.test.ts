import path from 'node:path';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, getCache, withCacheEnabled, withCacheNamespace } from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import {
  MistralChatCompletionProvider,
  MistralEmbeddingProvider,
} from '../../src/providers/mistral';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createChatCompletion } from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { installTracerSpy } from './openai/tracing';

const http = mockHttp('MISTRAL_');
const request = () => http.mock.lastCall![0];
const reply = (data: unknown) => http.mockResolvedValueOnce(Response.json(data));
const chatRoute = 'mistral:mistral-large-latest';
const embeddingRoute = 'mistral:embedding';
const secret = 'Sensitive input sk-mistral-secret';
const apiKey = 'sk-mistral-tenant-a';
const apiBaseUrl = 'https://shared.mistral.example/path';
const embedding = [0.1, 0.2, 0.3];
function vector(values: number[], tokens = 5) {
  return { data: [{ embedding: values }], usage: { total_tokens: tokens, prompt_tokens: tokens } };
}

async function expectDefaultRequest(path: string, body: object) {
  const sent = request();
  expect(sent.url).toBe('https://api.mistral.ai/v1' + path);
  expect(sent.method).toBe('POST');
  expect(sent.headers.get('authorization')).toBe('Bearer ' + apiKey);
  expect(sent.headers.get('content-type')).toBe('application/json');
  expect(await sent.json()).toMatchObject(body);
}

beforeEach(() => mockProcessEnv({ MISTRAL_API_KEY: apiKey }));
aroundEach((run) => withFetchRetryContext(0, run));
afterEach(async () => {
  vi.restoreAllMocks();
  await clearCache();
});

describe('Mistral chat', () => {
  it('sends rendered tools and image messages with effective chat options and traces the overrides', async () => {
    const messages = [
      { role: 'system', content: 'Read the label.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'How many?' },
          {
            type: 'image_url',
            image_url: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=',
          },
        ],
      },
    ];
    const options = {
      top_p: 0,
      random_seed: 0,
      max_tokens: 0,
      tool_choice: 'any',
      parallel_tool_calls: false,
      prompt_cache_key: 'shared-prefix-1',
      frequency_penalty: 0.25,
      presence_penalty: 0.5,
      stop: ['END'],
      n: 2,
      safe_prompt: false,
      prompt_mode: null,
      reasoning_effort: 'high',
      prediction: { type: 'content', content: 'Expected completion' },
      metadata: { requestId: 'abc-123' },
      guardrails: [{ block_on_error: true }],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'answer',
          schema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer'],
          },
        },
      },
    };
    const overrides = { temperature: 0.7 };
    const provider = await loadApiProvider('mistral:chat:mistral-medium-3-5', {
      options: {
        id: 'label-reader',
        config: {
          ...options,
          temperature: 0.3,
          tools: 'file://{{toolPath}}',
          apiHost: 'custom.example',
        },
      },
    });
    const raw = JSON.stringify(messages);
    const spans = installTracerSpy();
    reply(createChatCompletion('answer', 10, 3, 7));
    await provider.callApi(raw, {
      vars: {
        toolPath: path.resolve(import.meta.dirname, '../../examples/mistral/tools/calculate.yaml'),
      },
      prompt: { raw, label: 'labels', config: overrides },
      testIdx: 0,
    });
    expect(request().url).toBe('https://custom.example/v1/chat/completions');
    expect(await request().json()).toMatchObject({
      model: 'mistral-medium-3-5',
      messages,
      ...options,
      ...overrides,
      tools: [
        {
          type: 'function',
          function: { name: 'calculate', parameters: { required: ['operation', 'a', 'b'] } },
        },
      ],
    });
    expect(spans[0].attributes).toMatchObject({
      'gen_ai.provider.name': 'mistral_ai',
      'gen_ai.request.model': 'mistral-medium-3-5',
      'gen_ai.request.max_tokens': 0,
      'gen_ai.request.top_p': 0,
      'gen_ai.request.temperature': 0.7,
      'gen_ai.usage.input_tokens': 3,
      'gen_ai.usage.output_tokens': 7,
      'promptfoo.provider.id': 'label-reader',
      'promptfoo.test.index': 0,
    });
  });

  async function quote(model: string, prompt = 400, completion = 600, rates = {}) {
    reply(createChatCompletion('ok', prompt + completion, prompt, completion));
    const provider = await loadApiProvider('mistral:' + model);
    const result = await withCacheEnabled(false, () =>
      provider.callApi('quote', {
        vars: {},
        prompt: { raw: 'quote', label: 'quote', config: rates },
      }),
    );
    expect(result.cached).toBe(false);
    expect((await request().json()).model).toBe(model);
    return result.cost;
  }

  it.each<[string, number, number?, number?]>([
    ['mistral-5-nano', 0.000222],
    ['mistral-5-0-nano', 0.000222],
    ['mistral-5-flash', 0.000444],
    ['mistral-5-0-flash', 0.000444],
    ['mistral-large-4-0', 0.00154],
    ['mistral-large-4', 0.00154],
    ['mistral-large', 0.00154],
    ['zai-glm-5-4', 0.0032],
    ['zai-glm-5-3-flash', 0.00036],
    ['deepseek-v4-1-flash-1017', 0.00084],
    ['magistral-medium-latest', 0.0038],
    ['ministral-14b-latest', 0.0002],
    ['pixtral-12b', 0.0003, 800, 1200],
    ['magistral-small-2509', 0.0014, 100, 900],
    // mistral-small-latest -> Mistral Small 4 (mistral-small-2603): $0.15/$0.60
    ['mistral-small-latest', 0.00042],
    // magistral-small-latest -> deprecated Magistral Small 1.2 (2509): $0.50/$1.50
    ['magistral-small-latest', 0.0011],
    // mistral-medium-latest -> Mistral Medium 3.5: $1.50/$7.50
    ['mistral-medium-latest', 0.0051],
    // bare mistral-medium was verified live as a Mistral Medium 3.5 alias: $1.50/$7.50
    ['mistral-medium', 0.0051],
    // version aliases that also resolve to Mistral Medium 3.5
    ['mistral-medium-3-5', 0.0051],
    ['mistral-medium-3.5', 0.0051],
    ['mistral-medium-2604', 0.0051],
    // Leanstral 1.5 is free during its public preview.
    ['labs-leanstral-1-5', 0],
    // Voxtral Small token pricing excludes its separate per-audio-minute charge.
    ['voxtral-small-2507', 0.00022],
    ['voxtral-small-latest', 0.00022],
    // Mistral Code product aliases resolve to Codestral: $0.30/$0.90
    ['mistral-code-latest', 0.00066],
    // Devstral 2 agent alias: $0.40/$2.00
    ['mistral-code-agent-latest', 0.00136],
    // Z.ai GLM 5.3 hosted by Mistral: $1.40/$4.40
    ['zai-glm-5-3', 0.0032],
    ['zai-glm-5', 0.0032],
    ['zai-glm-latest', 0.0032],
  ])('tracks catalog pricing for %s', async (model, expected, prompt, completion) => {
    const warnings = vi.spyOn(logger, 'warn');
    expect(await quote(model, prompt, completion)).toBeCloseTo(expected, 9);
    expect(warnings).not.toHaveBeenCalled();
  });

  it('keeps a local price override out of subsequent catalog charges for latest and pinned Large models', async () => {
    const latest = 'mistral-large-latest';
    expect(await quote(latest, 400, 600, { inputCost: 0, outputCost: 0.00001 })).toBeCloseTo(
      0.006,
      9,
    );
    expect(await quote('mistral-large-2512')).toBeCloseTo(0.0011, 9);
    expect(await quote(latest)).toBeCloseTo(0.00154, 9);
  });

  it.each([
    { cached: 200, rates: {}, expected: 0.000407 },
    { cached: 200, rates: { inputCost: 1e-6 }, expected: 0.00076 },
    { cached: 200, rates: { cost: 1e-6, cacheReadCost: 0 }, expected: 0.0008 },
    { cached: 500, rates: {}, expected: 0.00037 },
  ])(
    'prices Mistral prompt-cache hits separately from local replays ($expected)',
    async ({ cached, rates, expected }) => {
      reply({
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 400,
          completion_tokens: 600,
          total_tokens: 1000,
          prompt_tokens_details: { cached_tokens: cached },
        },
      });
      const provider = new MistralChatCompletionProvider('mistral-5-0-flash', {
        config: { ...rates, reasoning_effort: 'low' },
      });
      const result = await provider.callApi('quote');
      expect(result).toMatchObject({
        cached: false,
        tokenUsage: {
          prompt: 400,
          completionDetails: { cacheReadInputTokens: Math.min(400, cached) },
        },
        cost: expect.closeTo(expected, 9),
      });
      expect(await request().json()).toMatchObject({ reasoning_effort: 'low' });
      expect(await provider.callApi('quote')).toMatchObject({ cached: true, cost: result.cost });
      const replay = await new MistralChatCompletionProvider('mistral-5-0-flash', {
        config: { reasoning_effort: 'low', cost: 0, cacheReadCost: 1e-6 },
      }).callApi('quote');
      expect(replay.cost).toBeCloseTo(Math.min(400, cached) * 1e-6, 10);
      expect(http).toHaveBeenCalledOnce();
    },
  );

  it('accepts unlisted model IDs and uses explicit rates when provided', async () => {
    expect(await quote('future-model')).toBeUndefined();
    expect(
      await quote('future-model', 400, 600, { inputCost: 1e-6, outputCost: 2e-6 }),
    ).toBeCloseTo(0.0016, 9);
  });

  it.each<[string, number | undefined, number?]>([
    ['60', 0.00422],
    ['60', 0.004, 0],
    ['7.5', 0.00072],
    ['0', 0.00022],
    ['null', 0.00022],
    ['-1', undefined],
    ['1e999', undefined],
    [String(Number.MAX_VALUE), undefined, Number.MAX_VALUE / 1400.01],
    ['"60"', undefined],
  ])('prices Voxtral audio seconds %s at %s', async (seconds, cost, override) => {
    http.mockResolvedValueOnce(
      new Response(`{
        "choices": [{"message": {"content": "Audio summary"}}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 400, "prompt_audio_seconds": ${seconds}}
      }`),
    );
    const provider = new MistralChatCompletionProvider('voxtral-small-2507', {
      config: { cost: override },
    });
    const first = await provider.callApi('Summarize the input');
    expect(first.output).toBe('Audio summary');
    expect(first.cost).toEqual(cost === undefined ? undefined : expect.closeTo(cost, 8));
    const replay = await provider.callApi('Summarize the input');
    expect(replay.cached).toBe(true);
    expect(replay.cost).toBe(first.cost);
    expect(http).toHaveBeenCalledOnce();
  });

  const toolCalls = [
    {
      id: 'call_123',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"location":"Tokyo"}' },
    },
  ];
  const withTools = { content: 'I will search for that.', tool_calls: toolCalls };
  const reasoning = [
    { type: 'thinking', thinking: [{ type: 'text', text: 'Internal reasoning' }] },
    { type: 'text', text: 'Final' },
    { type: 'text', text: ' answer' },
  ];
  const cited = [...reasoning, { type: 'citation', url: 'https://example.com' }];
  it.each([
    ['tool calls alone', { content: null, tool_calls: toolCalls }, toolCalls],
    ['the full message when text accompanies tool calls', withTools, withTools],
    ['text when the tool list is empty', { content: 'text', tool_calls: [] }, 'text'],
    ['only the answer for reasoning chunks', { content: reasoning }, 'Final answer'],
    ['all chunks when citations are present', { content: cited }, cited],
  ])('returns %s', async (_, message, expected) => {
    reply({ choices: [{ message }] });
    const result = await new MistralChatCompletionProvider('mistral-tiny').callApi('prompt');
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual(expected);
  });

  it('returns every paid choice after increasing n on the same prompt', async () => {
    const choices = [
      { index: 0, message: { content: 'First response' }, finish_reason: 'length' },
      { index: 1, message: { content: 'Second response' }, finish_reason: 'stop' },
    ];
    reply(createChatCompletion('Single response', 30, 10, 20));
    reply({ choices, usage: { total_tokens: 30, prompt_tokens: 10, completion_tokens: 20 } });
    const provider = await loadApiProvider(chatRoute, {
      options: {
        config: {
          tools: [{ type: 'function', function: { name: '{{operation}}' } }],
        },
      },
    });
    const call = (n: number) =>
      provider.callApi('prompt', {
        prompt: { raw: 'prompt', label: 'prompt', config: { n } },
        vars: { operation: 'calculate' },
      });
    expect((await call(1)).output).toBe('Single response');
    const expected = {
      output: 'First response',
      finishReason: 'length',
      metadata: { choices },
      cost: expect.closeTo(0.000049, 10),
    };
    expect(await call(2)).toMatchObject({ ...expected, cached: false });
    expect(await request().json()).toMatchObject({
      n: 2,
      tools: [{ type: 'function', function: { name: 'calculate' } }],
    });
    expect(await call(2)).toMatchObject({ ...expected, cached: true });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('reads stored usage without request counts after a module reload', async () => {
    const options = { config: { apiKey, apiBaseUrl } };
    const write = vi.spyOn(getCache(), 'set');
    reply(createChatCompletion('fresh'));
    await new MistralChatCompletionProvider('mistral-tiny', options).callApi(secret);
    const [key] = write.mock.calls[0];
    vi.resetModules();
    const cache = await import('../../src/cache');
    const { MistralChatCompletionProvider: Reloaded } = await import('../../src/providers/mistral');
    const stored = {
      output: 'Cached output',
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
      cost: 0.000005,
    };
    await cache.getCache().set(key, stored);
    expect(await new Reloaded('mistral-tiny', options).callApi(secret)).toEqual({
      ...stored,
      cached: true,
      tokenUsage: { ...stored.tokenUsage, cached: 10, numRequests: 0, incurredTokenUsage: {} },
    });
    expect(http).toHaveBeenCalledOnce();
  });

  it('shares an in-flight request only within its namespace, even with caching disabled', async () => {
    const provider = await loadApiProvider(chatRoute);
    reply(createChatCompletion('Tenant A output'));
    reply(createChatCompletion('Tenant B output'));
    const call = (tenant: string) => withCacheNamespace(tenant, () => provider.callApi(secret));
    const responses = await withCacheEnabled(false, () =>
      Promise.all([call('a'), call('a'), call('b')]),
    );
    expect(responses.map(({ cached }) => cached)).toEqual([false, true, false]);
    expect(responses.map(({ output }) => output)).toEqual([
      'Tenant A output',
      'Tenant A output',
      'Tenant B output',
    ]);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('recovers from a transport failure and a rejected completion on the same input', async () => {
    const provider = await loadApiProvider(chatRoute);
    http.mockRejectedValueOnce(new Error('offline'));
    reply({ error: 'declined' });
    reply(createChatCompletion('Recovered'));
    expect((await provider.callApi(secret)).error).toContain('offline');
    expect((await provider.callApi(secret)).error).toContain('declined');
    expect((await provider.callApi(secret)).output).toBe('Recovered');
  });

  it('surfaces HTTP status and structured error details on rejected chat completions', async () => {
    const provider = await loadApiProvider(chatRoute);
    http.mockResolvedValueOnce(
      Response.json(
        { message: 'Unauthorized', request_id: 'req-1' },
        { status: 401, statusText: 'Unauthorized' },
      ),
    );
    const unauthorized = await provider.callApi(secret);
    expect(unauthorized.error).toContain('Mistral API error: 401 Unauthorized');
    expect(unauthorized.error).toContain('Unauthorized');
    expect(unauthorized.error).not.toContain('Malformed response data');

    reply({
      error: {
        message: 'Invalid model',
        type: 'invalid_request_error',
        code: 'model_not_found',
      },
    });
    const structured = await provider.callApi(secret);
    expect(structured.error).toContain('Invalid model');
    expect(structured.error).not.toContain('[object Object]');
    reply({ error: { context: 'private context' } });
    expect((await provider.callApi(secret)).error).toBe('API call error: Unknown Mistral error');

    http.mockResolvedValueOnce(Response.json(null, { status: 502, statusText: 'Bad Gateway' }));
    const nullBody = await provider.callApi(secret);
    expect(nullBody.error).toBe('Mistral API error: 502 Bad Gateway');
  });

  it('redacts the configured key if the gateway echoes it in an error', async () => {
    const provider = await loadApiProvider(chatRoute, {
      options: { config: { apiKey: `${apiKey} ` } },
    });
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: `Invalid bearer ${apiKey}` } },
        { status: 422, statusText: apiKey },
      ),
    );
    const result = await provider.callApi(secret);
    expect(request().headers.get('authorization')).toBe(`Bearer ${apiKey}`);
    expect(result.error).toContain('422');
    expect(result.error).toContain('Invalid bearer');
    expect(result.error).not.toContain(apiKey);
  });

  it('uses a top-level error message without serializing unrelated response fields', async () => {
    const provider = await loadApiProvider(chatRoute);
    http.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'limit' }, message: 'Quota exhausted', context: secret },
        { status: 422 },
      ),
    );
    const result = await provider.callApi(secret);
    expect(result.error).toBe('Mistral API error: 422: Quota exhausted');
    http.mockResolvedValueOnce(Response.json({ error: { code: 'limit' } }, { status: 429 }));
    expect((await provider.callApi(secret)).error).toContain('HttpRateLimitError');
  });

  it('loads the unqualified chat selector and replays usage for plain text', async () => {
    const provider = await loadApiProvider(chatRoute);
    expect(provider.id()).toBe(chatRoute);
    reply(createChatCompletion('Generated secret response', 10, 3, 7));
    const fresh = await provider.callApi(secret);
    expect(fresh).toEqual({
      output: 'Generated secret response',
      tokenUsage: { total: 10, prompt: 3, completion: 7, numRequests: 1 },
      cost: expect.closeTo(0.0000168, 12),
      cached: false,
    });
    await expectDefaultRequest('/chat/completions', {
      model: 'mistral-large-latest',
      messages: [{ role: 'user', content: secret }],
      top_p: 1,
      max_tokens: 1024,
    });
    expect(await provider.callApi(secret)).toMatchObject({
      output: fresh.output,
      cost: fresh.cost,
      cached: true,
      tokenUsage: { total: 10, prompt: 3, completion: 7, cached: 10 },
    });
    expect(http).toHaveBeenCalledOnce();
  });
});

describe('Mistral embeddings', () => {
  it('routes Codestral embeddings independently of the provider ID', async () => {
    const route = 'mistral:embedding:codestral-embed';
    const canonical = await loadApiProvider(route);
    expect(canonical.id()).toBe(route);
    const provider = await loadApiProvider(route, {
      options: { id: 'custom-embedding', config: { apiBaseUrl: 'https://custom.example/path' } },
    });
    expect(provider.id()).toBe('custom-embedding');
    reply(vector(embedding, 1000));
    expect(await provider.callEmbeddingApi!('code')).toMatchObject({
      embedding,
      cost: expect.closeTo(0.00015, 9),
    });
    expect(request().url).toBe('https://custom.example/path/embeddings');
    expect(await request().json()).toEqual({ model: 'codestral-embed', input: 'code' });
  });

  it('warns and sends the selected unknown embedding model', async () => {
    const warnings = vi.spyOn(logger, 'warn');
    const provider = await loadApiProvider('mistral:embedding:not-a-real-embed');
    reply(vector(embedding));
    await provider.callEmbeddingApi!('text');
    expect((await request().json()).model).toBe('not-a-real-embed');
    expect(warnings).toHaveBeenCalledWith(
      expect.stringContaining('unknown Mistral embedding model'),
    );
  });

  it('surfaces HTTP and transport errors and recovers on the same input', async () => {
    const provider = new MistralEmbeddingProvider();
    http.mockResolvedValueOnce(
      Response.json(
        { message: 'Unauthorized', request_id: 'req-1' },
        { status: 401, statusText: 'Unauthorized' },
      ),
    );
    expect((await provider.callApi('text')).error).toContain(
      'Mistral embeddings API error: 401 Unauthorized',
    );
    http.mockRejectedValueOnce(new Error('offline'));
    await expect(provider.callEmbeddingApi('text')).rejects.toThrow('offline');
    reply(vector(embedding));
    expect((await provider.callEmbeddingApi('text')).embedding).toEqual(embedding);
  });

  it('replays vectors with their usage through both embedding APIs', async () => {
    const provider = await loadApiProvider(embeddingRoute);
    expect(provider.id()).toBe('mistral:embedding:mistral-embed');
    reply(vector(embedding));
    const fresh = await provider.callEmbeddingApi!(secret);
    expect(fresh).toEqual({
      embedding,
      tokenUsage: { total: 5, prompt: 5, completion: 0, numRequests: 1 },
      cost: expect.closeTo(0.0000005, 12),
    });
    await expectDefaultRequest('/embeddings', { model: 'mistral-embed', input: secret });
    const plural = await loadApiProvider('mistral:embeddings:mistral-embed');
    expect(plural.id()).toBe('mistral:embedding:mistral-embed');
    const cached = await plural.callEmbeddingApi!(secret);
    expect(cached.tokenUsage).toEqual({
      ...fresh.tokenUsage,
      cached: 5,
      numRequests: 0,
      incurredTokenUsage: {},
    });
    expect(cached).toMatchObject({ embedding, cached: true, cost: fresh.cost });
    expect(await provider.callApi(secret)).toEqual({
      output: JSON.stringify(embedding),
      tokenUsage: cached.tokenUsage,
      cost: cached.cost,
      cached: true,
    });
    expect(http).toHaveBeenCalledOnce();
  });
});

describe.each([
  [
    chatRoute,
    '/chat/completions',
    (values: number[]) => createChatCompletion(JSON.stringify(values)),
  ],
  [embeddingRoute, '/embeddings', vector],
] as const)('%s cache', (route, path, response) => {
  it('isolates private responses by input, endpoint and resolved credential', async () => {
    const debug = vi.spyOn(logger, 'debug');
    const write = vi.spyOn(getCache(), 'set');
    const otherKey = 'sk-mistral-tenant-b';
    const explicitKey = 'sk-mistral-override';
    const call = async (
      input: string,
      { endpoint = apiBaseUrl, key = apiKey, override = '' } = {},
    ) => {
      const provider = await loadApiProvider(route, {
        options: {
          config: { apiBaseUrl: endpoint, apiKey: override },
          env: { MISTRAL_API_KEY: key },
        },
      });
      return provider.callApi(input);
    };
    for (const values of [embedding, [2], [3], [4], [5]]) {
      reply(response(values));
    }
    const output = JSON.stringify(embedding);
    expect((await call(secret)).output).toBe(output);
    expect(request().url).toBe(apiBaseUrl + path);
    expect((await call('other input')).output).toBe('[2]');
    expect((await call(secret, { endpoint: 'https://other.example' })).output).toBe('[3]');
    expect((await call(secret, { key: otherKey })).output).toBe('[4]');
    expect(request().headers.get('authorization')).toBe('Bearer ' + otherKey);
    expect((await call(secret, { override: explicitKey })).output).toBe('[5]');
    expect(request().headers.get('authorization')).toBe('Bearer ' + explicitKey);
    expect(await request().text()).not.toContain(explicitKey);
    expect(await call(secret)).toMatchObject({ cached: true, output });
    expect(http).toHaveBeenCalledTimes(5);
    const keys = write.mock.calls.map(([key]) => key);
    expect(keys).toHaveLength(5);
    expect(JSON.stringify(keys)).not.toContain('shared.mistral.example');
    const logged = JSON.stringify([keys, debug.mock.calls]);
    expect(logged).not.toMatch(/Sensitive input|sk-mistral-/);
    expect(logged).not.toContain(output);
  });

  it('does not incur a charge after cancellation', async () => {
    const provider = await loadApiProvider(route);
    const abortSignal = AbortSignal.abort(new Error('cancelled'));
    await expect(provider.callApi(secret, undefined, { abortSignal })).rejects.toThrow('cancelled');
    expect(http).not.toHaveBeenCalled();
  });

  it('does not share a request when explicitly sampling again', async () => {
    const provider = await loadApiProvider(route);
    reply(response([1]));
    reply(response([2]));
    const sample = () =>
      provider.callApi(secret, { bustCache: true, vars: {}, prompt: { raw: '', label: '' } });
    expect(await Promise.all([sample(), sample()])).toMatchObject([
      { output: '[1]' },
      { output: '[2]' },
    ]);
  });

  it('bypasses stored responses and leaves them available after caching resumes', async () => {
    const provider = await loadApiProvider(route);
    reply(response([1]));
    reply(response([2]));
    await provider.callApi(secret);
    const fresh = await withCacheEnabled(false, () => provider.callApi(secret));
    reply(response([3]));
    const forced = await provider.callApi(secret, {
      bustCache: true,
      vars: {},
      prompt: { raw: '', label: '' },
    });
    expect(forced.output).toBe('[3]');
    expect(fresh.output).toBe('[2]');
    expect(fresh.cached).toBeFalsy();
    expect(await provider.callApi(secret)).toMatchObject({ cached: true, output: '[1]' });
  });
});
