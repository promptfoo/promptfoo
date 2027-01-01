import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { createXAIResponsesProvider } from '../../../src/providers/xai/responses';
import { createXAITextProvider } from '../../../src/providers/xai/text';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache, withoutCache } from '../openai/shared';

const post = mockHttp('OPENAI_');
const request = () => post.mock.lastCall![0];
const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
const cachedInput = { ...usage, input_tokens_details: { cached_tokens: 8 } };
const billed = { ...cachedInput, cost_in_usd_ticks: 12_500_000_000 };
const encrypted = { type: 'reasoning', summary: [], encrypted_content: 'opaque-payload' };
const provider = (model: string, config?: object) =>
  createXAIResponsesProvider(`xai:responses:${model}`, {
    config,
    env: { XAI_API_KEY: 'scoped-key' },
  });
const context = (config = {}, options = {}, vars = {}) => ({
  prompt: { raw: 'hello', label: 'hello', config },
  test: { options },
  vars,
});
const message = (text: string, annotations?: object[]) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text, annotations }],
});
function serve(usage?: object, service_tier?: string) {
  post.mockResolvedValue(Response.json({ output: [message('answer')], usage, service_tier }));
}
function refuse(usage?: object, service_tier?: string) {
  post.mockResolvedValue(
    Response.json(
      { error: { code: 'invalid_prompt' }, usage, service_tier },
      { status: 400, statusText: 'Bad Request' },
    ),
  );
}

aroundEach(withoutCache);
beforeEach(() => {
  mockProcessEnv({ XAI_API_BASE_URL: undefined, XAI_API_KEY: 'ambient-key' });
  serve();
});

