import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableCache, getCache } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { WatsonXChatProvider, WatsonXProvider } from '../../src/providers/watsonx';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import {
  config,
  metadata,
  provider,
  sdk,
  serviceUrl,
  setupWatsonXServer,
  tokenFor,
} from './watsonxServer';

const { api, chat, model, requests, text, variants } = setupWatsonXServer();

const billing = { prompt: 50, completion: 100, total: 150 };
function load(path: string, params: Record<string, unknown>) {
  return loadApiProvider(path, { options: { config: config(params) } });
}

it('generates and prices the effective model in the same authenticated region', async () => {
  api.prices.mockReturnValueOnce(metadata('class_18', 'class_5'));
  const instance = await load('watsonx:alias', {
    maxNewTokens: 10,
    minNewTokens: 0,
    decodingMethod: 'sample',
    stopSequences: ['END'],
    temperature: 0.7,
    topP: 0.9,
    topK: 50,
    repetitionPenalty: 1.1,
    randomSeed: 0,
    truncateInputTokens: 16,
    includeStopSequence: false,
    timeLimit: 700,
    lengthPenalty: { decayFactor: 0.5, startIndex: 0 },
  });
  const result = await instance.callApi('question', {
    vars: {},
    prompt: { raw: 'question', label: 'test', config: { temperature: 0, maxNewTokens: 0 } },
  });
  expect(instance.id()).toBe('watsonx:alias');
  expect(result).toMatchObject({ output: 'answer', tokenUsage: billing });
  expect(result.cost).toBeCloseTo(0.00002968, 12);
  expect(requests).toEqual([
    {
      path: '/ml/v1/text/generation',
      method: 'POST',
      auth: 'Bearer private-token',
      query: { version: '2024-03-14' },
      body: {
        input: 'question',
        model_id: model,
        project_id: 'tenant',
        parameters: {
          max_new_tokens: 0,
          min_new_tokens: 0,
          temperature: 0,
          stop_sequences: ['END'],
          decoding_method: 'sample',
          top_p: 0.9,
          top_k: 50,
          repetition_penalty: 1.1,
          random_seed: 0,
          truncate_input_tokens: 16,
          include_stop_sequence: false,
          time_limit: 700,
          length_penalty: { decay_factor: 0.5, start_index: 0 },
        },
      },
    },
    {
      path: '/ml/v1/foundation_model_specs',
      method: 'GET',
      auth: 'Bearer private-token',
      query: { version: '2024-03-14', filters: 'modelid_account/model' },
    },
  ]);
});

it('sends the chat messages in order and returns tool calls with their token cost', async () => {
  const calls = [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }];

  api.chat.mockReturnValueOnce({
    ...chat,
    choices: [
      { finish_reason: 'tool_calls', message: { content: 'intermediate', tool_calls: calls } },
    ],
  });
  api.prices.mockReturnValueOnce(metadata('mistral_large_input', 'mistral_large'));
  const messages = [
    { role: 'system', content: 'format' },
    { role: 'user', content: 'search' },
  ];

  const instance = await load('watsonx:chat:alias', {
    maxNewTokens: 0,
    temperature: 0.5,
    topP: 0,
    stopSequences: ['DONE'],
    randomSeed: 0,
  });
  const result = await instance.callApi(JSON.stringify(messages));
  expect(result).toMatchObject({
    output: JSON.stringify(calls),
    finishReason: 'tool_calls',
    tokenUsage: billing,
  });
  expect(result.cost).toBeCloseTo(0.0011755, 12);
  expect(requests[0]).toEqual({
    path: '/ml/v1/text/chat',
    method: 'POST',
    auth: 'Bearer private-token',
    query: { version: '2024-03-14' },
    body: {
      model_id: model,
      project_id: 'tenant',
      messages,
      max_tokens: 0,
      temperature: 0.5,
      top_p: 0,
      stop: ['DONE'],
      seed: 0,
    },
  });
});

