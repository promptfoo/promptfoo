import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache, disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import * as oauth from '../../src/providers/anthropic/claudeCodeAuth';
import { MCPClient } from '../../src/providers/mcp/client';
import { calculateMetaCost } from '../../src/providers/meta';
import { filterProviders } from '../../src/util/eval/filterProviders';
import {
  createChatCompletion,
  createMcpServerOptions,
  createResponseMessage,
} from '../factories/literalFixtures';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

const http = mockHttp('ANTHROPIC_');
const request = () => http.mock.lastCall![0];
const load = (path: string, config: Record<string, unknown> = {}) =>
  loadApiProvider(path, { options: { config } });
const model = 'muse-spark-1.1';
const ember = 'muse-ember-1.1';
const newer = 'muse-spark-1.3';
const contributor = 'muse-spark-1.3-contributor';
const root = 'https://api.meta.ai/v1';
const proxy = 'https://meta-proxy.example/v1';
const nonStreaming = { max_tokens: 8192, stream: false };

// 1,000 input tokens (400 read from the prompt cache) and 500 output tokens.
const standardCost = 0.002935;
const contributorCost = 0.0001608;
const usage = {
  prompt: 1000,
  completion: 500,
  total: 1500,
  completionDetails: { cacheReadInputTokens: 400 },
};
const message = {
  id: 'msg_meta',
  type: 'message',
  role: 'assistant',
  model,
  content: [
    { type: 'redacted_thinking', data: 'encrypted' },
    { type: 'text', text: 'hi' },
  ],
  stop_reason: 'end_turn',
  usage: { input_tokens: 600, cache_read_input_tokens: 400, output_tokens: 500 },
};
const completion = createChatCompletion('hi', 1500, 1000, 500);
const payloads: Record<string, object> = {
  '/v1/chat/completions': {
    ...completion,
    usage: { ...completion.usage, prompt_tokens_details: { cached_tokens: 400 } },
  },
  '/v1/responses': {
    id: 'resp_meta',
    status: 'completed',
    output: [createResponseMessage('hi')],
    usage: {
      total_tokens: 1500,
      input_tokens: 1000,
      output_tokens: 500,
      input_tokens_details: { cached_tokens: 400 },
    },
  },
};

function stream(model: string) {
  const events = [
    {
      type: 'message_start',
      message: {
        ...message,
        model,
        content: [],
        stop_reason: null,
        usage: { ...message.usage, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: message.content[0] },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } },
    { type: 'message_stop' },
  ];
  return new Response(
    events
      .map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

beforeEach(() => {
  mockProcessEnv({
    MODEL_API_KEY: 'meta-key',
    ANTHROPIC_API_KEY: 'anthropic-secret',
    ANTHROPIC_BASE_URL: 'https://anthropic.example',
    OPENAI_API_KEY: 'openai-secret',
    OPENAI_ORGANIZATION: 'openai-org',
  });
  onTestFinished(isCacheEnabled() ? enableCache : disableCache);
  disableCache();
  http.mockImplementation(async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/v1/messages') {
      const { model, stream: streaming } = await req.clone().json();
      return streaming ? stream(model) : Response.json({ ...message, model });
    }
    return Response.json(payloads[path] ?? {}, { status: payloads[path] ? 200 : 404 });
  });
});

afterEach(async () => {
  await clearCache();
  vi.restoreAllMocks();
});

async function send(
  path: string,
  config: Record<string, unknown> = {},
  promptConfig?: Record<string, unknown>,
) {
  const provider = await load(path, config);
  const result = await provider.callApi('hello', {
    vars: { effort: 'high' },
    prompt: { raw: 'hello', label: 'test', config: promptConfig },
  });
  expect(result.error).toBeUndefined();
  expect(result.output).toBe('hi');
  return { provider, result, body: await request().json() };
}