describe('xAI Responses requests', () => {
  it.each(['shorthand', 'responses'])('uses Grok 5 Beta defaults via %s', async (route) => {
    const model = 'grok-5-beta';
    const client =
      route === 'shorthand'
        ? createXAITextProvider(model, { env: { XAI_API_KEY: 'scoped-key' } })
        : provider(model);
    serve(billed);
    const result = await client.callApi('hello');
    expect(result).toMatchObject({ output: 'answer', cost: 1.25 });
    expect(request().url).toBe('https://api.grok.com/v1/responses');
    expect(request().headers.get('authorization')).toBe('Bearer scoped-key');
    const body = await request().json();
    expect(body.model).toBe(model);
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  it('translates Grok 5 Beta shorthand limits and resolves max effort from test variables', async () => {
    const client = createXAITextProvider('grok-5-beta', {
      config: { max_tokens: 8192, reasoning_effort: '{{ effort }}' },
    });
    await client.callApi('hello', context({}, {}, { effort: 'max' }));
    expect(request().url).toBe('https://api.grok.com/v1/responses');
    const body = await request().json();
    expect(body).toMatchObject({
      store: false,
      reasoning: { effort: 'max' },
      max_output_tokens: 8192,
    });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('uses the Grok 5 Beta endpoint and price for a provider model override', async () => {
    serve(cachedInput);
    const client = createXAITextProvider('grok-4.7', {
      config: { passthrough: { model: 'grok-5-beta' }, reasoning: { effort: 'max' } },
    });
    const result = await client.callApi('hello');
    expect(request().url).toBe('https://api.grok.com/v1/responses');
    expect(await request().json()).toMatchObject({
      model: 'grok-5-beta',
      reasoning: { effort: 'max' },
    });
    expect(result.cost).toBeCloseTo(0.0000178, 10);
  });

  it('omits the inherited sample count when a Grok 5 Beta prompt requests one sample', async () => {
    const client = createXAITextProvider('grok-5-beta', { config: { passthrough: { n: 2 } } });
    await client.callApi('hello', context({ n: 1 }));
    expect(request().url).toBe('https://api.grok.com/v1/responses');
    expect(await request().json()).not.toHaveProperty('n');
  });

  it.each([{ n: 2 }, { passthrough: { n: 2 } }])(
    'rejects multiple Grok 5 Beta samples before dispatch with %j',
    async (config) => {
      const result = await createXAITextProvider('grok-5-beta', { config }).callApi('hello');
      expect(result.error).toContain('grok-5-beta');
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('sends the scoped key to the scoped URL before ambient and regional defaults', async () => {
    mockProcessEnv({ XAI_API_BASE_URL: 'https://process.example/v1' });
    const responses = createXAIResponsesProvider('xai:responses:grok-4.7', {
      config: { region: 'us' },
      env: { XAI_API_KEY: 'scoped-key', XAI_API_BASE_URL: 'https://scoped.example/v1' },
    });
    expect(responses.id()).toBe('xai:responses:grok-4.7');
    await responses.callApi('hello');
    expect(request().url).toBe('https://scoped.example/v1/responses');
    expect(request().headers.get('authorization')).toBe('Bearer scoped-key');
    const body = await request().json();
    expect(body).toMatchObject({ model: 'grok-4.7', input: 'hello' });
    expect(body).not.toHaveProperty('reasoning');
  });

  it.each([
    ['config', { apiBaseUrl: 'https://proxy.example/v1/' }, {}],
    ['environment', {}, { XAI_API_BASE_URL: 'https://proxy.example/v1//' }],
  ])('joins the %s base URL ending in a slash to /responses once', async (_source, config, env) => {
    const responses = createXAIResponsesProvider('xai:responses:grok-4.7', {
      config,
      env: { XAI_API_KEY: 'scoped-key', ...env },
    });
    const result = await responses.callApi('hello');
    expect(result.error).toBeUndefined();
    expect(request().url).toBe('https://proxy.example/v1/responses');
  });

  it('inserts the endpoint before a gateway query without rewriting its value', async () => {
    using debug = vi.spyOn(logger, 'debug');
    const responses = provider('grok-4.7', {
      apiBaseUrl: 'https://proxy.example/v1//?route=alpha/&api_key=gateway-secret',
    });
    const result = await responses.callApi('hello');
    expect(result.output).toBe('answer');
    expect(request().url).toBe(
      'https://proxy.example/v1/responses?route=alpha/&api_key=gateway-secret',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain('gateway-secret');
  });

  it('loads a prompt-selected tool file and returns the callback result', async () => {
    const tool = {
      type: 'function',
      name: 'weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    };
    const dir = createTempDir();
    try {
      const file = path.join(dir, 'tools.json');
      await writeFile(file, JSON.stringify([tool]));
      post.mockResolvedValue(
        Response.json({
          output: [{ type: 'function_call', name: 'weather', arguments: '{"city":"Lima"}' }],
        }),
      );
      const result = await provider('grok-4.3', {
        tools: 'file://{{file}}',
        functionToolCallbacks: {
          weather: async (args: string) => `Sunny in ${JSON.parse(args).city}`,
        },
      }).callApi('hello', context({}, {}, { file }));
      expect((await request().json()).tools).toEqual([tool]);
      expect(result.output).toBe('Sunny in Lima');
    } finally {
      removeTempDir(dir);
    }
  });

  it('sends xAI server tools and their options to the regional endpoint', async () => {
    const tools = [
      { type: 'code_execution' },
      { type: 'file_search', vector_store_ids: ['collection_123'], max_num_results: 3 },
      { type: 'collections_search', collection_ids: ['collection_456'], max_num_results: 2 },
      {
        type: 'mcp',
        server_url: 'https://mcp.example',
        server_label: 'example',
        server_description: 'Example server',
        authorization: 'Bearer token',
      },
    ];
    const settings = {
      tools,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'high' },
      max_tool_calls: 4,
    };
    await provider('grok-4.3', { region: 'eu-west-1', ...settings }).callApi('hello');
    expect(request().url).toBe('https://eu-west-1.api.x.ai/v1/responses');
    expect(await request().json()).toMatchObject(settings);
  });

  it('rejects an unsupported service tier before sending', async () => {
    await expect(provider('grok-4.5', { service_tier: 'flex' }).callApi('hello')).rejects.toThrow(
      'Invalid xAI service_tier',
    );
    expect(post).not.toHaveBeenCalled();
  });

  const sampling = { presence_penalty: 0.5, frequency_penalty: 0.7, stop: ['END'] };
  const passthrough = { model: 'grok-4.6', reasoning: { effort: 'xhigh' }, ...sampling };

  it.each([
    [
      'grok-5-beta',
      { reasoning: { effort: 'max' }, passthrough: sampling },
      {},
      'grok-5-beta',
      'max',
    ],
    [
      'grok-4.7',
      { reasoning: { effort: 'medium' }, passthrough: sampling },
      {},
      'grok-4.7',
      'medium',
    ],
    ['grok-3-mini', { passthrough }, {}, 'grok-4.6', 'xhigh'],
    ['grok-3-mini', {}, { passthrough }, 'grok-4.6', 'xhigh'],
  ] as const)(
    'filters %s using the capabilities selected by %j and %j',
    async (model, config, overrides, sent, effort) => {
      await provider(model, { max_output_tokens: 128, ...config }).callApi(
        'hello',
        context(overrides),
      );
      const body = await request().json();
      expect(body).toMatchObject({ model: sent, reasoning: { effort }, max_output_tokens: 128 });
      for (const key of Object.keys(sampling)) {
        expect(body).not.toHaveProperty(key);
      }
    },
  );

  it.each([
    ['grok-5-beta', 'low'],
    ['grok-5-beta', 'medium'],
    ['grok-5-beta', 'high'],
    ['grok-4.3', 'none'],
    ['grok-4.20-multi-agent', 'xhigh'],
    ['grok-4.6', 'xhigh'],
  ])('accepts %s effort %s', async (model, effort) => {
    await provider(model, { reasoning: { effort } }).callApi('hello');
    expect((await request().json()).reasoning).toEqual({ effort });
  });

  it.each([
    ['grok-5-beta', 'none'],
    ['grok-5-beta', 'xhigh'],
    ['grok-4.7', 'max'],
    ['grok-4.6', 'none'],
    ['grok-4.6', 'minimal'],
    ['grok-4.5', 'xhigh'],
    ['grok-4.5-latest', 'none'],
    ['grok-build-latest', 'xhigh'],
    ['grok-4.3', 'xhigh'],
  ])('validates against passthrough %s with effort %s', async (model, effort) => {
    const result = await provider('grok-4.7', {
      passthrough: { model, reasoning: { effort } },
    }).callApi('hello');
    expect(result.error).toContain(`${model} does not support reasoning.effort`);
    expect(post).not.toHaveBeenCalled();
  });

  it('renders template effort for 4.5 before validation', async () => {
    const reasoning = { effort: '{{effort}}' };
    await provider('grok-4.5', { reasoning }).callApi('hello', context({}, {}, { effort: 'high' }));
    expect((await request().json()).reasoning).toEqual({ effort: 'high' });
    const rejected = await provider('grok-4.5', { passthrough: { reasoning } }).callApi(
      'hello',
      context({}, {}, { effort: 'none' }),
    );
    expect(rejected.error).toContain('grok-4.5 does not support reasoning.effort');
    expect(post).toHaveBeenCalledOnce();
  });

  it('renders a direct effort and keeps other fields literal on a 4.7 remote test', async () => {
    const options = {
      passthrough: {
        model: 'grok-4.7',
        reasoning: { effort: '{{ effort }}', summary: '{{ note }}' },
      },
    };
    await provider('grok-4.7').callApi('hello', {
      ...context(options, {}, { effort: 'xhigh', note: 'private-marker' }),
      test: { options, metadata: { __promptfoo: { remote: true } } },
    });
    expect((await request().json()).reasoning).toEqual({ effort: 'xhigh', summary: '{{ note }}' });
  });

  it.each(['none', '{{ candidate | lower }}', '{{ missing }}', 'private-marker'])(
    'rejects unsupported 4.7 effort %s without disclosing its value',
    async (effort) => {
      const result = await provider('grok-4.7', { passthrough: { reasoning: { effort } } }).callApi(
        'hello',
        context({}, {}, { candidate: 'HIGH' }),
      );
      expect(result.error).toContain('reasoning');
      expect(result.error).not.toMatch(/private-marker|API key/i);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('rejects a test variable when templating is disabled', async () => {
    mockProcessEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' });
    const result = await provider('grok-4.7').callApi(
      'hello',
      context({}, { reasoning: { effort: '{{ effort }}' } }, { effort: 'xhigh' }),
    );
    expect(result.error).toContain('reasoning effort');
    expect(post).not.toHaveBeenCalled();
  });

  const high = { reasoning: { effort: 'high' } };
  const partial = { passthrough: { model: 'grok-4.7' } };
  it.each([
    [high, context({}, { reasoning: null })],
    [{ passthrough: high }, context(partial)],
    [{ passthrough: high }, context({}, partial)],
  ] as const)('clears 4.7 reasoning in %j with %j', async (config, ctx) => {
    await provider('grok-4.7', config).callApi('hello', ctx);
    expect(await request().json()).not.toHaveProperty('reasoning');
  });

  it('lets test reasoning replace provider passthrough and rejects conflicting test options', async () => {
    const low = { reasoning: { effort: 'low' } };
    const responses = provider('grok-4.7', { passthrough: high });
    await responses.callApi('hello', context({}, low));
    expect((await request().json()).reasoning).toEqual(low.reasoning);
    const result = await responses.callApi('hello', context({}, { ...low, passthrough: high }));
    expect(result.error).toContain('both test options and test passthrough');
    expect(post).toHaveBeenCalledOnce();
  });
});

describe('Responses accounting', () => {
  it.each([
    [255_999, 0.168999],
    [256_000, 0.338],
  ])('prices all Grok 5 Beta tokens at the rate for %i prompt tokens', async (input, cost) => {
    serve({
      input_tokens: input,
      input_tokens_details: { cached_tokens: 100_000 },
      output_tokens: 1000,
      output_tokens_details: { reasoning_tokens: 500 },
    });
    const result = await provider('grok-5-beta').callApi('hello');
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it('retains encrypted reasoning and bills the US rate on output inclusive of reasoning', async () => {
    post.mockResolvedValue(
      Response.json({
        output: [encrypted, message('answer')],
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          total_tokens: 1500,
          input_tokens_details: { cached_tokens: 800 },
          output_tokens_details: { reasoning_tokens: 20 },
        },
      }),
    );
    const result = await provider('grok-4.7', { region: 'us' }).callApi('hello');
    expect(request().url).toBe('https://us.api.x.ai/v1/responses');
    expect(await request().json()).not.toHaveProperty('include');
    expect(result.output).toBe('answer');
    expect(result.raw).toMatchObject({ output: expect.arrayContaining([encrypted]) });
    expect(result.tokenUsage?.completionDetails).toMatchObject({
      reasoning: 20,
      cacheReadInputTokens: 800,
    });
    expect(result.cost).toBeCloseTo(0.00418, 10);
  });

  it.each([
    ['grok-4.7', 'grok-4.3', 0.00375],
    ['grok-4.3', 'grok-4.7', 0.0088],
  ] as const)('prices %s by the outbound model %s in the US', async (model, sent, cost) => {
    serve({ input_tokens: 1000, output_tokens: 1000 });
    const result = await provider(model, { region: 'us', passthrough: { model: sent } }).callApi(
      'hello',
    );
    expect((await request().json()).model).toBe(sent);
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it('charges the US priority bill once for a reusable response with reasoning', () =>
    withCompletedCache(async () => {
      serve({ ...billed, output_tokens_details: { reasoning_tokens: 3 } }, 'priority');
      const responses = provider('grok-4.7', { region: 'us', service_tier: 'priority' });
      expect(await responses.callApi('hello')).toMatchObject({ output: 'answer', cost: 1.25 });
      expect((await request().json()).service_tier).toBe('priority');
      expect(await responses.callApi('hello')).toMatchObject({
        output: 'answer',
        cost: 0,
        cached: true,
        tokenUsage: { cached: 15, total: 15 },
      });
      expect(post).toHaveBeenCalledOnce();
    }));

  it.each([
    [
      'grok-3-mini',
      { input_tokens: 0, output_tokens: 200, output_tokens_details: { reasoning_tokens: 50 } },
      0.0001,
    ],
    [
      'grok-3-mini-beta',
      { input_tokens: 500, output_tokens: 0, output_tokens_details: { reasoning_tokens: 200 } },
      0.00025,
    ],
    ['grok-4.20', usage, 0.000025],
    ['grok-4.3', cachedInput, 0.0000166],
    [
      'grok-4.3',
      { input_tokens: 0, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
      0.0000125,
    ],
  ] as const)('estimates %s with %j when ticks are absent', async (model, tokens, cost) => {
    serve(tokens);
    expect((await provider(model).callApi('hello')).cost).toBeCloseTo(cost, 10);
  });

  it('keeps the cost unknown when usage is missing', async () => {
    serve();
    const result = await provider('unknown-model').callApi('hello');
    expect(result.output).toBe('answer');
    expect(result.cost).toBeUndefined();
  });

  it.each([
    [{ passthrough: { service_tier: 'flex' } }, 'priority', 'default', 0.00005],
    [{ passthrough: { service_tier: 'priority' } }, 'default', 'priority', 0.0001],
    [{ service_tier: 'priority' }, 'priority', undefined, 0.00005],
  ] as const)(
    'overrides %j with prompt tier %s and bills for confirmation %s',
    async (config, service_tier, confirmed, cost) => {
      serve(usage, confirmed);
      const result = await provider('grok-4.5', config).callApi('hello', context({ service_tier }));
      expect((await request().json()).service_tier).toBe(service_tier);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  const custom = { inputCost: 3e-6, outputCost: 15e-6, cacheReadCost: 0.75e-6 };
  it.each([
    [{ cost: 0.001 }, 'default', billed, 0.015],
    [{ cost: 0.001 }, 'priority', billed, 0.015],
    [custom, 'default', cachedInput, 0.000087],
    [custom, 'priority', billed, 0.000087],
  ] as const)('uses custom rates %j on %s responses', async (config, confirmed, tokens, cost) => {
    serve(tokens, confirmed);
    const result = await provider('grok-4.5', { ...config, service_tier: 'priority' }).callApi(
      'hello',
    );
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it('charges for an invalid prompt and reuses a subsequent message refusal for free', () =>
    withCompletedCache(async () => {
      refuse(billed);
      const responses = provider('grok-4.3');
      expect(await responses.callApi('hello')).toMatchObject({
        isRefusal: true,
        cached: false,
        cost: 1.25,
        tokenUsage: { prompt: 10, completion: 5, total: 15 },
      });
      const content = [{ type: 'refusal', refusal: 'Blocked response' }];
      post.mockResolvedValue(
        Response.json({ output: [{ type: 'message', role: 'assistant', content }], usage: billed }),
      );
      const refusal = { isRefusal: true, output: 'Blocked response' };
      expect(await responses.callApi('hello')).toMatchObject({
        ...refusal,
        cached: false,
        cost: 1.25,
      });
      const result = await responses.callApi('hello');
      expect(result).toMatchObject({ ...refusal, cached: true, cost: 0 });
      expect(result.tokenUsage).toMatchObject({ cached: 15, total: 15 });
      expect(result.tokenUsage?.prompt).toBeUndefined();
      expect(result.tokenUsage?.completion).toBeUndefined();
      expect(post).toHaveBeenCalledTimes(2);
    }));

  it.each([
    {
      reason: 'max_output_tokens',
      block: { type: 'reasoning', summary: [] },
      output: '',
      finishReason: 'length',
      refusal: undefined,
    },
    {
      reason: 'content_filter',
      block: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'refusal', refusal: 'Declined' }],
      },
      output: 'Declined',
      finishReason: 'content_filter',
      refusal: true,
    },
  ])(
    'keeps a reported zero charge on $reason with billed tokens',
    async ({ reason, block, output, finishReason, refusal }) => {
      const data = {
        id: 'resp_partial',
        model: 'served-model',
        status: 'incomplete',
        incomplete_details: { reason },
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          total_tokens: 30,
          cost_in_usd_ticks: 0,
          output_tokens_details: { reasoning_tokens: 20 },
        },
        output: [block],
      };
      post.mockResolvedValueOnce(Response.json(data));
      const result = await provider('grok-4.3').callApi('hello');
      expect(result.error).toBeUndefined();
      expect(result.isRefusal).toBe(refusal);
      expect(result.raw).toEqual(data);
      expect(result).toMatchObject({
        output,
        finishReason,
        cost: 0,
        cached: false,
        tokenUsage: { prompt: 10, completion: 20, total: 30, completionDetails: { reasoning: 20 } },
        metadata: {
          responseId: 'resp_partial',
          model: 'served-model',
          responseStatus: 'incomplete',
          incompleteReason: reason,
        },
      });
    },
  );

  it('applies confirmed priority pricing to a refusal', async () => {
    refuse(usage, 'priority');
    const result = await provider('grok-4.5').callApi('hello');
    expect(result.isRefusal).toBe(true);
    expect(result.cost).toBeCloseTo(0.0001, 10);
  });

  it.each([
    { config: {}, tokens: cachedInput, cost: 0.0000166 },
    { config: { passthrough: { model: 'grok-4.5' } }, tokens: cachedInput, cost: 0.0000364 },
    {
      config: { inputCost: 0.002, outputCost: 0.003, cacheReadCost: 0.0005 },
      tokens: billed,
      cost: 0.023,
    },
    {
      config: { passthrough: { model: 'custom-model' }, inputCost: 0.002 },
      tokens: { input_tokens: 10, output_tokens: 0, cost_in_usd_ticks: 12_500_000_000 },
      cost: 0.02,
    },
    { config: {}, tokens: { ...cachedInput, output_tokens: 0 }, cost: 0.0000041 },
    {
      config: {},
      tokens: {
        input_tokens: 10,
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 5 },
      },
      cost: 0.000025,
    },
  ])(
    'estimates refusal cost for $tokens with prompt options $config',
    async ({ config, tokens, cost }) => {
      refuse(tokens);
      const result = await provider('grok-4.3').callApi('hello', context(config));
      expect(result.isRefusal).toBe(true);
      expect((await request().json()).model).toBe(config.passthrough?.model ?? 'grok-4.3');
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  it.each([undefined, { input_tokens: 0, output_tokens: 0 }])(
    'keeps refusal cost unknown on usage %j',
    async (tokens) => {
      refuse(tokens);
      const result = await provider('grok-4.3').callApi('hello');
      expect(result.isRefusal).toBe(true);
      expect(result.cost).toBeUndefined();
    },
  );
});

describe('streamed xAI Responses', () => {
  const delta = (text: string) => ({ type: 'response.output_text.delta', delta: text });
  const summary = { type: 'response.reasoning_summary_text.delta', delta: 'internal reasoning' };
  const completed = (...output: object[]) => ({
    type: 'response.completed',
    response: { id: 'resp_stream', model: 'grok-4.3', output, usage },
  });
  function stream(events: (string | object)[], config = {}) {
    const sse = events
      .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n`)
      .join('\n');
    post.mockResolvedValue(new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }));
    return provider('grok-4.3', { ...config, stream: true }).callApi('hello');
  }

  it('recovers the authenticated stream after malformed data without logging it in silent mode', async () => {
    const secret = 'not-json-secret-sentinel';
    using debug = vi.spyOn(logger, 'debug');
    const reasoning = { ...encrypted, summary: [{ text: 'internal reasoning' }] };
    const result = await stream(
      [
        summary,
        delta('par'),
        secret,
        delta('tial'),
        completed(reasoning, message('final answer')),
        '[DONE]',
      ],
      { include: ['reasoning.encrypted_content'], headers: { 'x-promptfoo-silent': 'true' } },
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    expect(request().url).toBe('https://api.x.ai/v1/responses');
    expect(request().headers.get('authorization')).toBe('Bearer scoped-key');
    expect(await request().json()).toMatchObject({
      stream: true,
      include: ['reasoning.encrypted_content'],
    });
    expect(post).toHaveBeenCalledOnce();
    expect(result.output).toBe('final answer');
    expect(result.raw?.output).toContainEqual(
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'opaque-payload' }),
    );
    expect(result.tokenUsage).toEqual({ prompt: 10, completion: 5, total: 15, numRequests: 1 });
  });

  it('joins a base URL ending in a slash to /responses once', async () => {
    const result = await stream([delta('answer'), completed(message('answer')), '[DONE]'], {
      apiBaseUrl: 'https://proxy.example/v1/',
    });
    expect(request().url).toBe('https://proxy.example/v1/responses');
    expect(result.output).toBe('answer');
  });

  it('assembles plain and nested deltas without including reasoning summaries', async () => {
    const result = await stream([
      summary,
      delta('final '),
      { type: 'response.output_text.delta', output_text: { delta: 'ans' } },
      { type: 'response.output_text.delta', output_text: { delta: 'wer' } },
      '[DONE]',
    ]);
    expect(result.output).toBe('final answer');
  });

  it('discards partial output after a terminal error', async () => {
    const result = await stream([
      delta('partial'),
      { type: 'error', error: { code: 'server_error', message: 'capacity exhausted' } },
    ]);
    expect(result.error).toMatch(
      /xAI streaming response error \(server_error\).*capacity exhausted/,
    );
    expect(result.output).toBeUndefined();
  });

  it('preserves tool output and citations from completed messages', async () => {
    const annotations = [{ url: 'https://example.com', title: 'Example' }];
    const search = { type: 'web_search_call', id: 'ws_1', status: 'completed' };
    const reasoning = { type: 'reasoning', summary: [{ text: 'internal reasoning' }] };
    const result = await stream(
      [
        summary,
        delta('the answer is 42'),
        completed(reasoning, search, message('the answer is 42', annotations)),
        '[DONE]',
      ],
      { tools: [{ type: 'web_search' }] },
    );
    expect(result.output).toContain('Web Search Call');
    expect(result.output).toContain('the answer is 42');
    expect(result.output).not.toContain('internal reasoning');
    expect(result.metadata?.annotations).toEqual(annotations);
    expect(result.raw?.annotations).toEqual(annotations);
  });

  it('returns an error for a stream without content', async () => {
    const result = await stream(['not-json', '[DONE]']);
    expect(result.error).toContain('xAI streaming response did not include output content');
    expect(result.output).toBeUndefined();
  });
});

describe('thrown 502 handling', () => {
  const genericSuffix = '\n\nIf this persists, verify your API key at https://x.ai/';

  it.each([
    'Error parsing response from http://localhost:25020/v1/responses: Unexpected token',
    'Request timed out after 150200 ms',
    'Request timed out after 502 ms',
    'Error parsing response from http://localhost/502/v1/responses: HTTP 200 OK',
    'prompt is too long: 502 tokens',
    'prompt is too long: 15021 tokens',
    'request_id: req_a5020f',
  ])('does not report a bad gateway when "%s" merely contains 502', async (message) => {
    post.mockRejectedValueOnce(new Error(message));

    const result = await withFetchRetryContext(0, () => provider('grok-4.3').callApi('hello'));

    expect(result.error).toBe(
      `xAI API error: Request failed after 0 retries: Error: ${message}${genericSuffix}`,
    );
  });

  it.each([
    'Error parsing response from https://api.x.ai/v1/responses: Unexpected token. HTTP 502 Bad Gateway. Received text: Bad Gateway',
    'HTTP 502',
    'Request failed with status code 502',
    'upstream returned 502: retry later',
    'Bad Gateway',
  ])('still reports a bad gateway for "%s"', async (message) => {
    post.mockRejectedValueOnce(new Error(message));

    const result = await withFetchRetryContext(0, () => provider('grok-4.3').callApi('hello'));

    expect(result.error).toContain('502 Bad Gateway - This often indicates an invalid API key.');
  });
});

describe('current Grok shorthand', () => {
  const create = (config = {}) =>
    createXAITextProvider('grok-4.7', {
      config: { apiKey: 'test-key', ...config },
    });

  it('protects requested history when the prompt requires Chat', async () => {
    const provider = create({ previous_response_id: 'resp_1' });
    const result = await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'test', config: { seed: 42 } },
      vars: {},
    });
    expect(result.error).toContain('xai:responses:');
    expect(post).not.toHaveBeenCalled();
  });

  it('translates function calls and their results for Responses', async () => {
    const fn = { name: 'get_weather', arguments: '{"location":"Paris"}' };
    const messages = [
      { role: 'assistant', tool_calls: [{ type: 'function', id: 'weather', function: fn }] },
      { role: 'tool', tool_call_id: 'weather', content: 'Sunny' },
    ];
    const { body } = await create().getOpenAiBody(JSON.stringify(messages));
    expect(body.input).toEqual([
      { type: 'function_call', call_id: 'weather', ...fn },
      { type: 'function_call_output', call_id: 'weather', output: 'Sunny' },
    ]);
  });

  it('provides the same invalid-call verdict for plain text as the Chat validator', () => {
    const provider = create();
    expect(() => provider.validateFunctionToolCall?.('hello')).toThrow(
      expect.objectContaining({ name: 'InvalidToolCallError' }),
    );
  });

  it.each([
    ['grok-4.6', 2048],
    ['grok-4.20-0309-non-reasoning', 1024],
  ] as const)(
    'preserves the effective Chat limit on %s when both caps are configured',
    async (model, limit) => {
      const provider = createXAITextProvider(model, {
        config: { max_tokens: 1024, max_completion_tokens: 2048 },
      });
      const { body } = await provider.getOpenAiBody('hello');
      expect(body.max_output_tokens).toBe(limit);
    },
  );

  it('resolves test aliases over prompt and provider options', async () => {
    const provider = create({ max_tokens: 100, reasoning_effort: 'low' });
    const { body } = await provider.getOpenAiBody('hello', {
      prompt: {
        raw: 'hello',
        label: 'test',
        config: { max_output_tokens: 200, reasoning: { effort: 'medium' } },
      },
      vars: { effort: 'xhigh' },
      test: {
        options: { passthrough: { max_completion_tokens: 300, reasoning_effort: '{{effort}}' } },
      },
    });
    expect(body).toMatchObject({ max_output_tokens: 300, reasoning: { effort: 'xhigh' } });
  });

  it('sends regional tool requests using the xAI key and reported price', async () => {
    const provider = create({
      region: 'us',
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    });
    const data = {
      status: 'completed',
      output: [{ type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_in_usd_ticks: 100000 },
    };
    post.mockResolvedValueOnce(Response.json(data));
    const result = await provider.callApi('hello');

    expect(request().url).toBe('https://us.api.x.ai/v1/responses');
    expect(request().headers.get('authorization')).toBe('Bearer test-key');
    expect(await request().json()).toMatchObject({
      model: 'grok-4.7',
      store: false,
      tools: [{ type: 'function', name: 'lookup', strict: false }],
    });
    expect(result).toMatchObject({
      output: [{ type: 'function', id: 'call_1', function: { name: 'lookup', arguments: '{}' } }],
      finishReason: 'tool_calls',
      cost: 0.00001,
    });
  });

  it('reports zero incurred requests and cost for a cached grade', () =>
    withCompletedCache(async () => {
      serve(usage);
      const provider = create();
      await provider.callApi('Grade this answer');
      expect(await provider.callApi('Grade this answer')).toMatchObject({
        cached: true,
        cost: 0,
        tokenUsage: { cached: 15, numRequests: 0, incurredTokenUsage: {} },
      });
      expect(post).toHaveBeenCalledOnce();
    }));

  it.each([
    [{ passthrough: { conversation: 'conv_123' } }, false],
    [{ background: true }, false],
    [{ previous_response_id: 'resp_123' }, undefined],
    [{ store: true }, true],
  ] as const)('resolves storage for %o', async (config, expected) => {
    const { body } = await create(config).getOpenAiBody('hello');
    expect(body.store).toBe(expected);
  });

  it('uses xAI credentials and the original endpoint when synthesis replaces config', async () => {
    mockProcessEnv({
      XAI_API_KEY: 'xai',
      OPENAI_API_KEY: 'openai',
      OPENAI_BASE_URL: 'https://decoy.invalid',
    });
    const provider = create({ region: 'us' });
    provider.config = {};
    await provider.callApi('hello');

    expect(request().url).toBe('https://us.api.x.ai/v1/responses');
    expect(request().headers.get('authorization')).toBe('Bearer xai');
  });

  it.each([
    ['[{"role":"user","name":"Alice","content":"hello"}]', {}],
    [
      JSON.stringify([
        {
          role: 'assistant',
          tool_calls: [{ type: 'custom', id: 'c', custom: { name: 'echo', input: 'test' } }],
        },
      ]),
      {},
    ],
    ['hello', { seed: 5 }],
    ['hello', { passthrough: { model: 'grok-2' } }],
  ])('selects Chat just for a prompt that needs its protocol (%s, %j)', async (prompt, config) => {
    const provider = create();
    post.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'chat' } }] }));
    const result = await provider.callApi(prompt, {
      vars: {},
      prompt: { label: 'chat', raw: prompt, config },
    });
    expect(result.output).toBe('chat');
    expect((await provider.callApi('another request')).output).toBe('answer');
    expect(post.mock.calls.map(([r]) => r.url)).toEqual([
      'https://api.x.ai/v1/chat/completions',
      'https://api.x.ai/v1/responses',
    ]);
  });

  it.each([
    ['grok-4.7', {}, '[{"role":"user","name":"Alice","content":"hello"}]'],
    ['grok-4.3', { seed: 5 }, 'hello'],
  ] as const)('keeps Responses options when %s switches to Chat', async (model, settings, raw) => {
    const provider = createXAITextProvider(model, {
      config: {
        apiKey: 'test-key',
        max_output_tokens: 30,
        reasoning: { effort: 'low' },
        ...settings,
      },
    });
    const prompt = { label: 'test', raw, config: { reasoning: { effort: 'high' } } };
    await provider.callApi(raw, { vars: {}, prompt });

    expect(request().url).toBe('https://api.x.ai/v1/chat/completions');
    const body = await request().json();
    expect(body).toMatchObject({ max_completion_tokens: 30, reasoning_effort: 'high' });
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('rejects an invalid migrated effort without issuing a request', async () => {
    const result = await create({ reasoning_effort: 'none' }).callApi('hello');
    expect(result.error).toMatch(/grok-4.7 does not support reasoning.effort/);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not replay a failed Responses request through Chat', async () => {
    post.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'bad input' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    const result = await create().callApi('hello');
    expect(result.error).toContain('bad input');
    expect(result.metadata?.http?.status).toBe(400);
    expect(post).toHaveBeenCalledOnce();
  });
});