it.each([
  [{ ...text, results: [] }, 'No results returned'],
  [{ ...text, results: [{}] }, 'Invalid API response structure'],
  [new Error('region denied'), 'region denied'],
] as const)('reports %s as a failed generation', async (reply, message) => {
  api.generation.mockReturnValueOnce(reply);
  const result = await provider(WatsonXProvider).callApi('question');
  expect(result).toMatchObject({
    error: expect.stringContaining(message),
    output: '',
    tokenUsage: createEmptyTokenUsage(),
  });
});

describe('chat spans', () => {
  const exporter = new InMemorySpanExporter();
  const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  beforeAll(() => registerTracerProvider(tracer));
  beforeEach(() => exporter.reset());
  afterAll(async () => {
    await tracer.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  });
  it('links both the generated response and its replay to the evaluation', async () => {
    enableCache();
    const instance = provider(WatsonXChatProvider, { cost: 0, maxNewTokens: 50 });
    const ctx = {
      vars: {},
      prompt: { raw: 'question', label: 'traced', config: { maxNewTokens: 7 } },
      testIdx: 3,
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    };

    await instance.callApi('question', ctx);
    await instance.callApi('question', ctx);
    expect(requests).toMatchObject([
      { body: { messages: [{ role: 'user', content: 'question' }], max_tokens: 7 } },
    ]);
    await tracer.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    expect(spans[1].attributes['promptfoo.cache_hit']).toBe(true);
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe('0123456789abcdef0123456789abcdef');
      expect(span.parentSpanContext?.spanId).toBe('0123456789abcdef');
      expect(span).toMatchObject({
        name: 'chat alias',
        status: { code: SpanStatusCode.OK },
        attributes: {
          'gen_ai.provider.name': 'ibm.watsonx.ai',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'alias',
          'gen_ai.request.max_tokens': 7,
          'promptfoo.provider.id': 'watsonx:alias',
          'promptfoo.test.index': 3,
          'promptfoo.prompt.label': 'traced',
          'gen_ai.usage.input_tokens': 50,
          'gen_ai.usage.output_tokens': 100,
          'promptfoo.usage.total_tokens': 150,
        },
      });
    }
  });

  it.each([undefined, null])(
    'omits the token limit attribute for a cleared override %s',
    async (maxNewTokens) => {
      const result = await provider(WatsonXChatProvider, { cost: 0, maxNewTokens: 50 }).callApi(
        'question',
        {
          vars: {},
          prompt: { raw: 'question', label: 'traced', config: { maxNewTokens } },
        },
      );
      expect(result.output).toBe('reply');
      expect((requests[0].body as Record<string, unknown>).max_tokens).toBe(maxNewTokens);
      await tracer.forceFlush();
      expect(exporter.getFinishedSpans()[0].attributes).not.toHaveProperty(
        'gen_ai.request.max_tokens',
      );
    },
  );

  it('records the failed request', async () => {
    api.chat.mockRejectedValueOnce(new Error('chat denied'));
    expect(await provider(WatsonXChatProvider).callApi('question')).toMatchObject({
      error: expect.stringContaining('chat denied'),
      output: '',
      tokenUsage: createEmptyTokenUsage(),
    });
    await tracer.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      { status: { code: SpanStatusCode.ERROR }, attributes: { 'error.type': 'provider_error' } },
    ]);
  });

  it('records cancellation before a request is sent', async () => {
    await expect(
      provider(WatsonXChatProvider).callApi('question', undefined, {
        abortSignal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toEqual([]);
    await tracer.forceFlush();
    expect(exporter.getFinishedSpans()).toMatchObject([
      { status: { code: SpanStatusCode.ERROR, message: 'Request aborted' } },
    ]);
  });
});

it.each([
  [undefined, 'primary-key', 'bearer', 'primary-key'],
  ['', 'primary-key', 'bearer', 'primary-key'],
  ['iam', 'primary-key', 'bearer', 'primary-key'],
  ['invalid', 'primary-key', 'bearer', 'primary-key'],
  ['bearertoken', 'primary-key', undefined, 'primary-key'],
  ['bearertoken', 'primary-key', 'bearer', undefined],
  ['iam', undefined, 'bearer', undefined],
] as const)(
  'selects the credential in preflight and on the wire for mode %s, key %s, token %s',
  async (mode, key, token, iam) => {
    vi.stubEnv('WATSONX_AI_AUTH_TYPE', mode === undefined ? undefined : 'bearertoken');
    const instance = new WatsonXProvider('alias', {
      config: { serviceUrl, projectId: 'tenant', cost: 0, apiKey: key, apiBearerToken: token },
      env: { WATSONX_AI_AUTH_TYPE: mode },
    });
    expect(checkProviderApiKeys([instance]).size).toBe(0);
    expect(requests).toEqual([]);
    await instance.callApi('question');
    expect(requests.at(-1)).toMatchObject({
      path: '/ml/v1/text/generation',
      auth: 'Bearer ' + (iam ? tokenFor(iam) : token),
      body: { model_id: 'alias', parameters: { max_new_tokens: 100 } },
    });
  },
);

it.each([
  ['apiKey', 'apiKeyEnvar', 'WATSONX_AI_APIKEY'],
  ['apiBearerToken', 'apiBearerTokenEnvar', 'WATSONX_AI_BEARER_TOKEN'],
] as const)(
  'selects %s with its project and rejects masked names before dispatch',
  async (property, selector, native) => {
    vi.stubEnv(native, 'host');
    vi.stubEnv('WATSONX_AI_PROJECT_ID', 'host-project');
    vi.stubEnv('CUSTOM_TOKEN', 'ambient-token');
    vi.stubEnv('CUSTOM_PROJECT', 'ambient-project');
    vi.stubEnv('UNAVAILABLE_CREDENTIAL', undefined);
    const alias = { [selector]: 'CUSTOM_TOKEN', projectIdEnvar: 'CUSTOM_PROJECT' };
    const vendor = { [native]: 'scoped', WATSONX_AI_PROJECT_ID: 'scoped-project' };
    const scoped = {
      ...vendor,
      CUSTOM_TOKEN: 'provider-token',
      CUSTOM_PROJECT: 'provider-project',
    };
    const chatProvider = (config: Record<string, string>, env: Record<string, string>) =>
      new WatsonXChatProvider(model, {
        config: { serviceUrl, cost: 0, ...config },
        env,
      });

    const noKey = chatProvider(alias, { ...scoped, CUSTOM_TOKEN: '' });
    expect(checkProviderApiKeys([noKey]).size).toBe(1);
    await expect(noKey.callApi('question')).rejects.toThrow(
      /WATSONX_AI_APIKEY.*WATSONX_AI_BEARER_TOKEN/,
    );
    const noProject = chatProvider(alias, { ...scoped, CUSTOM_PROJECT: '' });
    await expect(noProject.callApi('question')).rejects.toThrow(/project ID is not set/);
    expect(requests).toEqual([]);
    for (const [config, env, key, project] of [
      [
        { ...alias, [property]: 'literal', projectId: 'configured' },
        scoped,
        'literal',
        'configured',
      ],
      [alias, scoped, 'provider-token', 'provider-project'],
      [alias, vendor, 'ambient-token', 'ambient-project'],
      [{ [selector]: 'UNAVAILABLE_CREDENTIAL' }, vendor, 'scoped', 'scoped-project'],
      [{}, {}, 'host', 'host-project'],
    ] as const) {
      const instance = chatProvider(config, env);
      expect(checkProviderApiKeys([instance]).size).toBe(0);
      await instance.callApi('question');
      expect(requests.at(-1)).toMatchObject({
        auth: 'Bearer ' + (property === 'apiKey' ? tokenFor(key) : key),
        body: { project_id: project },
      });
    }
  },
);

it('reports missing credentials before dispatch', async () => {
  const instance = provider(WatsonXProvider, { apiKey: '', apiBearerToken: '' });
  expect([...checkProviderApiKeys([instance]).values()]).toEqual([['watsonx:alias']]);
  await expect(instance.callApi('question')).rejects.toThrow(
    /WATSONX_AI_APIKEY.*WATSONX_AI_BEARER_TOKEN/,
  );
  expect(requests).toEqual([]);
});

it('retries a failed authenticator initialization after a corrected IAM credential', async () => {
  vi.stubEnv('WATSONX_AI_APIKEY', '{bad-key}');
  const instance = provider(WatsonXProvider, { apiBearerToken: undefined, cost: 0 });
  await expect(instance.callApi('question')).rejects.toThrow(/curly brackets/);
  expect(requests).toEqual([]);
  vi.stubEnv('WATSONX_AI_APIKEY', 'corrected');
  expect(checkProviderApiKeys([instance]).size).toBe(0);
  expect(await instance.callApi('question')).toMatchObject({ output: 'answer' });
  expect(requests[0]).toMatchObject({ body: { apikey: 'corrected' } });
});

it.each(variants)(
  'rejects failed cache reads before dispatch ($name)',
  async ({ Provider, generate }) => {
    enableCache();
    const instance = provider(Provider);
    const failure = new Error('cache unavailable');
    vi.spyOn(getCache(), 'get').mockRejectedValueOnce(failure).mockResolvedValueOnce('{');
    await expect(instance.callApi('question')).rejects.toBe(failure);
    await expect(instance.callApi('question')).rejects.toBeInstanceOf(SyntaxError);
    expect(generate).not.toHaveBeenCalled();
  },
);

it.each(variants)(
  'bypasses cache reads and writes on request ($name)',
  async ({ Provider, generate }) => {
    enableCache();
    const instance = provider(Provider, { cost: 0 });
    const write = vi.spyOn(getCache(), 'set');
    const context = { vars: {}, prompt: { raw: 'question', label: 'test' } };
    await instance.callApi('question');
    await instance.callApi('question', { ...context, bustCache: true });
    const replay = await instance.callApi('question', {
      ...context,
      debug: true,
      bustCache: false,
    });
    expect(replay).toMatchObject({
      cached: true,
      tokenUsage: { ...billing, cached: 150, numRequests: 0 },
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  },
);

it('does not cache an empty chat response as a successful answer', async () => {
  enableCache();
  api.chat.mockReturnValueOnce({ ...chat, choices: [] });
  const instance = provider(WatsonXChatProvider, { cost: 0 });
  expect((await instance.callApi('question')).error).toContain('No message');
  expect((await instance.callApi('question')).output).toBe('reply');
});

it('separates cached calls to different models and text/chat routes', async () => {
  enableCache();
  const prompt = { raw: 'question', label: 'override', config: { cost: 0.01, outputCost: 0 } };
  for (const path of ['watsonx:one', 'watsonx:two', 'watsonx:chat:one', 'watsonx:chat:two']) {
    const instance = await load(path, { modelId: undefined, cost: 0 });
    expect((await instance.callApi('question', { vars: {}, prompt })).cost).toBe(0.5);
  }
  expect(api.generation.mock.calls.map(([body]) => body.model_id)).toEqual(['one', 'two']);
  expect(api.chat.mock.calls.map(([body]) => body.model_id)).toEqual(['one', 'two']);
});

it.each(variants)(
  'replays the matching invoice across token refresh and environment rotation ($name)',
  async ({ Provider, generate, output }) => {
    enableCache();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2020, 0, 1) });
    const expires = Date.now() + 3600_000;
    api.token.mockReturnValueOnce({ access_token: tokenFor('initial', expires / 1000) });
    const write = vi.spyOn(getCache(), 'set');
    const prompt = 'private-prompt';
    const config = { cost: 0.01, apiBearerToken: undefined };
    vi.stubEnv('WATSONX_AI_APIKEY', 'first-secret');
    const instance = provider(Provider, config);
    await instance.callApi('initial');
    vi.setSystemTime(expires);
    vi.stubEnv('WATSONX_AI_APIKEY', 'next-secret');
    const invoice = { output, cost: 1.5, tokenUsage: billing };
    expect(await instance.callApi(prompt)).toMatchObject(invoice);
    expect(requests.at(-1)?.auth).toBe('Bearer ' + tokenFor('first-secret'));
    await provider(Provider, config).callApi(prompt);
    expect(requests.at(-1)?.auth).toBe('Bearer ' + tokenFor('next-secret'));
    const same = provider(Provider, { ...config, apiKey: 'first-secret' });
    expect(await same.callApi(prompt)).toMatchObject({ ...invoice, cached: true });
    expect(api.token).toHaveBeenCalledTimes(3);

    vi.stubEnv('WATSONX_AI_APIKEY', undefined);
    const bearer = provider(Provider, { ...config, apiBearerToken: 'first-secret' });
    await bearer.callApi(prompt);
    expect(requests.at(-1)?.auth).toBe('Bearer first-secret');
    await provider(Provider, { ...config, apiBearerToken: 'next-secret' }).callApi(prompt);
    expect(requests.at(-1)?.auth).toBe('Bearer next-secret');
    await bearer.callApi(prompt, {
      vars: {},
      prompt: { raw: prompt, label: 'override', config: { temperature: 0.8 } },
    });
    expect(generate).toHaveBeenCalledTimes(6);
    expect(write.mock.calls.map(([key]) => key).join()).not.toMatch(
      /private-prompt|first-secret|next-secret/,
    );
  },
);