const musePricingCases = [
  // 600 * $4/M + 400 * $0.20/M + 500 * $20/M
  { modelName: 'muse-wonder-1.0', expectedCost: 0.01248 },
  // 600 * $0.10/M + 400 * $0.004/M + 500 * $0.50/M (under the 200K tier)
  { modelName: 'muse-ember-1.0', expectedCost: 0.0003116 },
  { modelName: ember, expectedCost: 0.0002178 },
  { modelName: 'muse-spark-1.1', expectedCost: 0.002935 },
  { modelName: 'muse-spark-1.2', expectedCost: 0.002935 },
  { modelName: 'muse-spark-1.2-contributor', expectedCost: 0.0001608 },
  { modelName: 'muse-spark-1.3', expectedCost: 0.002935 },
  { modelName: 'muse-spark-1.3-contributor', expectedCost: 0.0001608 },
];

describe('calculateMetaCost', () => {
  it.each(['muse-spark-1.1', 'muse-spark-1.2', 'muse-spark-1.3'])(
    'uses standard pricing for %s',
    (modelName) => {
      // 1000 input at $1.25/M + 500 output at $4.25/M
      expect(calculateMetaCost(modelName, {}, 1000, 500)).toBeCloseTo(
        (1000 * 1.25 + 500 * 4.25) / 1e6,
        12,
      );
    },
  );

  it('bills Muse Ember at standard rates up to 200K input tokens', () => {
    // 150,000 uncached * $0.10/M + 50,000 cached * $0.004/M + 1,000 * $0.50/M
    expect(calculateMetaCost('muse-ember-1.0', {}, 200_000, 1000, 50_000)).toBeCloseTo(0.0157, 12);
  });

  it('bills a Muse Ember request over 200K input tokens at long-context rates in full', () => {
    // 150,001 uncached * $0.30/M + 50,000 cached * $0.012/M + 1,000 * $1.50/M
    expect(calculateMetaCost('muse-ember-1.0', {}, 200_001, 1000, 50_000)).toBeCloseTo(
      0.0471003,
      12,
    );
  });

  it('counts cached tokens toward the Muse Ember long-context threshold', () => {
    // 210,000 input, 190,000 cached: 20,000 * $0.30/M + 190,000 * $0.012/M
    expect(calculateMetaCost('muse-ember-1.0', {}, 210_000, 0, 190_000)).toBeCloseTo(0.00828, 12);
  });

  it('combines a partial override with the Muse Ember long-context rates', () => {
    // 250,000 * $0.30/M input from the tier + 1,000 * $1/M caller output rate
    expect(calculateMetaCost('muse-ember-1.0', { outputCost: 1 / 1e6 }, 250_000, 1000)).toBeCloseTo(
      0.076,
      12,
    );
  });

  it('applies no long-context tier to Muse Wonder', () => {
    // 1,000,000 * $4/M + 1,000 * $20/M
    expect(calculateMetaCost('muse-wonder-1.0', {}, 1_000_000, 1000)).toBeCloseTo(4.02, 12);
  });
});

describe('Meta routes', () => {
  it('filters chat by its stable ID and reloads it on the chat endpoint', async () => {
    const chat = await load('meta:chat:');
    const responses = await load('meta:' + model);
    expect(responses.id()).toBe('meta:responses:' + model);
    expect(filterProviders([responses, chat], '^meta:chat:')).toEqual([chat]);
    expect(chat.id()).toBe('meta:chat:' + newer);
    await send(chat.id());
    expect(request().url).toBe(root + '/chat/completions');
  });

  it('treats a single unknown model as a Responses model with no local price', async () => {
    const { provider, body, result } = await send('meta:muse-spark-2');
    expect(provider.id()).toBe('meta:responses:muse-spark-2');
    expect(request().url).toBe(root + '/responses');
    expect(body.model).toBe('muse-spark-2');
    expect(result.cost).toBeUndefined();
  });

  it.each([
    'assistant',
    'audio',
    'completion',
    'embedding',
    'embeddings',
    'image',
    'moderation',
    'realtime',
    'transcription',
    'video',
  ])('rejects the reserved endpoint %s even without a model suffix', async (type) => {
    await expect(load('meta:' + type)).rejects.toThrow(/does not expose/);
  });

  it('rejects an unknown endpoint followed by a model', async () => {
    await expect(load('meta:agents:foo')).rejects.toThrow(/Unknown Meta Model API sub-type/);
  });
});

