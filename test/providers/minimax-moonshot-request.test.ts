import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../src/providers';
import { createMiniMaxProvider, MINIMAX_CHAT_MODELS } from '../../src/providers/minimax';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

const send = mockHttp('OPENAI_');
const minimax = 'minimax:MiniMax-M3';
const m4 = 'MiniMax-M4';
const flash = 'MiniMax-M3.1-Flash';
const moonshot = 'moonshot:kimi-k3';
const mixedUsage = {
  prompt_tokens: 100,
  completion_tokens: 50,
  prompt_tokens_details: { cached_tokens: 40 },
};

function reply(usage: Record<string, unknown>, service_tier?: string) {
  send.mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
      usage,
      service_tier,
    }),
  );
}

aroundEach(withCompletedCache);
beforeEach(() => {
  reply(mixedUsage);
  return mockProcessEnv({
    MINIMAX_API_KEY: 'native',
    MOONSHOT_API_KEY: 'native',
    GATEWAY_KEY: 'gateway',
    OPENAI_API_KEY: 'unrelated',
    OPENAI_ORGANIZATION: 'unrelated',
    OPENAI_API_HOST: 'unrelated.invalid',
    OPENAI_API_BASE_URL: 'https://unrelated.invalid/v1',
    OPENAI_TEMPERATURE: '0',
    OPENAI_TOP_P: '0.1',
    OPENAI_MAX_TOKENS: '12',
    OPENAI_PRESENCE_PENALTY: '0.2',
    OPENAI_FREQUENCY_PENALTY: '0.3',
  });
});

function sent() {
  return send.mock.lastCall![0];
}

function load(id: string, config = {}) {
  return loadApiProvider(id, { options: { config } });
}

function context(config: Record<string, unknown>) {
  return { vars: {}, prompt: { raw: 'hello', label: 'hello', config } };
}