it('uses the US South generation endpoint and API version by default', async () => {
  const instance = provider(WatsonXProvider, {
    serviceUrl: undefined,
    version: undefined,
    cost: 0,
  });
  const http = (await sdk(instance)).getHttpClient();
  let destination: string | undefined;
  http.defaults.adapter = async (config) => {
    destination = http.getUri(config);
    return { data: text, config, status: 200, statusText: 'OK', headers: {} };
  };
  expect((await instance.callApi('question')).output).toBe('answer');
  expect(destination).toBe(
    'https://us-south.ml.cloud.ibm.com/ml/v1/text/generation?version=2023-05-29',
  );
});

it.each([
  ['eos_token', 'stop'],
  ['token_limit', 'length'],
  ['cancelled', 'cancelled'],
  [' Token_Limit ', 'length'],
  ['stop_sequence', 'stop'],
  ['max_tokens', 'length'],
  ['time_limit', 'time_limit'],
  [' ', undefined],
  [undefined, undefined],
])('reports generation stop_reason %s across cache hits', async (raw, expected) => {
  enableCache();
  api.generation.mockReturnValueOnce({
    ...text,
    results: [{ ...text.results[0], stop_reason: raw }],
  });
  const client = await load('watsonx:alias', { cost: 0 });
  const first = await client.callApi('hello');
  expect(first.output).toBe('answer');
  expect(first.finishReason).toBe(expected);
  const next = await client.callApi('hello');
  expect(next.cached).toBe(true);
  expect(next.finishReason).toBe(expected);
});

it.each([
  ['length', 'length'],
  ['STOP', 'stop'],
  [null, undefined],
  [['stop'], undefined],
  [false, undefined],
])('handles chat finish_reason %j', async (reason, expected) => {
  api.chat.mockReturnValueOnce({
    ...chat,
    choices: [{ message: { content: 'hello' }, finish_reason: reason }],
  });
  const client = await load('watsonx:chat:alias', { cost: 0 });
  const result = await client.callApi('question');
  expect(result.output).toBe('hello');
  expect(result.finishReason).toBe(expected);
});

it('preserves chat output but ignores finish metadata outside a choices array', async () => {
  enableCache();
  api.chat.mockReturnValueOnce({
    ...chat,
    choices: { 0: { message: { content: 'hello' }, finish_reason: 'stop' } },
  });
  const client = await load('watsonx:chat:alias', { cost: 0 });
  const fresh = await client.callApi('question');
  const replay = await client.callApi('question');
  expect(replay.cached).toBe(true);
  for (const response of [fresh, replay]) {
    expect(response.output).toBe('hello');
    expect(response.finishReason).toBeUndefined();
  }
});