describe.each([
  ['meta:chat', 'chat', '/chat/completions'],
  ['meta:', 'responses', '/responses'],
  ['meta:messages', 'messages', '/messages'],
])('%s', (path, mode, endpoint) => {
  it.each(musePricingCases)(
    'prices $modelName from reported cache reads',
    async ({ modelName, expectedCost }) => {
      const { result, body } = await send(`meta:${mode}:${modelName}`);
      expect(body.model).toBe(modelName);
      expect(result.tokenUsage).toMatchObject(usage);
      expect(result.cost).toBeCloseTo(expectedCost, 12);
    },
  );

  it('uses Meta defaults for the request, price and trace', async () => {
    mockProcessEnv({
      OPENAI_TEMPERATURE: '0.9',
      OPENAI_TOP_P: '0.5',
      OPENAI_PRESENCE_PENALTY: '0.7',
      OPENAI_FREQUENCY_PENALTY: '0.9',
      OPENAI_MAX_COMPLETION_TOKENS: '256',
      OPENAI_MAX_TOKENS: '128',
      ANTHROPIC_MAX_TOKENS: '1024',
      ANTHROPIC_TEMPERATURE: '0.9',
    });
    const exporter = new InMemorySpanExporter();
    const tracer = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    vi.spyOn(trace, 'getTracer').mockReturnValue(tracer.getTracer('test'));
    onTestFinished(() => tracer.shutdown());
    const { provider, result, body } = await cliState.withEnv(
      { ANTHROPIC_TEMPERATURE: '0.7' },
      () => send(path),
    );
    expect(provider.id()).toBe('meta:' + mode + ':' + newer);
    expect(request().url).toBe(root + endpoint);
    expect(request().headers.get('authorization')).toBe('Bearer meta-key');
    expect(request().headers.has('openai-organization')).toBe(false);
    expect(request().headers.has('x-api-key')).toBe(false);
    expect(body).toMatchObject({ model: newer, temperature: 0 });
    expect(body.max_tokens).toBe(mode === 'messages' ? 131072 : undefined);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.presence_penalty).toBeUndefined();
    expect(body.frequency_penalty).toBeUndefined();
    if (mode === 'messages') {
      expect(body.stream).toBe(true);
    }
    expect(result.tokenUsage).toMatchObject(usage);
    expect(result.cost).toBeCloseTo(standardCost, 12);
    const spans = exporter.getFinishedSpans().map((span) => span.attributes);
    expect(spans).toContainEqual(
      expect.objectContaining({
        'gen_ai.request.model': newer,
        'gen_ai.provider.name': 'meta',
      }),
    );
  });

  it('prices Muse 1.3 on a proxy and redacts its explicit key when serialized', async () => {
    const { provider, body, result } = await send('meta:' + mode + ':' + newer, {
      apiBaseUrl: mode === 'messages' ? 'https://meta-proxy.example' : proxy,
      apiKey: 'LLM|123|secret',
      temperature: 0.2,
    });
    expect(request().url).toBe(proxy + endpoint);
    expect(request().headers.get('authorization')).toBe('Bearer LLM|123|secret');
    expect(body).toMatchObject({ model: newer, temperature: 0.2 });
    expect(result.cost).toBeCloseTo(standardCost, 12);
    const json = JSON.stringify(provider);
    const serialized = JSON.parse(json);
    expect(serialized).toMatchObject({
      provider: 'meta:' + mode,
      model: newer,
      config: { temperature: 0.2 },
    });
    expect(serialized.config).not.toHaveProperty('apiKey');
    expect(json).not.toContain('LLM|123|secret');
  });

  it('rejects requests without a Meta key despite ambient vendor credentials', async () => {
    mockProcessEnv({ MODEL_API_KEY: undefined });
    const provider = await load(path);
    await expect(provider.callApi('hi')).rejects.toThrow(/Meta Model API key is not set/);
    expect(http).not.toHaveBeenCalled();
  });

  it('returns an unpriced rate limit', async () => {
    http.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'Too many requests', type: 'rate_limit_exceeded' } },
        { status: 429, headers: { 'x-should-retry': 'false' } },
      ),
    );
    const provider = await load(path, { maxRetries: 0, ...nonStreaming });
    const result = await provider.callApi('hi');
    expect(result.error).toContain('429');
    expect(result.cost).toBeUndefined();
  });
});