describe.each([
  ['minimax', 'MiniMax-M3', 'MINIMAX_API_KEY', 'https://api.minimax.io/v1'],
  ['moonshot', 'kimi-k3', 'MOONSHOT_API_KEY', 'https://api.moonshot.ai/v1'],
])('%s requests', (name, model, envar, base) => {
  const id = name + ':' + model;

  it('requires its native key and leaves sampling to the selected service', async () => {
    mockProcessEnv({ [envar]: undefined });
    const provider = await load(name + ':');
    expect(provider.id()).toBe(id);
    await expect(provider.callApi('hello')).rejects.toThrow(envar);
    expect(send).not.toHaveBeenCalled();
    mockProcessEnv({ [envar]: 'selected' });
    expect(await provider.callApi('hello')).toMatchObject({ output: 'answer' });
    expect(sent().url).toBe(base + '/chat/completions');
    expect(sent().headers.get('authorization')).toBe('Bearer selected');
    expect(sent().headers.has('openai-organization')).toBe(false);
    const body = await sent().json();
    expect(body).toMatchObject({ model });
    for (const field of [
      'temperature',
      'top_p',
      'presence_penalty',
      'frequency_penalty',
      'max_tokens',
      'max_completion_tokens',
      'reasoning_effort',
    ]) {
      expect(body).not.toHaveProperty(field);
    }
  });

  it('uses the selected gateway key and forwards explicit sampling', async () => {
    const params = {
      temperature: 0.7,
      top_p: 0.95,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      max_completion_tokens: 512,
    };
    const provider = await load(id, {
      apiBaseUrl: 'https://gateway.test/v1',
      apiKeyEnvar: 'GATEWAY_KEY',
      ...params,
    });
    await provider.callApi('hello');
    expect(sent().url).toBe('https://gateway.test/v1/chat/completions');
    expect(sent().headers.get('authorization')).toBe('Bearer gateway');
    const body = await sent().json();
    expect(body).toMatchObject(params);
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('uses an explicit key and redacts it from serialized options', async () => {
    const provider = await load(id, { apiKey: 'explicit-secret', temperature: 0.2 });
    await provider.callApi('hello');
    expect(sent().headers.get('authorization')).toBe('Bearer explicit-secret');
    expect(JSON.stringify(provider)).not.toContain('explicit-secret');
    expect(JSON.parse(JSON.stringify(provider))).toMatchObject({
      provider: name,
      model,
      config: { temperature: 0.2, apiBaseUrl: base, apiKeyEnvar: envar },
    });
  });

  it('retains passthrough sampling, including zeros, without inherited limits', async () => {
    const passthrough = { temperature: 0, top_p: 0.7, frequency_penalty: 0 };
    const provider = await load(id, { passthrough });
    await provider.callApi('hello');
    const body = await sent().json();
    expect(body).toMatchObject(passthrough);
    expect(body).not.toHaveProperty('presence_penalty');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it.each([
    [{ max_tokens: 7 }, {}],
    [
      { max_completion_tokens: 100 },
      { passthrough: { max_completion_tokens: null, max_tokens: 7 } },
    ],
    [{ max_completion_tokens: 100, passthrough: { max_tokens: 7 } }, {}],
    [{ max_tokens: 100, passthrough: { max_completion_tokens: 7 } }, {}],
    [{ max_tokens: 100 }, { max_completion_tokens: 7 }],
    [
      { max_completion_tokens: 100, passthrough: { max_completion_tokens: 150 } },
      { max_tokens: 7 },
    ],
    [{ max_completion_tokens: 100 }, { passthrough: { max_tokens: 7 } }],
  ])('normalizes the winning limit from %j and prompt %j', async (config, promptConfig) => {
    const provider = await load(id, config);
    await provider.callApi('hello', context(promptConfig));
    const body = await sent().json();
    expect(body).toMatchObject({ max_completion_tokens: 7 });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it.each([{ prompt_tokens: 100 }, { completion_tokens: 50 }])(
    'leaves partial usage %j unpriced',
    async (usage) => {
      reply(usage);
      const provider = await load(id, { cost: 0.01 });
      const result = await provider.callApi('hello');
      expect(result.output).toBe('answer');
      expect(result.cost).toBeUndefined();
    },
  );
});

describe('Moonshot requests', () => {
  it('renders effort for an effective K3 model, rejecting it for a K2 or generation model', async () => {
    const provider = await load('moonshot:chat:kimi-k2.6', { reasoning_effort: '{{ effort }}' });
    await provider.callApi('hello', {
      ...context({ passthrough: { model: 'kimi-k3-private' } }),
      vars: { effort: 'low' },
    });
    expect(await sent().json()).toMatchObject({
      model: 'kimi-k3-private',
      reasoning_effort: 'low',
    });

    const k3 = await load(moonshot, { reasoning_effort: 'max' });
    for (const model of ['kimi-k2.6', 'moonshot-v1-8k']) {
      await expect(k3.callApi('hello', context({ passthrough: { model } }))).rejects.toThrow(
        model + ' does not support reasoning_effort',
      );
    }
    expect(send).toHaveBeenCalledOnce();
  });

  it('omits injected defaults on K2 and accepts explicit overrides including forced reasoning', async () => {
    const provider = await load('moonshot:chat:kimi-k2.6');
    await provider.callApi('hello');
    const body = await sent().json();
    expect(body).toMatchObject({ model: 'kimi-k2.6' });
    for (const field of [
      'temperature',
      'top_p',
      'presence_penalty',
      'frequency_penalty',
      'max_tokens',
      'max_completion_tokens',
    ]) {
      expect(body).not.toHaveProperty(field);
    }
    await provider.callApi(
      'hello',
      context({ temperature: 1, max_tokens: 2048, passthrough: { reasoning_effort: 'max' } }),
    );
    const explicit = await sent().json();
    expect(explicit).toMatchObject({
      temperature: 1,
      max_completion_tokens: 2048,
      reasoning_effort: 'max',
    });
    expect(explicit).not.toHaveProperty('max_tokens');
  });

  it('restores sampling defaults on a legacy override and translates a prompt limit', async () => {
    const provider = await load('moonshot:chat', { passthrough: { model: 'moonshot-v1-8k' } });
    expect(provider.id()).toBe(moonshot);
    await provider.callApi('hello');
    expect(await sent().json()).toMatchObject({
      model: 'moonshot-v1-8k',
      temperature: 0,
      max_tokens: 12,
    });
    await provider.callApi('hello', context({ max_tokens: 7 }));
    const body = await sent().json();
    expect(body).toMatchObject({ model: 'moonshot-v1-8k', max_completion_tokens: 7 });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('reads native cached tokens at configured rates and leaves a replay unpriced', async () => {
    reply({ prompt_tokens: 1000, completion_tokens: 500, cached_tokens: 400 });
    const provider = await load(moonshot, {
      cost: 0.01,
      inputCost: 0.95 / 1e6,
      outputCost: 4 / 1e6,
      cacheReadCost: 0.16 / 1e6,
    });
    const billed = await provider.callApi('hello');
    expect(billed.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(400);
    expect(billed.cost).toBeCloseTo(0.002634, 12);
    const replay = await provider.callApi('hello');
    expect(replay).toMatchObject({ output: 'answer', cached: true });
    expect(replay.cost).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it('bills nested cache reads using prompt prices, falling back to a flat rate only when provided', async () => {
    const provider = await load(moonshot, { cost: 0.01 });
    expect((await provider.callApi('flat')).cost).toBeCloseTo(1.5, 12);
    expect(
      (await provider.callApi('custom', context({ inputCost: 0.02, cacheReadCost: 0.001 }))).cost,
    ).toBeCloseTo(1.74, 12);
    const unpriced = await load(moonshot);
    const result = await unpriced.callApi('unpriced');
    expect(result.output).toBe('answer');
    expect(result.cost).toBeUndefined();
  });
});

describe('MiniMax requests', () => {
  it.each([
    ['MiniMax-M4', 0.000205],
    ['MiniMax-M4-Highspeed', 0.00041],
    ['MiniMax-M3.1-Flash', 0.0000396],
    ['DeepSeek-Flash', 0.00007824],
  ] as const)('forwards thinking depth and prices cached input for %s', async (model, cost) => {
    const provider = await load('minimax:' + model, { reasoning_effort: '{{effort}}' });
    const result = await provider.callApi('hello', { ...context({}), vars: { effort: 'low' } });
    const body = await sent().json();
    expect(body).toMatchObject({ model, reasoning_effort: 'low' });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(result.cost).toBeCloseTo(cost, 12);
  });

  it('uses the requested model and actual endpoint for M4 US hosting rates', async () => {
    const provider = await load(minimax, {
      apiBaseUrl: 'https://api-us.minimax.io/v1',
      reasoning_effort: 'low',
    });
    const result = await provider.callApi(
      'hello',
      context({ passthrough: { model: 'MiniMax-M4-Highspeed', reasoning_effort: 'high' } }),
    );
    expect(sent().url).toBe('https://api-us.minimax.io/v1/chat/completions');
    expect(await sent().json()).toMatchObject({
      model: 'MiniMax-M4-Highspeed',
      reasoning_effort: 'high',
    });
    expect(result.cost).toBeCloseTo(0.000615, 12);
  });

  it('resolves an M4 effort callback against prompt variables', async () => {
    const provider = await load('minimax:MiniMax-M4', {
      reasoning_effort: ({ vars }: { vars: { effort: string } }) => vars.effort,
    });
    await provider.callApi('hello', { ...context({}), vars: { effort: 'high' } });
    expect(await sent().json()).toMatchObject({ reasoning_effort: 'high' });
  });

  it('does not send the M4 effort setting to a legacy model', async () => {
    const provider = await load('minimax:MiniMax-M4', { reasoning_effort: 'high' });
    await provider.callApi('hello', context({ passthrough: { model: 'MiniMax-M3' } }));
    expect(await sent().json()).not.toHaveProperty('reasoning_effort');
  });

  it('lists supported MiniMax chat models', () => {
    expect(MINIMAX_CHAT_MODELS.map(({ id }) => id)).toEqual([
      m4,
      'MiniMax-M4-Highspeed',
      flash,
      'DeepSeek-Flash',
      'MiniMax-M3',
    ]);
  });

  it.each([
    [{}, {}, undefined],
    [{ reasoning_effort: 'low' }, {}, 'low'],
    [{ reasoning_effort: 'low' }, { reasoning_effort: 'high' }, 'high'],
    [{ passthrough: { reasoning_effort: 'low' } }, { reasoning_effort: 'high' }, 'high'],
    [{ reasoning_effort: 'low' }, { passthrough: { reasoning_effort: 'medium' } }, 'medium'],
    [{ reasoning_effort: 'low', passthrough: { reasoning_effort: 'max' } }, {}, 'max'],
    [{ reasoning_effort: '{{ effort }}' }, {}, 'xhigh'],
    [{ reasoning_effort: 'low' }, { reasoning_effort: null }, undefined],
    [{ reasoning_effort: 'low' }, { passthrough: { reasoning_effort: null } }, undefined],
    [{ reasoning_effort: 'low', passthrough: { reasoning_effort: null } }, {}, undefined],
    [{ passthrough: { reasoning_effort: 'low' } }, { reasoning_effort: null }, undefined],
    [{ passthrough: { reasoning_effort: 'high' } }, { passthrough: { top_p: 0.9 } }, 'high'],
  ] as const)(
    'resolves effort from provider %j and prompt %j',
    async (config, overrides, expected) => {
      const provider = await load('minimax:' + flash, config);
      const result = await provider.callApi('hello', {
        ...context(overrides),
        vars: { effort: 'xhigh' },
      });
      expect(result.output).toBe('answer');
      const body = await sent().json();
      if (expected === undefined) {
        expect(body).not.toHaveProperty('reasoning_effort');
      } else {
        expect(body.reasoning_effort).toBe(expected);
      }
    },
  );

  it.each([
    ['minimax:' + flash, { service_tier: 'priority' }],
    ['minimax:' + flash, { passthrough: { service_tier: 'priority' } }],
    [minimax, { passthrough: { model: flash, service_tier: 'priority' } }],
  ] as const)(
    'omits the unsupported tier and uses flat Flash rates for %s with %j',
    async (id, config) => {
      reply(
        { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, cached_tokens: 100_000 },
        'priority',
      );
      const provider = await load(id, config);
      expect((await provider.callApi('hello')).cost).toBeCloseTo(0.7365, 12);
      const body = await sent().json();
      expect(body.model).toBe(flash);
      expect(body).not.toHaveProperty('service_tier');
    },
  );

  it.each([
    [minimax, m4, 'high', undefined, 0.000205],
    ['minimax:' + flash, 'MiniMax-M3', undefined, 'priority', 0.0001206],
  ] as const)(
    'uses the options and rates for %s overridden to %s',
    async (id, model, effort, tier, cost) => {
      const provider = await load(id, { service_tier: 'priority', reasoning_effort: 'high' });
      const result = await provider.callApi('hello', context({ passthrough: { model } }));
      const body = await sent().json();
      expect(body.model).toBe(model);
      expect(body.reasoning_effort).toBe(effort);
      expect(body.service_tier).toBe(tier);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it('sends rendered effort to Flash and prices the cached fraction of a response', async () => {
    send.mockResolvedValueOnce(
      Response.json({
        model: flash,
        choices: [
          {
            message: { role: 'assistant', content: 'Paris', reasoning_content: 'Capital city.' },
            finish_reason: 'stop',
          },
        ],
        usage: {
          total_tokens: 1500,
          prompt_tokens: 1200,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      }),
    );
    const provider = await load('minimax:' + flash, { reasoning_effort: '{{ effort }}' });
    const result = await provider.callApi('hello', { ...context({}), vars: { effort: 'medium' } });
    expect(sent().url).toBe('https://api.minimax.io/v1/chat/completions');
    const body = await sent().json();
    expect(body).toMatchObject({ model: flash, reasoning_effort: 'medium' });
    expect(body).not.toHaveProperty('temperature');
    expect(result.output).toContain('Thinking: Capital city.');
    expect(result.output).toContain('Paris');
    expect(result.tokenUsage?.completionDetails?.cacheReadInputTokens).toBe(800);
    expect(result.cost).toBeCloseTo(0.000252, 12);
  });

  it('rejects deprecated function_call before dispatch', async () => {
    const provider = await load(minimax, { function_call: 'auto' });
    await expect(provider.callApi('hello')).rejects.toThrow(
      /does not support function_call.*use tools/i,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['MiniMax-M3', 512_000, 1.3296],
    ['MiniMax-M3', 512_001, 2.6592006],
    [flash, 512_000, 0.6633],
    [flash, 1_000_000, 0.7365],
    [m4, 1_000_000, 3.825],
  ])(
    'prices %s for %i prompt tokens including cached input',
    async (model, prompt_tokens, cost) => {
      reply({ prompt_tokens, completion_tokens: 1_000_000, cached_tokens: 100_000 });
      const provider = await load('minimax:' + model);
      expect((await provider.callApi('hello')).cost).toBeCloseTo(cost, 12);
    },
  );

  it.each([
    'MiniMax-M2.5',
    'MiniMax-M2.5-highspeed',
    'MiniMax-M2.7',
    'MiniMax-M2.7-highspeed',
    'custom:v2',
  ])('leaves %s unpriced without an output rate', async (model) => {
    const provider = await load('minimax:' + model, { inputCost: 0.01 });
    const result = await provider.callApi('hello');
    expect(result.output).toBe('answer');
    expect(result.cost).toBeUndefined();
    expect(await sent().json()).toMatchObject({ model });
  });

  it('bills the model and rates selected by prompt overrides', async () => {
    const provider = await load(minimax, { inputCost: 0.01 });
    const result = await provider.callApi(
      'hello',
      context({ inputCost: 0.02, passthrough: { model: flash } }),
    );
    expect(await sent().json()).toMatchObject({ model: flash });
    expect(result.cost).toBeCloseTo(1.2000306, 12);
  });

  it.each(['MiniMax-M2.7', 'MiniMax-M2.7-highspeed'])(
    'does not use retired rates for %s on direct requests or overrides',
    async (model) => {
      reply({ prompt_tokens: 1_000_000, completion_tokens: 1_000_000, cached_tokens: 100_000 });
      const direct = await load('minimax:' + model);
      expect((await direct.callApi('hello')).cost).toBeUndefined();
      const provider = await load(minimax);
      const result = await provider.callApi('other', context({ passthrough: { model } }));
      expect(await sent().json()).toMatchObject({ model });
      expect(result.output).toBe('answer');
      expect(result.cost).toBeUndefined();
    },
  );

  it('clamps excess cached input to the prompt size', async () => {
    reply({ prompt_tokens: 100, completion_tokens: 0, cached_tokens: 200 });
    const provider = await load(minimax);
    expect((await provider.callApi('hello')).cost).toBeCloseTo(0.000006, 12);
  });

  it.each([
    [{ prompt_tokens_details: { cached_tokens: 40 } }, 40, 0.0000804],
    [{ input_tokens_details: { cached_tokens: 40 } }, 40, 0.0000804],
    [{ cached_tokens: 40 }, 40, 0.0000804],
    [{ prompt_tokens_details: { cached_tokens: 0 }, cached_tokens: 40 }, 0, 0.00009],
  ])('prices and reports cached input from %j', async (counters, cached, cost) => {
    reply({ prompt_tokens: 100, completion_tokens: 50, ...counters });
    const provider = await load(minimax);
    const result = await provider.callApi('hello');
    expect(result.tokenUsage).toMatchObject({
      prompt: 100,
      completionDetails: { cacheReadInputTokens: cached },
    });
    expect(result.cost).toBeCloseTo(cost, 14);
  });

  it('bills response priority on long-context mixed usage and preserves the estimate on replay', async () => {
    reply(
      { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, cached_tokens: 500_000 },
      'priority',
    );
    const provider = createMiniMaxProvider('minimax', {
      config: { config: { service_tier: 'default' } },
    });
    expect(provider.id()).toBe(minimax);
    expect((await provider.callApi('hello')).cost).toBeCloseTo(4.14, 12);
    expect(await provider.callApi('hello')).toMatchObject({
      output: 'answer',
      cached: true,
      cost: expect.closeTo(4.14, 12),
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('uses requested priority when the response omits the tier', async () => {
    const provider = await load(minimax, { passthrough: { service_tier: 'priority' } });
    expect((await provider.callApi('hello')).cost).toBeCloseTo(0.0001206, 12);
    expect(await sent().json()).toMatchObject({ service_tier: 'priority' });
  });

  it.each([
    ['MiniMax-M3', { inputCost: 0.01, outputCost: 0.02, cacheReadCost: 0.001 }, 1.64],
    ['MiniMax-M3', { cost: 0.01, cacheReadCost: 0 }, 1.1],
    ['MiniMax-M3', { cost: 0 }, 0],
    ['MiniMax-M3', { cost: 0.01 }, 1.5],
    ['private', { inputCost: 0.01, outputCost: 0.02, cacheReadCost: 0.001 }, 1.64],
    ['private', { inputCost: 0.01, outputCost: 0.02 }, 2],
    ['private', { cost: 0.0001, cacheReadCost: 0 }, 0.011],
    ['private', { inputCost: 0, outputCost: 0, cacheReadCost: 0 }, 0],
  ])('uses user prices for priority calls to %s with %j', async (model, config, cost) => {
    reply(mixedUsage, 'priority');
    const provider = await load(minimax);
    const result = await provider.callApi('hello', context({ ...config, passthrough: { model } }));
    expect(result.cost).toBeCloseTo(cost, 14);
  });

  it('reports an invalid model and distinguishes throttling', async () => {
    const provider = await load(minimax, { maxRetries: 0 });
    send.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'invalid model' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    expect((await provider.callApi('hello')).error).toMatch(/400 Bad Request.*invalid model/s);
    send.mockImplementation(async () =>
      Response.json(
        { error: { code: 'rate_limit_exceeded' } },
        { status: 429, headers: { 'retry-after': '1' } },
      ),
    );
    const limited = await provider.callApi('hello');
    expect(limited.metadata?.rateLimitKind).toBe('rate_limit');
    expect(limited.error).toContain('Rate limit exceeded');
  });
});
