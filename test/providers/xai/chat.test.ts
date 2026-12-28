import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import {
  calculateXAICost,
  createXAIProvider,
  GROK_3_MINI_MODELS,
  getXAICostInUsd,
} from '../../../src/providers/xai/chat';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache, withoutCache } from '../openai/shared';

const post = mockHttp('OPENAI_');
const request = () => post.mock.lastCall![0];
const input = 'hello';
const grok43 = ['grok-4.3', 'grok-4.3-latest', 'grok-latest'];
const grok45 = ['grok-4.5', 'grok-4.5-latest', 'grok-build-latest'];
const build = ['grok-build-0.1', 'grok-code-fast-1', 'grok-code-fast', 'grok-code-fast-1-0825'];
const legacyMini = [
  'grok-3-mini-beta',
  'grok-3-mini',
  'grok-3-mini-latest',
  'grok-3-mini-fast-beta',
];
const fixedEffort = [
  'grok-4-0709',
  'grok-4',
  'grok-4-latest',
  'grok-4-1-fast-reasoning',
  'grok-4-1-fast',
  'grok-4-1-fast-latest',
  'grok-4-1-fast-reasoning-latest',
  'grok-4-fast-reasoning',
  'grok-4-fast',
  'grok-4-fast-latest',
  'grok-4-fast-reasoning-latest',
];
const nonReasoning = [
  'grok-4-1-fast-non-reasoning',
  'grok-4-1-fast-non-reasoning-latest',
  'grok-4-fast-non-reasoning',
  'grok-4-fast-non-reasoning-latest',
];
const sampling = { presence_penalty: 0.5, frequency_penalty: 0.7, stop: ['END'] };
const provider = (model: string, config: Record<string, unknown> = {}) =>
  createXAIProvider(`xai:${model}`, { config: { config }, env: { XAI_API_KEY: 'scoped-key' } });
const context = (config = {}, options = {}, vars = {}) => ({
  prompt: { raw: input, label: input, config },
  test: { options },
  vars,
});
function serve(usage?: object, service_tier?: string) {
  post.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'answer' } }],
      usage,
      service_tier,
    }),
  );
}

function tokens(prompt: number, completion: number, cached = 0, reasoning = 0) {
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: reasoning },
  };
}

async function charge(model: string, usage?: object, config = {}, tier?: string) {
  serve(usage, tier);
  const result = await provider(model, config).callApi(input);
  expect(result.output).toBe('answer');
  return result.cost;
}

async function expectRestrictedRequest(expected: object, ...omitted: string[]) {
  const sent = await request().json();
  expect(sent).toMatchObject(expected);
  for (const key of [...Object.keys(sampling), ...omitted]) {
    expect(sent).not.toHaveProperty(key);
  }
}

aroundEach(withoutCache);
beforeEach(() => {
  mockProcessEnv({ XAI_API_BASE_URL: undefined, XAI_API_KEY: 'ambient-key' });
  serve();
});