describe.each([
  ['chat', '/chat/completions', 'max_completion_tokens'],
  ['responses', '/responses', 'max_output_tokens'],
])('Meta %s requests', (mode, endpoint, capName) => {
  const path = 'meta:' + mode;
  const trailing = '/'.repeat(100_000);

  it.each([
    ['scoped', proxy, { apiHost: 'meta-proxy.example' + trailing }, { MODEL_API_KEY: 'scoped' }],
    ['custom', proxy, { apiKeyEnvar: 'CUSTOM_META_KEY', apiBaseUrl: proxy + trailing }, undefined],
    ['meta-key', root, { apiKey: '', apiBaseUrl: '' }, undefined],
  ] as const)(
    'sends the %s key to %s despite trailing slashes or empty settings',
    async (key, base, config, env) => {
      mockProcessEnv({ CUSTOM_META_KEY: 'custom' });
      const provider = await loadApiProvider(path, { options: { config, env } });
      expect(provider.id()).toBe(path + ':' + newer);
      await provider.callApi('hi');
      expect(request().url).toBe(base + endpoint);
      expect(request().headers.get('authorization')).toBe('Bearer ' + key);
    },
  );

  function expectCap(body: Record<string, unknown>, cap: number | null | undefined) {
    expect(body[capName]).toBe(cap);
    expect(body).not.toHaveProperty('max_tokens');
    if (mode === 'responses') {
      expect(body).not.toHaveProperty('max_completion_tokens');
    }
  }

  it.each([0, null, undefined, 512])(
    'prefers canonical passthrough cap %s over aliases',
    async (cap) => {
      const { body } = await send(path, {
        [capName]: 4096,
        passthrough: { max_tokens: 1024, max_completion_tokens: 2048, [capName]: cap },
      });
      expectCap(body, cap);
    },
  );

  it.each([
    { max_tokens: 2048 },
    { [capName]: 4096, passthrough: { max_tokens: 2048 } },
    { passthrough: { max_completion_tokens: 2048 } },
  ])('sends a single cap for %j', async (config) => {
    const { body } = await send(path, config);
    expectCap(body, 2048);
  });

  it.each([
    [{ reasoning_effort: 'none', passthrough: { model: newer } }, /reasoning_effort 'none'/],
    [{ reasoning_effort: 'max', passthrough: { model: contributor } }, /reasoning_effort 'max'/],
    [{ stop: ['\n'] }, /stop/],
    [{ stream: true }, /streaming is not supported/],
    [{ logit_bias: { '50256': -100 } }, /logit_bias/],
    [{ passthrough: { stop: ['\n'] } }, /stop/],
    [{ passthrough: { logprobs: true } }, /logprobs/],
    [{ passthrough: { logit_bias: { '50256': -100 } } }, /logit_bias/],
    [{ passthrough: { n: 2 } }, /n > 1/],
    [{ passthrough: { stream: true } }, /streaming is not supported/],
  ] as const)('rejects unsupported settings %j before dispatch', async (config, error) => {
    const provider = await load(path, config);
    await expect(provider.callApi('hi')).rejects.toThrow(error);
    expect(http).not.toHaveBeenCalled();
  });

  it('checks max effort against the dispatched model after an override', async () => {
    const { body, result } = await send(path, {
      reasoning_effort: 'max',
      passthrough: { model: ember },
    });
    expect(mode === 'chat' ? body.reasoning_effort : body.reasoning.effort).toBe('max');
    expect(result.cost).toBeCloseTo(0.0002178, 12);
  });

  it.each(['muse-wonder-1.0', 'muse-ember-1.0', ember, newer])(
    'accepts max for the effective model %s',
    async (target) => {
      const { body } = await send(
        path + ':' + contributor,
        { reasoning_effort: 'max' },
        { passthrough: { model: target } },
      );
      expect(body.model).toBe(target);
      expect(mode === 'chat' ? body.reasoning_effort : body.reasoning.effort).toBe('max');
    },
  );

  it.each([
    [contributor, undefined, undefined],
    [newer, { model: 'muse-wonder-1.0' }, { model: contributor }],
    [newer, undefined, { model: 'muse-spark-1.2-contributor' }],
    [model, undefined, undefined],
    ['muse-spark-1.2', undefined, undefined],
  ] as const)(
    'rejects max for %s with provider %j and prompt %j before dispatch',
    async (from, passthrough, override) => {
      const provider = await load(path + ':' + from, { reasoning_effort: 'max', passthrough });
      await expect(
        provider.callApi('hi', {
          vars: {},
          prompt: { raw: 'hi', label: 'test', config: override && { passthrough: override } },
        }),
      ).rejects.toThrow(/reasoning_effort 'max'/);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('keeps xhigh and explicit sampling for an unpriced model override', async () => {
    const unknown = 'muse-future';
    const { body, result } = await send(path, {
      reasoning_effort: 'xhigh',
      top_p: 0.7,
      passthrough: { model: unknown },
    });
    expect(body).toMatchObject({ model: unknown, top_p: 0.7, temperature: 0 });
    expect(mode === 'chat' ? body.reasoning_effort : body.reasoning.effort).toBe('xhigh');
    expectCap(body, undefined);
    expect(result.cost).toBeUndefined();
  });

  it.each([
    [model, contributor, undefined, contributor, contributorCost],
    [contributor, model, undefined, model, standardCost],
    [model, model, { model: contributor }, contributor, contributorCost],
    [contributor, contributor, { model }, model, standardCost],
    [model, contributor, {}, model, standardCost],
  ] as const)(
    'keeps request settings and bills the effective model for %s with provider %s and prompt %j',
    async (from, override, prompt, sent, cost) => {
      const { provider, body, result } = await send(
        path + ':' + from,
        {
          passthrough: { model: override },
          reasoning_effort: 'low',
          max_completion_tokens: 4096,
          temperature: 0.4,
          apiKey: 'fixture-key',
          apiBaseUrl: proxy,
        },
        prompt && { passthrough: prompt },
      );
      expect(provider.id()).toBe(path + ':' + from);
      expect(request().url).toBe(proxy + endpoint);
      expect(request().headers.get('authorization')).toBe('Bearer fixture-key');
      expect(body).toMatchObject({ model: sent, temperature: 0.4 });
      expectCap(body, 4096);
      expect(mode === 'chat' ? body.reasoning_effort : body.reasoning.effort).toBe('low');
      expect(result.tokenUsage).toMatchObject(usage);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it('combines a partial output rate with the effective model price', async () => {
    const { body, result } = await send(path, {
      passthrough: { model: contributor },
      outputCost: 4e-6,
    });
    expect(body.model).toBe(contributor);
    expect(result.cost).toBeCloseTo(0.0020608, 12);
  });

  it.each([undefined, 0])('prices fresh and replayed overrides with cost %s', async (cost) => {
    enableCache();
    const provider = await load(path, { passthrough: { model: contributor }, cost });
    const fresh = await provider.callApi('hi');
    const cached = await provider.callApi('hi');
    expect(fresh.cached).not.toBe(true);
    if (cost === 0) {
      expect(fresh.cost).toBe(0);
    } else {
      expect(fresh.cost).toBeCloseTo(contributorCost, 12);
    }
    expect(cached).toMatchObject({ output: 'hi', cached: true, cost: fresh.cost });
    expect(http).toHaveBeenCalledOnce();
  });
});

it('validates rendered effort and honors sampling and prompt costs on chat model overrides', async () => {
  const config = {
    reasoning_effort: '{{effort}}',
    passthrough: { model, max_completion_tokens: 5000, top_p: 0.9, temperature: 1.5 },
  };
  const { body, result } = await send('meta:chat:' + newer, config, { cost: 0 });
  expect(body).toMatchObject({
    model,
    reasoning_effort: 'high',
    max_completion_tokens: 5000,
    top_p: 0.9,
    temperature: 1.5,
  });
  expect(result.cost).toBe(0);
  const provider = await load('meta:chat', config);
  await expect(
    provider.callApi('hi', {
      vars: { effort: 'none' },
      prompt: { raw: 'hi', label: 'test', config: { passthrough: { model: newer } } },
    }),
  ).rejects.toThrow(/reasoning_effort 'none'/);
  expect(http).toHaveBeenCalledOnce();
});

it('rejects Responses logprobs includes before dispatch', async () => {
  const provider = await load('meta:', { include: ['message.output_text.logprobs'] });
  await expect(provider.callApi('hi')).rejects.toThrow(/logprobs/);
  expect(http).not.toHaveBeenCalled();
});

it('uses the same Ember 1.1 rates above 200K input tokens', () => {
  expect(calculateMetaCost(ember, {}, 250_000, 1_000, 50_000)).toBeCloseTo(0.01445, 12);
});

it.each([{ input_tokens: 1000 }, { output_tokens: 500 }])(
  'leaves partial Responses usage %j unpriced',
  async (usage) => {
    http.mockResolvedValueOnce(Response.json({ ...payloads['/v1/responses'], usage }));
    const { result } = await send('meta:');
    expect(result.cost).toBeUndefined();
  },
);

it('uses the full long-context price when cache hits take Ember over 200K input', async () => {
  http.mockResolvedValueOnce(
    Response.json({
      ...completion,
      usage: {
        prompt_tokens: 200_001,
        completion_tokens: 1000,
        total_tokens: 201_001,
        prompt_tokens_details: { cached_tokens: 50_000 },
      },
    }),
  );
  const { result } = await send('meta:chat:muse-ember-1.0');
  expect(result.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(50_000);
  expect(result.cost).toBeCloseTo(0.0471003, 12);
});

describe('Meta Messages', () => {
  it('selects the Ember price tier per request when a turn resumes', async () => {
    const response = {
      ...message,
      model: 'muse-ember-1.0',
      usage: { input_tokens: 150_000, output_tokens: 1000, cache_read_input_tokens: 0 },
    };
    http
      .mockResolvedValueOnce(
        Response.json({ ...response, id: 'paused', stop_reason: 'pause_turn' }),
      )
      .mockResolvedValueOnce(Response.json(response));
    const provider = await load('meta:messages:muse-ember-1.0', nonStreaming);
    const result = await provider.callApi('hello');
    expect(result.error).toBeUndefined();
    expect(http).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage?.prompt).toBe(300_000);
    expect(result.cost).toBeCloseTo(0.031, 12);
  });

  it.each([
    [model, { cost: 2e-6 }, 0.003],
    ['muse-unknown', { cost: 2e-6 }, 0.003],
    [model, { inputCost: 2e-6, outputCost: 8e-6 }, 0.006],
    [model, { inputCost: 2e-6, outputCost: 8e-6, cacheReadCost: 1e-6 }, 0.0056],
  ] as const)(
    'prices %s with %j for a mix of cached and ordinary input',
    async (model, config, cost) => {
      const { result } = await send('meta:messages:' + model, config);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it.each([
    {
      name: 'process',
      ambient:
        'Authorization: Bearer anthropic-proxy-secret\nX-Proxy-Secret: private\nX-Gateway: internal',
    },
    {
      name: 'duplicate-cased process',
      ambient:
        'Authorization: Bearer first-secret\nauthorization: Bearer second-secret\nX-Proxy-Secret: first-proxy\nx-proxy-secret: second-proxy',
    },
    {
      name: 'case-conflicting provider',
      ambient: 'Authorization: Bearer ambient-secret',
      scoped: 'authorization: Bearer scoped-secret',
    },
    { name: 'masked process', ambient: 'X-Proxy-Secret: private', suite: '' },
    { name: 'suite', suite: 'X-Proxy-Secret: suite-secret' },
    { name: 'provider', scoped: 'X-Proxy-Secret: provider-secret' },
  ])('suppresses $name Anthropic headers in SDK traffic', async ({ ambient, scoped, suite }) => {
    mockProcessEnv({ MODEL_API_KEY: 'LLM|1|messages-key', ANTHROPIC_CUSTOM_HEADERS: ambient });
    const provider = await loadApiProvider('meta:messages', {
      env: suite === undefined ? undefined : { ANTHROPIC_CUSTOM_HEADERS: suite },
      options: {
        config: nonStreaming,
        env: scoped ? { ANTHROPIC_CUSTOM_HEADERS: scoped } : undefined,
      },
    });
    expect((await provider.callApi('hello')).output).toBe('hi');
    const { url, headers } = request();
    expect(url).toBe(root + '/messages');
    expect(headers.get('authorization')).toBe('Bearer LLM|1|messages-key');
    for (const name of ['x-proxy-secret', 'x-gateway', 'x-api-key']) {
      expect(headers.has(name)).toBe(false);
    }
  });

  it('charges for one contributor response and replays it despite suppressed Anthropic headers', async () => {
    enableCache();
    mockProcessEnv({ ANTHROPIC_CUSTOM_HEADERS: 'X-Proxy-Secret: private' });
    const { provider, body, result } = await send('meta:messages:' + contributor, nonStreaming);
    expect(body.model).toBe(contributor);
    expect(result.tokenUsage).toMatchObject(usage);
    expect(result.cost).toBeCloseTo(contributorCost, 12);
    expect(result.cached).not.toBe(true);
    const cached = await provider.callApi('hello');
    expect(cached).toMatchObject({ output: 'hi', cached: true });
    expect(cached.cost).toBeCloseTo(contributorCost, 12);
    expect(http).toHaveBeenCalledOnce();
  });

  it('ignores a usable Claude Code session and skips warnings for Muse', async () => {
    mockProcessEnv({ MODEL_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
    const warn = vi.spyOn(logger, 'warn');
    const warning = expect.stringContaining('unknown Anthropic model');
    const credential = vi.spyOn(oauth, 'loadClaudeCodeCredential').mockReturnValue({
      accessToken: 'claude-code-oauth-secret',
      expiresAt: Date.now() + 3600000,
    });
    const config = { apiKeyRequired: false };
    const claude = await load('anthropic:messages:unknown-model', config);
    await claude.callApi('hi');
    expect(request().headers.get('authorization')).toBe('Bearer claude-code-oauth-secret');
    expect(warn).toHaveBeenCalledWith(warning);
    credential.mockClear();
    warn.mockClear();
    const meta = await load('meta:messages', config);
    await expect(meta.callApi('hi')).rejects.toThrow(/Meta Model API key is not set/);
    expect(credential).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(warning);
    expect(http).toHaveBeenCalledOnce();
  });

  it('shows thinking when requested and resolves an empty URL to Meta', async () => {
    const provider = await load('meta:messages', {
      ...nonStreaming,
      showThinking: true,
      temperature: 0.3,
      apiBaseUrl: '',
    });
    expect((await provider.callApi('hi')).output).toBe('Redacted Thinking: encrypted\n\nhi');
    expect(request().url).toBe(root + '/messages');
    expect(await request().json()).toMatchObject({
      max_tokens: 8192,
      stream: false,
      temperature: 0.3,
    });
  });

  it('bills both completed Messages calls when a second tool exceeds the cap', async () => {
    vi.spyOn(MCPClient.prototype, 'initialize').mockResolvedValue();
    vi.spyOn(MCPClient.prototype, 'getAllTools').mockReturnValue([
      { name: 'lookup', description: 'Lookup a record', inputSchema: { type: 'object' } },
    ]);
    vi.spyOn(MCPClient.prototype, 'callTool').mockResolvedValue({ content: 'ok' });
    const provider = await load('meta:messages', {
      ...nonStreaming,
      mcp: createMcpServerOptions(),
      max_tool_calls: 1,
    });
    onTestFinished(() => provider.cleanup?.());
    for (const [id, input, output] of [
      ['first', 800, 125],
      ['second', 200, 375],
    ] as const) {
      http.mockResolvedValueOnce(
        Response.json({
          ...message,
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id, name: 'lookup', input: {} }],
          usage: { input_tokens: input, output_tokens: output },
        }),
      );
    }
    const result = await provider.callApi('hi');
    expect(result.error).toContain('exceeded max_tool_calls=1');
    expect(result.cost).toBeCloseTo(0.003375, 12);
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 500, total: 1500 });
  });
});