describe('xAI chat requests', () => {
  it('requires a model name', () => {
    expect(() => createXAIProvider('xai:')).toThrow('Model name is required');
  });

  it('sends the scoped key and interpolated search parameters to the configured proxy', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'openai-key', OPENAI_TEMPERATURE: '0.9' });
    const chat = provider('grok-4.7', {
      apiBaseUrl: 'https://proxy.example/v1',
      region: 'us',
      temperature: 0,
      search_parameters: { mode: '{{mode}}', filter: 'latest' },
    });
    expect(chat.id()).toBe('xai:grok-4.7');
    expect(String(chat)).toContain('xAI Provider grok-4.7');
    for (const mode of ['on', 'off']) {
      await chat.callApi(input, context({}, {}, { mode }));
      expect(await request().json()).toMatchObject({
        model: 'grok-4.7',
        messages: [{ role: 'user', content: input }],
        temperature: 0,
        search_parameters: { mode, filter: 'latest' },
      });
      expect(request().url).toBe('https://proxy.example/v1/chat/completions');
      expect(request().headers.get('authorization')).toBe('Bearer scoped-key');
    }
  });

  it('redacts the top-level key from its serialized config', () => {
    const chat = provider('grok-4.7', { apiKey: 'test-key', temperature: 0.7 });
    const json = chat.toJSON!();
    expect(json).toMatchObject({
      provider: 'xai',
      model: 'grok-4.7',
      config: { temperature: 0.7 },
    });
    expect(json.config?.apiKey).toBeUndefined();
  });

  it('leaves unset effort, output cap and search parameters to the API', async () => {
    await provider('grok-4.7', {
      apiKey: 'config-key',
      passthrough: { max_completion_tokens: null },
    }).callApi(input);
    expect(request().headers.get('authorization')).toBe('Bearer config-key');
    expect(request().url).toBe('https://api.x.ai/v1/chat/completions');
    const body = await request().json();
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('search_parameters');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it.each([
    ['grok-4.7', 'high'],
    ['grok-4.6', 'xhigh'],
    ['grok-4.3', 'high'],
    ...grok43.map((model) => [model, 'none']),
    ...grok45.map((model) => [model, 'medium']),
  ])('sends %s effort %s with the reasoning token limit', async (model, effort) => {
    await provider(model).callApi(
      input,
      context({
        ...sampling,
        reasoning_effort: effort,
        max_completion_tokens: 80,
        temperature: 0.8,
      }),
    );
    await expectRestrictedRequest(
      { model, reasoning_effort: effort, temperature: 0.8, max_completion_tokens: 80 },
      'max_tokens',
    );
  });

  it.each([...new Set([...legacyMini, ...GROK_3_MINI_MODELS])])(
    'sends tunable effort and prices reasoning for the advertised mini model %s',
    async (model) => {
      expect(
        await charge(model, tokens(500, 500, 0, 200), { reasoning_effort: 'high' }),
      ).toBeCloseTo(0.0005, 12);
      expect((await request().json()).reasoning_effort).toBe('high');
    },
  );

  it.each([...fixedEffort, 'grok-4.20', 'grok-4.20-reasoning', 'grok-4.20-multi-agent'])(
    'keeps the reasoning token limit and strips effort for %s',
    async (model) => {
      await provider(model, {
        ...sampling,
        reasoning_effort: 'medium',
        max_completion_tokens: 80,
        temperature: 0.8,
      }).callApi(input);
      await expectRestrictedRequest(
        { model, temperature: 0.8, max_completion_tokens: 80 },
        'reasoning_effort',
        'max_tokens',
      );
    },
  );

  it.each([
    { models: [...nonReasoning, 'grok-4.20-non-reasoning'], limit: 32, cost: 2.625 },
    { models: build, limit: 80, cost: 2.1 },
  ])(
    'sends max_tokens=$limit and strips unsupported controls for $models',
    async ({ models, limit, cost }) => {
      serve({ prompt_tokens: 100_000, completion_tokens: 1_000_000 });
      for (const model of models) {
        const result = await provider(model, {
          ...sampling,
          max_tokens: 32,
          reasoning_effort: 'high',
          temperature: 0.8,
        }).callApi(input, context({ max_completion_tokens: limit }));
        expect(result.cost, model).toBeCloseTo(cost, 12);
        await expectRestrictedRequest(
          { model, temperature: 0.8, max_tokens: limit },
          'reasoning_effort',
          'max_completion_tokens',
        );
      }
    },
  );

  it.each([['grok-4.6', 'none'], ['grok-4.5', 'none'], ...grok45.map((model) => [model, 'xhigh'])])(
    'rejects %s effort %s before sending',
    async (model, reasoning_effort) => {
      const result = await provider(model).callApi(input, context({ reasoning_effort }));
      expect(result.error).toContain(`${model} does not support reasoning_effort`);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['grok-4.7', 'grok-4.3', 'xhigh'],
    ['grok-4.6', 'grok-4.5', 'xhigh'],
    ['grok-2', 'grok-4.5', 'none'],
  ])('rejects %s overridden with %s and effort %s', async (model, sent, reasoning_effort) => {
    const result = await provider(model).callApi(
      input,
      context({ passthrough: { model: sent, reasoning_effort } }),
    );
    expect(result.error).toContain(`${sent} does not support reasoning_effort`);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['grok-2', 'grok-4.5', 'medium'],
    ['grok-4.7', 'grok-4.3', 'none'],
    ['grok-4.3', 'grok-4.6', 'xhigh'],
  ])('adapts %s to reasoning capabilities of the prompt model %s', async (model, sent, effort) => {
    await provider(model).callApi(
      input,
      context({
        reasoning_effort: effort,
        max_completion_tokens: 80,
        passthrough: { model: sent, ...sampling },
      }),
    );
    await expectRestrictedRequest(
      { model: sent, reasoning_effort: effort, max_completion_tokens: 80 },
      'max_tokens',
    );
  });

  it('keeps sampling controls when a prompt replaces a reasoning model with Grok 2', async () => {
    await provider('grok-4.5').callApi(
      input,
      context({ passthrough: { model: 'grok-2', reasoning_effort: 'medium', ...sampling } }),
    );
    const body = await request().json();
    expect(body).toMatchObject({ model: 'grok-2', ...sampling });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['grok-4.7', 'OPENAI_MAX_TOKENS', 'max_completion_tokens', 'max_tokens'],
    ['grok-build-0.1', 'OPENAI_MAX_COMPLETION_TOKENS', 'max_tokens', 'max_completion_tokens'],
  ])('translates %s limit from %s to %s', async (model, env, field, omitted) => {
    mockProcessEnv({ [env]: '37' });
    await provider(model).callApi(input);
    const body = await request().json();
    expect(body[field]).toBe(37);
    expect(body).not.toHaveProperty(omitted);
  });

  it.each([
    [{ max_tokens: 32 }, { max_completion_tokens: 64 }],
    [{ max_completion_tokens: 32 }, { passthrough: { max_tokens: 64 } }],
    [{}, { max_tokens: 11, max_completion_tokens: 22, passthrough: { max_completion_tokens: 64 } }],
  ])(
    'normalizes Grok Build limits from provider %j and prompt %j',
    async (config, promptConfig) => {
      await provider('grok-build-0.1', config).callApi(input, context(promptConfig));
      const body = await request().json();
      expect(body.max_tokens).toBe(64);
      expect(body).not.toHaveProperty('max_completion_tokens');
    },
  );

  it.each([
    [
      'grok-4.3',
      { passthrough: { model: 'grok-build-0.1', max_completion_tokens: 64 } },
      'max_tokens',
      'max_completion_tokens',
      0.3,
    ],
    [
      'grok-build-0.1',
      { max_tokens: 64, passthrough: { model: 'grok-4.3' } },
      'max_completion_tokens',
      'max_tokens',
      0.375,
    ],
  ] as const)(
    'translates %s limits for the prompt override %j',
    async (model, promptConfig, field, omitted, cost) => {
      serve({ prompt_tokens: 100_000, completion_tokens: 100_000 });
      const result = await provider(model, { max_completion_tokens: 32 }).callApi(
        input,
        context(promptConfig),
      );
      const body = await request().json();
      expect(body.model).toBe(promptConfig.passthrough.model);
      expect(body[field]).toBe(64);
      expect(body).not.toHaveProperty(omitted);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  it('discards the old token limit when a prompt replaces passthrough with a Build model', async () => {
    await provider('grok-4.3', { omitDefaults: true, passthrough: { max_tokens: 111 } }).callApi(
      input,
      context({ passthrough: { model: 'grok-build-0.1' } }),
    );
    const body = await request().json();
    expect(body.model).toBe('grok-build-0.1');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  const partial = { passthrough: { model: 'grok-4.7' } };
  it.each([context(partial), context({}, partial)])(
    'discards replaced passthrough options %j',
    async (ctx) => {
      await provider('grok-4.7', {
        passthrough: { model: 'grok-4.7', reasoning_effort: 'high', max_completion_tokens: 256 },
      }).callApi(input, ctx);
      const body = await request().json();
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('max_completion_tokens');
    },
  );

  const cap = { max_completion_tokens: 256 };
  it.each([
    [cap, context({ max_completion_tokens: 64 })],
    [cap, context({ max_tokens: 64 })],
    [cap, context({ passthrough: { model: 'grok-4.7', max_tokens: 64 } })],
    [cap, context({}, { max_tokens: 64 })],
    [{ max_tokens: 64, max_completion_tokens: null }, context({}, { max_completion_tokens: null })],
  ])('takes the first non-null Grok 4.7 limit from %j with %j', async (config, ctx) => {
    await provider('grok-4.7', config).callApi(input, ctx);
    const body = await request().json();
    expect(body.max_completion_tokens).toBe(64);
    expect(body).not.toHaveProperty('max_tokens');
  });

  const conflict = { max_tokens: 32, max_completion_tokens: 64 };
  it.each([context(conflict), context({}, conflict)])(
    'rejects conflicting 4.7 output limits in %j',
    async (ctx) => {
      const result = await provider('grok-4.7').callApi(input, ctx);
      expect(result.error).toContain('conflicting max_tokens and max_completion_tokens');
      expect(post).not.toHaveBeenCalled();
    },
  );

  const override = { reasoning_effort: 'xhigh', max_completion_tokens: 128 };
  it.each([context(override), context({}, override)])(
    'applies effort and cap from %j to the provider passthrough model',
    async (ctx) => {
      await provider('grok-4.7', {
        passthrough: { model: 'grok-4.6', reasoning_effort: 'low', ...sampling, ...cap },
      }).callApi(input, ctx);
      await expectRestrictedRequest({ ...override, model: 'grok-4.6' }, 'max_tokens');
    },
  );

  it('renders a direct effort variable on a remote test', async () => {
    const options = { reasoning_effort: '{{ effort }}', passthrough: { model: 'grok-4.7' } };
    await provider('grok-4.7').callApi(input, {
      ...context(options, {}, { effort: 'xhigh' }),
      test: { options, metadata: { __promptfoo: { remote: true } } },
    });
    expect((await request().json()).reasoning_effort).toBe('xhigh');
  });

  it('lets test effort override provider passthrough and rejects conflicting test efforts', async () => {
    const low = { reasoning_effort: 'low' };
    const passthrough = { reasoning_effort: 'high' };
    const chat = provider('grok-4.7', { passthrough });
    await chat.callApi(input, context({}, low));
    expect((await request().json()).reasoning_effort).toBe('low');
    const result = await chat.callApi(input, context({}, { ...low, passthrough }));
    expect(result.error).toContain('both test options and test passthrough');
    expect(post).toHaveBeenCalledOnce();
  });

  it.each(['none', '{{ candidate | lower }}', '{{ missing }}', 'private-marker'])(
    'rejects unsupported 4.7 effort %s without disclosing its value',
    async (effort) => {
      const result = await provider('grok-4.7', { reasoning_effort: effort }).callApi(
        input,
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
      input,
      context({}, { reasoning_effort: '{{ effort }}' }, { effort: 'xhigh' }),
    );
    expect(result.error).toContain('reasoning effort');
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects the OpenAI flex tier', async () => {
    expect((await provider('grok-4.5', { service_tier: 'flex' }).callApi(input)).error).toContain(
      'Invalid xAI service_tier',
    );
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [{ passthrough: { service_tier: 'priority' } }, { service_tier: 'default' }, 'default'],
    [{ service_tier: 'priority' }, { passthrough: { reasoning_effort: 'low' } }, 'priority'],
    [
      { passthrough: { service_tier: 'priority' } },
      { passthrough: { reasoning_effort: 'low' } },
      undefined,
    ],
    [
      { service_tier: 'priority' },
      { service_tier: 'priority', passthrough: { service_tier: 'default' } },
      'default',
    ],
  ] as const)(
    'bills the base rate for an unconfirmed tier requested by %j with prompt %j',
    async (config, promptConfig, expected) => {
      serve(tokens(1000, 500, 800));
      const result = await provider('grok-4.7', config).callApi(input, context(promptConfig));
      expect((await request().json()).service_tier).toBe(expected);
      expect(result.cost).toBeCloseTo(0.0038, 12);
    },
  );
});

describe('xAI chat catalog and cost estimates', () => {
  // Prices for 80k cache reads and 1k output using xAI's 2026-08-31 catalog.
  it.each([
    { models: ['grok-4.7', 'grok-4.6'], below: 0.285998, at: 0.572 },
    { models: grok45, below: 0.269998, at: 0.54 },
    { models: build, below: 0.137999, at: 0.276 },
    {
      models: [
        ...grok43,
        'grok-4.20-0309-reasoning',
        'grok-4.20-0309-non-reasoning',
        'grok-4.20-multi-agent-0309',
        'grok-4.20',
        // The retired chat slugs also bill at Grok 4.3 rates, including long-context requests.
        ...fixedEffort,
        ...nonReasoning,
        'grok-3',
        'grok-3-latest',
        'grok-3-beta',
        'grok-3-fast',
        'grok-3-fast-beta',
        'grok-3-fast-latest',
      ],
      below: 0.16849875,
      at: 0.337,
    },
  ])('prices $models below and at the 200k input threshold', async ({ models, below, at }) => {
    for (const model of models) {
      expect(await charge(model, tokens(199_999, 1_000, 80_000)), model).toBeCloseTo(below, 12);
      expect(await charge(model, tokens(200_000, 1_000, 80_000)), model).toBeCloseTo(at, 12);
    }
  });

  it.each([
    ['grok-2-1212', tokens(1000, 500, 800), 0.007],
    ['grok-4.5', tokens(219, 0, 128, 50), 0.0005204],
    ['grok-4.5', tokens(200_001, 1000, 100_000, 500), 0.478004],
    ['grok-4.3', tokens(10, 0, 8), 0.0000041],
    ['grok-4.5', tokens(1000, 0, 1000), 0.0003],
    ['grok-4.5', tokens(1000, 0, 2000), 0.0003],
    ['grok-4.5', { ...tokens(1000, 0, -1), cost_in_usd_ticks: -1 }, 0.002],
    ['grok-4.5', { ...tokens(1000, 0), cost_in_usd_ticks: 0 }, 0],
  ] as const)('bills %s usage %j at $%s', async (model, usage, cost) => {
    expect(await charge(model, usage)).toBeCloseTo(cost, 12);
  });

  it('ignores overflowed ticks and cache counts when estimating the charge', async () => {
    post.mockResolvedValue(
      new Response(`{
      "choices": [{"message":{"content":"answer"}}],
      "usage": {"prompt_tokens":1000, "completion_tokens":0,
                "cost_in_usd_ticks":1e309, "prompt_tokens_details":{"cached_tokens":1e309}}
    }`),
    );
    expect((await provider('grok-4.5').callApi(input)).cost).toBeCloseTo(0.002, 12);
  });

  const us = { region: 'us' };
  const regular = tokens(1000, 500, 800);
  const custom = { inputCost: 0.001, outputCost: 0.002, cacheReadCost: 0.0005 };
  it.each([
    ['grok-4.7', { region: 'eu-west-1' }, regular, 0.0038],
    ['grok-4.7', { ...us, apiBaseUrl: 'https://us.api.x.ai.example.com/v1' }, regular, 0.0038],
    ['grok-4.6', us, regular, 0.00418],
    ['grok-4.7', us, tokens(200_000, 1000, 100_000), 0.5632],
    ['grok-4.7', { ...us, ...custom }, regular, 1.6],
  ] as const)(
    'prices %s using the endpoint and rates selected by %j',
    async (model, config, usage, cost) => {
      expect(await charge(model, usage, config)).toBeCloseTo(cost, 12);
    },
  );

  it('leaves usage unpriced for unpublished slugs or absent token counts', async () => {
    for (const model of ['grok-4.7-fast', 'grok-4.7-latest', 'grok-4.6-latest']) {
      expect(await charge(model, tokens(5, 2)), model).toBeUndefined();
    }
    expect(await charge('grok-4.5')).toBeUndefined();
    expect(await charge('grok-4.5', tokens(0, 0))).toBeUndefined();
  });

  it.each([
    [{ cost: 0.001 }, tokens(10, 20), 0.03],
    [{ inputCost: 0.002 }, tokens(10, 0), 0.02],
    [{ inputCost: 0.002, cacheReadCost: 0.0005 }, tokens(10, 0, 8), 0.008],
    [{ cacheReadCost: 0.0005 }, tokens(10, 0, 10), 0.005],
    [{ outputCost: 0.003 }, tokens(0, 5), 0.015],
    [{ inputCost: 0 }, tokens(10, 0), 0],
    [{ inputCost: 0.002 }, tokens(10, 1), undefined],
    [{ cacheReadCost: 0.0005 }, tokens(10, 0, 9), undefined],
    [{ outputCost: 0.003 }, tokens(1, 5), undefined],
  ] as const)(
    'requires custom rates %j to cover the consumed tokens %j',
    async (config, usage, cost) => {
      const billed = { ...usage, cost_in_usd_ticks: 123_456_789 };
      expect(await charge('custom-model', billed, config)).toEqual(
        cost === undefined ? undefined : expect.closeTo(cost, 12),
      );
    },
  );

  it.each([
    [custom, 1.6],
    [{ cost: 0.001 }, 1.5],
    [{ inputCost: 0.001 }, 1 + (500 * 12) / 1e6],
    [{ outputCost: 0.001 }, (200 * 4 + 800 * 0.6) / 1e6 + 0.5],
    [{ cacheReadCost: 0.001 }, (200 * 4 + 500 * 12) / 1e6 + 0.8],
    [{ cost: 0.002, inputCost: 0.001, outputCost: 0.003, cacheReadCost: 0.0005 }, 2.1],
    [{ cost: 0 }, 0],
    [{ inputCost: 0 }, (500 * 12) / 1e6],
    [{ outputCost: 0 }, (200 * 4 + 800 * 0.6) / 1e6],
    [{ cacheReadCost: 0 }, (200 * 4 + 500 * 12) / 1e6],
  ] as const)(
    'applies priority pricing only to catalog rates with overrides %j',
    async (config, expected) => {
      const usage = { ...regular, cost_in_usd_ticks: 123_456_789 };
      expect(
        await charge('grok-4.5', usage, { ...config, service_tier: 'priority' }, 'priority'),
      ).toBeCloseTo(expected, 12);
    },
  );

  it('preserves explicit output pricing with priority long-context input and cache rates', async () => {
    const usage = tokens(200_000, 1000, 100_000, 500);
    expect(await charge('grok-4.5', usage, { outputCost: 0.001 }, 'priority')).toBeCloseTo(
      (100_000 * 8 + 100_000 * 1.2) / 1e6 + 1.5,
      12,
    );
  });
});

describe('chat response accounting', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  const billed = { ...usage, cost_in_usd_ticks: 123_456_789 };

  // Real captures from 2026-08-31. xAI reports reasoning separately from completion_tokens.
  it.each([
    { model: 'grok-4.5', prompt: 4511, cached: 384, reasoning: 58, total: 4570, cost: 0.0087232 },
    { model: 'grok-4.6', prompt: 4653, cached: 4608, reasoning: 300, total: 4954, cost: 0.0042 },
  ])(
    'reproduces the live $model bill without ticks',
    async ({ model, prompt, cached, reasoning, total, cost }) => {
      serve({ ...tokens(prompt, 1, cached, reasoning), total_tokens: total });
      const result = await provider(model).callApi(input);
      expect(result).toMatchObject({
        output: 'answer',
        tokenUsage: {
          prompt,
          completion: 1,
          total,
          completionDetails: { reasoning, cacheReadInputTokens: cached },
        },
      });
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it('uses the US endpoint and rates for 4.7 with cached and reasoning tokens', async () => {
    const usage = { ...tokens(1000, 500, 800, 20), total_tokens: 1520 };
    expect(await charge('grok-4.7', usage, { region: 'us' })).toBeCloseTo(0.004312, 10);
    expect(request().url).toBe('https://us.api.x.ai/v1/chat/completions');
  });

  it.each([
    ['grok-4.7', 'grok-4.3', 0.00375],
    ['grok-4.3', 'grok-4.7', 0.0088],
  ] as const)('prices %s by the outbound model %s in the US', async (model, sent, cost) => {
    serve({ prompt_tokens: 1000, completion_tokens: 1000 });
    const result = await provider(model, { region: 'us', passthrough: { model: sent } }).callApi(
      input,
    );
    expect((await request().json()).model).toBe(sent);
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it('uses the reported cost even on a US priority request', async () => {
    expect(
      await charge('grok-4.7', billed, { region: 'us', service_tier: 'priority' }, 'priority'),
    ).toBe(0.0123456789);
  });

  it.each([
    ['priority', 'default', 0.00364],
    ['default', 'priority', 0.00728],
  ] as const)(
    'bills requested %s using confirmed %s rates',
    async (service_tier, confirmed, cost) => {
      serve(tokens(1000, 500, 800), confirmed);
      const result = await provider('grok-4.5', { service_tier }).callApi(input);
      expect((await request().json()).service_tier).toBe(service_tier);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it('applies the prompt rate when priority falls back to the default tier', async () => {
    serve({ ...tokens(10, 5, 8), cost_in_usd_ticks: 123_456_789 }, 'default');
    const chat = provider('grok-4.5', { service_tier: 'priority', cost: 0.002 });
    expect((await chat.callApi(input, context({ cost: 0.001 }))).cost).toBeCloseTo(0.015, 12);
  });

  it('bills each fresh refusal and reuses only the successful HTTP response', () =>
    withCompletedCache(async () => {
      const error = { code: 'invalid_prompt', message: 'Blocked prompt' };
      const message = { content: null, refusal: 'Blocked response' };
      const choices = [{ message, finish_reason: 'stop' }];
      post
        .mockResolvedValueOnce(Response.json({ error, usage: billed }, { status: 400 }))
        .mockResolvedValueOnce(Response.json({ choices, usage: billed }));
      const chat = provider('grok-4.5');
      for (const output of ['Blocked prompt', 'Blocked response']) {
        const result = await chat.callApi(input);
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({
          output: expect.stringContaining(output),
          isRefusal: true,
          cached: false,
          cost: 0.0123456789,
          tokenUsage: { prompt: 100, completion: 10, total: 110 },
        });
      }
      expect(await chat.callApi(input)).toMatchObject({
        output: expect.stringContaining('Blocked response'),
        isRefusal: true,
        cached: true,
        cost: 0,
        tokenUsage: { cached: 110, total: 110 },
      });
      expect(post).toHaveBeenCalledTimes(2);
    }));
});

describe('xAI chat errors', () => {
  it('passes the network failure to the caller', async () => {
    post.mockRejectedValue(new Error('Network timeout'));
    expect((await provider('grok-4', { maxRetries: 0 }).callApi(input)).error).toMatch(
      /API call error.*Network timeout/,
    );
  });
  it.each([
    [502, 'Bad Gateway', 'Upstream unavailable'],
    [401, 'Unauthorized', 'invalid API key provided'],
    [403, 'Forbidden', 'authentication error: credential expired'],
  ] as const)(
    'includes the status and xAI credential hint for %s',
    async (status, statusText, message) => {
      const chat = provider('grok-4', { maxRetries: 0 });
      serve({ prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 });
      post.mockResolvedValueOnce(Response.json({ error: { message } }, { status, statusText }));
      const result = await chat.callApi(input);
      expect(result.error).toContain(String(status));
      expect(result.error).toContain(message);
      expect(result.error).toContain('XAI_API_KEY');
      const recovered = await chat.callApi(input);
      expect(recovered.error).toBeUndefined();
      expect(recovered).toMatchObject({
        output: 'answer',
        tokenUsage: { prompt: 10, completion: 20, total: 30, numRequests: 1 },
      });
    },
  );
});

it.each([-1, 0.5, 1_000_000_001, Number.NaN, Infinity, -Infinity])(
  'rejects invalid prompt, completion, and reasoning counts (%s)',
  (tokens) => {
    for (const reasoningBilledSeparately of [false, true]) {
      const options = { reasoningBilledSeparately };
      expect(calculateXAICost('grok-4.5', {}, tokens, 500, 20, 0, options)).toBeUndefined();
      expect(calculateXAICost('grok-4.5', {}, 1000, tokens, 20, 0, options)).toBeUndefined();
      expect(calculateXAICost('grok-4.5', {}, 1000, 500, tokens, 0, options)).toBeUndefined();
    }
  },
);

it('rejects an overflowed sum of completion and separately billed reasoning tokens', () => {
  expect(
    calculateXAICost('grok-4.5', {}, 1000, Number.MAX_VALUE, Number.MAX_VALUE, 0, {
      reasoningBilledSeparately: true,
    }),
  ).toBeUndefined();
});

it('rejects fractional ticks and negative component rates even when total cost is positive', () => {
  expect(getXAICostInUsd({ cost_in_usd_ticks: 1.5 })).toBeUndefined();
  expect(calculateXAICost('grok-4.5', { inputCost: -1, outputCost: 10 }, 10, 10)).toBeUndefined();
});
