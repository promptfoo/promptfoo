import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { loadApiProvider } from '../../../src/providers';
import { BedrockOpenAiResponsesProvider } from '../../../src/providers/bedrock/openaiResponses';
import { getBedrockTextRoute } from '../../../src/providers/bedrock/routing';
import {
  BedrockRuntimeChatProvider,
  BedrockRuntimeResponsesProvider,
} from '../../../src/providers/bedrock/runtimeOpenai';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { mockHttp } from '../mockHttp';

const send = mockHttp('AWS_');

function serve(data: unknown, init?: ResponseInit) {
  send.mockImplementation(async () =>
    typeof data === 'string' ? new Response(data, init) : Response.json(data, init),
  );
}

function expectCost(actual: number | undefined, expected: number | undefined) {
  if (expected === undefined) {
    expect(actual).toBeUndefined();
  } else {
    expect(actual).toBeCloseTo(expected, 12);
  }
}

function lastRequest() {
  return send.mock.lastCall![0];
}

const chatReply = {
  choices: [{ message: { role: 'assistant', content: 'READY' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  },
};
const responsesReply = {
  id: 'response',
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'READY' }] },
  ],
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
    input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  },
};

type Mode = 'chat' | 'responses';

function load(mode: Mode, model: string, config: object = {}) {
  return loadApiProvider(`bedrock:runtime:${mode}:${model}`, {
    options: { config: { apiKey: 'fixture', ...config } },
  });
}

function promptContext(config?: object) {
  return config
    ? { vars: {}, prompt: { raw: 'hello', label: 'hello', config: { ...config } } }
    : undefined;
}

async function post(mode: Mode, model: string, config: object = {}, promptConfig?: object) {
  serve(mode === 'chat' ? chatReply : responsesReply);
  const provider = await load(mode, model, config);
  const result = await withCacheEnabled(false, () =>
    provider.callApi('hello', promptContext(promptConfig)),
  );
  expect(result.output, result.error).toBe('READY');
  return lastRequest().json();
}

function modelPlacements(model: string, fallback: string) {
  const override = { passthrough: { model } };
  return [
    [model, {}, undefined],
    [fallback, override, undefined],
    [fallback, {}, override],
  ] as const;
}

beforeEach(() => {
  vi.stubEnv('OPENAI_API_KEY', 'unrelated-openai-key');
  vi.stubEnv('OPENAI_API_HOST', 'unrelated.example.com');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each([
  ['chat', BedrockRuntimeChatProvider, chatReply, 'chat/completions'],
  ['responses', BedrockRuntimeResponsesProvider, responsesReply, 'responses'],
] as const)('Bedrock Runtime %s', (mode, Provider, reply, path) => {
  it.each(['', 'Partial'])(
    'handles token-limited output %j for an Ergo profile override',
    async (text) => {
      const data =
        mode === 'chat'
          ? {
              ...reply,
              choices: [
                {
                  finish_reason: 'length',
                  message: { role: 'assistant', reasoning: 'Thinking', content: text },
                },
              ],
            }
          : {
              ...reply,
              status: 'incomplete',
              incomplete_details: { reason: 'max_output_tokens' },
              output: [
                { type: 'reasoning', summary: [{ text: 'Thinking' }] },
                { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
              ],
            };
      serve(data);
      const result = await new Provider('example.model', {
        config: { apiKey: 'fixture', passthrough: { model: 'global.amazon.ergo-1.0' } },
      }).callApi('hello');
      expect(result.finishReason).toBe('length');
      expect(result.tokenUsage?.completion).toBe(20);
      expect(result.cost).toBeGreaterThan(0);
      if (text) {
        expect(result.error).toBeUndefined();
        expect(result.output).toContain(text);
      } else {
        expect(result.error).toContain('token limit');
      }
    },
  );

  it.each([
    'us.amazon.ergo-1.0',
    'global.amazon.ergo-1.0',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.amazon.ergo-1.0',
  ])('sends supported reasoning settings when the prompt selects %s', async (model) => {
    const provider = new Provider('global.zai.glm-5.3', {
      config: {
        reasoning_effort: 'xhigh',
        temperature: 0,
        top_p: 0.9,
        ...(mode === 'chat' ? { max_tokens: 8192 } : { max_output_tokens: 8192 }),
      },
    });
    const { body } = await provider.getOpenAiBody('hello', {
      prompt: { raw: 'hello', label: 'hello', config: { passthrough: { model, stop: ['END'] } } },
      vars: {},
    });
    expect(body).toMatchObject({
      model,
      ...(mode === 'chat'
        ? { reasoning_effort: 'xhigh', max_completion_tokens: 8192 }
        : { reasoning: { effort: 'xhigh' }, max_output_tokens: 8192 }),
    });
    for (const key of ['max_tokens', 'temperature', 'top_p', 'stop']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it.each([
    'amazon.ergo-1.0',
    'eu.amazon.ergo-1.0',
    'arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0',
  ])('rejects invalid Ergo model override %s', async (model) => {
    const provider = new Provider('global.amazon.ergo-1.0', {
      config: { passthrough: { model } },
    });
    await expect(provider.getOpenAiBody('hello')).rejects.toThrow('cross-region inference profile');
  });

  async function call(model: string, config: Record<string, unknown> = {}) {
    const result = await new Provider(model, { config: { apiKey: 'fixture', ...config } }).callApi(
      'hello',
    );
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('READY');
    return result;
  }

  // Cache reads and writes count toward input in both wire formats.
  function serveUsage({
    input = 1000,
    output = 1000,
    read = 200,
    write = 100,
    tier,
  }: {
    input?: number;
    output?: number;
    read?: number;
    write?: number;
    tier?: string;
  } = {}) {
    const details = { cached_tokens: read, cache_write_tokens: write };
    const counts =
      mode === 'chat'
        ? { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: details }
        : { input_tokens: input, output_tokens: output, input_tokens_details: details };
    serve({ ...reply, service_tier: tier, usage: { ...counts, total_tokens: input + output } });
  }

  it.each([
    ['global.openai.gpt-6.3-astra', 'eu-west-1', 0.04668],
    ['us.openai.gpt-6.3-astra', 'ca-central-1', 0.051348],
    ['us.openai.gpt-6.3-astra', 'eu-west-1', undefined],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6.3-astra',
      'us-west-2',
      undefined,
    ],
  ] as const)('prices %s on supported Runtime routes from %s', async (model, region, cost) => {
    serveUsage();
    const result = await call(model, { region, reasoning_effort: 'max', temperature: 1 });
    const body = await lastRequest().json();
    expect(body).toMatchObject({
      model,
      ...(mode === 'chat' ? { reasoning_effort: 'max' } : { reasoning: { effort: 'max' } }),
    });
    expect(body).not.toHaveProperty('temperature');
    expectCost(result.cost, cost);
  });

  it.each([
    ['2027-03-01T07:59:59Z', 0.0042768],
    ['2027-03-01T08:00:00Z', 0.0085536],
  ] as const)(
    'uses the GPT-6.2 Astra response timestamp %s for Runtime Ultrafast',
    async (date, expected) => {
      serve({
        ...reply,
        [mode === 'chat' ? 'created' : 'created_at']: Date.parse(date) / 1000,
        service_tier: 'ultrafast',
      });
      const model = 'us.openai.gpt-6.2-astra';
      const result = await call(model, {
        region: 'us-east-1',
        reasoning_effort: 'max',
        temperature: 0.5,
      });
      expect(result.cost).toBeCloseTo(expected, 10);
      const request = lastRequest();
      expect(request.url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/${path}`);
      const body = await request.json();
      expect(body).toMatchObject({
        model,
        ...(mode === 'chat' ? { reasoning_effort: 'max' } : { reasoning: { effort: 'max' } }),
      });
      expect(body).not.toHaveProperty('temperature');
    },
  );

  it.each([
    ['global.openai.gpt-6.2-cyber', 'eu-west-1', 0.2334],
    ['us.openai.gpt-6.2-cyber', 'ca-central-1', 0.25674],
    ['us.openai.gpt-6.2-cyber', 'eu-west-1', undefined],
    [
      'arn:aws-us-gov:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-6.2-cyber',
      'us-east-1',
      undefined,
    ],
  ] as const)('preserves %s and uses Bedrock rates in %s', async (model, region, expected) => {
    serveUsage();
    const result = await call(model, { region, reasoning_effort: 'max', temperature: 1 });
    const body = await lastRequest().json();
    expect(body).toMatchObject({
      model,
      ...(mode === 'chat' ? { reasoning_effort: 'max' } : { reasoning: { effort: 'max' } }),
    });
    expect(body).not.toHaveProperty('temperature');
    expectCost(result.cost, expected);
  });

  it('does not price a GPT profile ARN outside its source region', async () => {
    const model = 'arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.openai.gpt-6-cyber';
    serveUsage();
    expect((await call(model, { region: 'us-east-1' })).cost).toBeUndefined();
  });

  it('preserves the GPT-6 Cyber profile with reasoning disabled', async () => {
    const model = 'us.openai.gpt-6-cyber';
    serveUsage();
    await call(model, { reasoning_effort: 'none' });
    expect(await lastRequest().json()).toMatchObject({
      model,
      ...(mode === 'chat' ? { reasoning_effort: 'none' } : { reasoning: { effort: 'none' } }),
    });
  });

  it('rejects disabled reasoning for GPT-6.2 Cyber', async () => {
    const provider = new Provider('us.openai.gpt-6.2-cyber', {
      config: { reasoning_effort: 'none' },
    });
    await expect(provider.getOpenAiBody('hello')).rejects.toThrow(
      'GPT-6.2 Cyber supports reasoning effort low',
    );
  });

  describe('GPT-6.1 Sol Ultrafast billing', () => {
    it.each([
      ['us.openai.gpt-6.1-sol', 3.650955, 7.2689364],
      ['global.openai.gpt-6.1-sol', 3.31905, 6.608124],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-6.1-sol',
        3.650955,
        7.2689364,
      ],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6.1-sol',
        3.31905,
        6.608124,
      ],
    ] as const)(
      'uses published short and long context rates for %s',
      async (model, short, long) => {
        for (const [input, expected] of [
          [272_000, short],
          [272_001, long],
        ]) {
          serveUsage({ input, read: 500, write: 250 });
          const result = await call(model, { service_tier: 'ultrafast' });
          expect(result.cost).toBeCloseTo(expected, 10);
          expect(result.tokenUsage).toMatchObject({ prompt: input, completion: 1000 });
          const request = lastRequest();
          expect(await request.json()).toMatchObject({
            model,
            service_tier: 'ultrafast',
          });
        }
      },
    );

    it.each([
      [{ inputCost: 0.000001, outputCost: 0.000002 }, 0.003],
      [{ cost: 0 }, 0],
      [{ inputCost: 0.000001 }, 0.061],
      [{ outputCost: 0.000002 }, 0.01202],
    ] as const)('preserves manual overrides %j', async (rates, expected) => {
      serveUsage({ tier: 'ultrafast' });
      const result = await call('global.openai.gpt-6.1-sol', {
        service_tier: 'ultrafast',
        ...rates,
      });
      expect(result.cost).toBeCloseTo(expected, 10);
    });

    it.each([
      ['default', 'ultrafast', 0.07002],
      ['ultrafast', 'default', 0.01167],
    ] as const)('prices requested %s using reported %s', async (requested, reported, expected) => {
      serveUsage({ tier: reported });
      const result = await call('global.openai.gpt-6.1-sol', { service_tier: requested });
      expect(result.cost).toBeCloseTo(expected, 10);
    });

    it('prices the effective model override', async () => {
      serveUsage({ tier: 'ultrafast' });
      const result = await call('us.openai.gpt-6-sol', {
        service_tier: 'ultrafast',
        passthrough: { model: 'global.openai.gpt-6.1-sol' },
      });
      expect(result.cost).toBeCloseTo(0.07002, 10);
    });

    it.each([
      ['us.openai.gpt-6.1-sol', 'priority'],
      ['us.openai.gpt-6.1-sol', 'flex'],
      ['us.openai.gpt-6.1-sol', 'reserved'],
      ['us.openai.gpt-6.1-sol', ''],
      ['us.openai.gpt-6.1-sol', 'unknown'],
      ['us.openai.gpt-6-sol', 'ultrafast'],
      ['us.openai.gpt-daybreak-blue-6-sol', 'priority'],
      ['us.openai.gpt-6-luna', 'ultrafast'],
      ['us.openai.gpt-5.6-terra', 'ultrafast'],
      ['us.openai.gpt-6-astra', 'priority'],
      ['us.zai.glm-5.3', 'ultrafast'],
      ['us.moonshotai.kimi-k3', 'ultrafast'],
      ['us.moonshotai.kimi-k3.1', 'ultrafast'],
    ])('does not invent rates for unsupported %s tier %s', async (model, tier) => {
      serveUsage({ tier });
      expect((await call(model)).cost).toBeUndefined();
    });

    it.each([
      [{ inputCost: 0.000001 }, undefined],
      [{ inputCost: 0.000001, outputCost: 0.000002 }, 0.003],
      [{ cost: 0 }, 0],
    ] as const)('uses manual rates %j for an unsupported GPT tier', async (rates, expected) => {
      serveUsage({ tier: 'priority' });
      expectCost((await call('us.openai.gpt-6.1-sol', rates)).cost, expected);
    });

    it.each([
      ['us.openai.gpt-daybreak-blue-6-sol', 'ca-central-1', 0.012859],
      ['global.openai.gpt-daybreak-blue-6-luna', 'eu-west-1', 0.0005845],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-daybreak-blue-6-luna',
        'us-west-2',
        undefined,
      ],
      ['us.openai.gpt-daybreak-blue-6-luna', 'eu-west-1', undefined],
      ['us.openai.gpt-6-luna', 'eu-west-1', undefined],
    ] as const)('sends %s with reasoning disabled in %s', async (model, region, expected) => {
      serveUsage();
      const result = await call(model, { region, reasoning_effort: 'none', temperature: 0.4 });
      expect(await lastRequest().json()).toMatchObject({
        model,
        temperature: 0.4,
        ...(mode === 'chat' ? { reasoning_effort: 'none' } : { reasoning: { effort: 'none' } }),
      });
      expectCost(result.cost, expected);
    });

    it('charges each request to the bearer-authenticated endpoint', async () => {
      serve(reply);
      const provider = new Provider('global.openai.gpt-6.1-sol', {
        config: { apiKey: 'fixture', service_tier: 'ultrafast' },
      });
      await withCacheEnabled(true, async () => {
        expectCost((await provider.callApi('hello')).cost, 0.001944);
        expectCost((await provider.callApi('hello')).cost, 0.001944);
      });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('leaves cost unknown when cache-write usage is missing', async () => {
      serve({
        ...reply,
        usage: {
          ...reply.usage,
          [mode === 'chat' ? 'prompt_tokens_details' : 'input_tokens_details']: {
            cached_tokens: 40,
          },
        },
      });
      const result = await call('global.openai.gpt-6.1-sol', { service_tier: 'ultrafast' });
      expect(result.cost).toBeUndefined();
    });
  });

  it.each([
    'xai.grok-4.6',
    'xai.grok-4.7',
    'moonshotai.kimi-k3',
    'moonshotai.kimi-k3.1',
    'zai.glm-5.3',
  ])('rejects profile-only model %s in selectors and overrides before dispatch', async (model) => {
    for (const id of [model, 'arn:aws:bedrock:us-east-1::foundation-model/' + model]) {
      const message = model.startsWith('moonshotai.kimi-')
        ? 'Kimi ' +
          model.slice('moonshotai.kimi-'.length).toUpperCase() +
          ' on Bedrock Runtime requires a system inference profile'
        : 'a system inference profile';
      for (const [selector, config, prompt] of modelPlacements(id, 'us.' + model)) {
        if (!prompt) {
          await expect(load(mode, selector, config)).rejects.toThrow(message);
        }
        const provider = new Provider(selector, { config: { apiKey: 'fixture', ...config } });
        await expect(provider.callApi('hello', promptContext(prompt))).rejects.toThrow(message);
      }
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(
    ['us', 'global', 'in'].flatMap((prefix) => [
      [prefix, 'kimi-k3'],
      [prefix, 'kimi-k3.1'],
    ]),
  )('forwards %s Kimi %s IDs and reasoning', async (prefix, kimi) => {
    const region = prefix === 'in' ? 'ap-south-1' : 'us-east-1';
    const controls = mode === 'chat' ? { max_tokens: 64 } : {};
    const expected =
      mode === 'chat'
        ? { reasoning_effort: 'none', max_completion_tokens: 64 }
        : { reasoning: { effort: 'none' } };
    for (const model of [
      `${prefix}.moonshotai.${kimi}`,
      `arn:aws:bedrock:${region}:123456789012:inference-profile/${prefix}.moonshotai.${kimi}`,
    ]) {
      for (const [selector, config, prompt] of modelPlacements(model, 'qwen.qwen3-coder-next')) {
        const body = await post(
          mode,
          selector,
          { region, reasoning_effort: 'none', ...controls, ...config },
          prompt,
        );
        const request = lastRequest();
        expect(request.url).toBe(
          `https://bedrock-runtime.${region}.amazonaws.com/openai/v1/${path}`,
        );
        expect(body).toMatchObject({ model, ...expected });
      }
    }
  });

  it.each(['moonshotai.kimi-k2.5', 'moonshotai.kimi-k3-custom', 'moonshotai.kimi-k3.1-custom'])(
    'does not apply the Kimi K3 profile requirement to similar Kimi model %s',
    async (model) => {
      expect((await post(mode, model)).model).toBe(model);
    },
  );

  it.each([
    { config: { inputCost: 0.01 }, expected: 1.000132 },
    { config: { inputCost: 0 }, expected: 0.000132 },
    { config: { outputCost: 0.02 }, expected: undefined },
  ])(
    'applies partial input overrides before unknown cache-write pricing (%j)',
    async ({ config, expected }) => {
      serveUsage({ input: 100, output: 20, read: 40, write: 10 });
      const result = await call('us.xai.grok-4.6', config);
      expectCost(result.cost, expected);
    },
  );

  it.each([
    ['us.zai.glm-5.3', 0.007656, 0.00740124],
    ['us.zai.glm-5.4', 0.00638, 0.0061677],
    ['global.zai.glm-5.4', 0.0058, 0.005607],
    ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.zai.glm-5.4', 0.00638, 0.0061677],
    ['global.zai.glm-5.3', 0.00696, 0.0067284],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.zai.glm-5.3',
      0.007656,
      0.00740124,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.zai.glm-5.3',
      0.00696,
      0.0067284,
    ],
  ] as const)(
    'uses published GLM profile prices for %s without double-counting cached input',
    async (model, standardCost, cacheCost) => {
      // AWS publishes separate US/global input, output, cache-read, and 30m cache-write rates:
      // https://aws.amazon.com/bedrock/pricing/#Z_AI
      for (const [read, write, expected] of [
        [0, 0, standardCost],
        [200, 100, cacheCost],
      ]) {
        serveUsage({ read, write });
        const result = await call(model);
        expect(result.cost).toBeCloseTo(expected, 12);
        expect(result.tokenUsage).toMatchObject({
          prompt: 1000,
          completion: 1000,
          total: 2000,
        });
        if (read || write) {
          expect(result.tokenUsage?.completionDetails).toMatchObject({
            cacheReadInputTokens: read,
            cacheCreationInputTokens: write,
          });
        }
        const request = lastRequest();
        expect(request.url).toContain(`/openai/v1/${path}`);
        expect((await request.json()).model).toBe(model);
      }
    },
  );

  it('does not price impossible GLM cache counts', async () => {
    serveUsage({ read: 700, write: 400 });
    expect((await call('us.zai.glm-5.4')).cost).toBeUndefined();
  });

  it.each([
    ['us', { inputCost: 0.01 }, 10.005808],
    ['global', { inputCost: 0.01 }, 10.00528],
    ['us', { outputCost: 0.02 }, 20.00159324],
    ['global', { outputCost: 0.02 }, 20.0014484],
    ['us', { inputCost: 0 }, 0.005808],
    ['global', { outputCost: 0 }, 0.0014484],
    ['us', { inputCost: 0.01, outputCost: 0.02 }, 30],
    ['global', { cost: 0.001 }, 2],
    ['us', { cost: 0 }, 0],
    ['global', { inputCost: 0, outputCost: 0 }, 0],
  ] as const)('honors GLM manual pricing for %s %j', async (profile, costs, expected) => {
    serveUsage();
    const result = await call(`${profile}.zai.glm-5.3`, costs);
    expect(result.cost).toBeCloseTo(expected, 12);
  });

  it.each([
    ['gpt-6-sol', 1000, 0.011933],
    ['gpt-6-sol', 272001, 1.10287],
    ['gpt-6-luna', 1000, 0.00059665],
    ['gpt-6-luna', 272001, 0.0551435],
  ] as const)(
    'uses published GPT6 rates including cache and long context (%s, %s)',
    async (model, input, globalCost) => {
      for (const [profile, multiplier] of [
        ['global', 1],
        ['us', 1.1],
      ] as const) {
        serveUsage({ input, read: 40, write: 10 });
        const result = await call(profile + '.openai.' + model);
        expect(result.cost).toBeCloseTo(globalCost * multiplier, 10);
      }
    },
  );

  it.each([
    ['global.openai.gpt-6-astra', 'us-east-1', 'ultrafast', 0.3507],
    ['us.openai.gpt-6-astra', 'us-east-1', 'ultrafast', 0.38577],
    ['global.openai.gpt-6.1-terra', 'us-east-1', 'default', 0.005835],
    ['us-gov.openai.gpt-5.6-terra', 'us-gov-east-1', 'default', 0.0184815],
    ['in.openai.gpt-5.6-luna', 'ap-south-1', 'default', 0.0015059],
  ] as const)(
    'prices the Runtime profile %s in %s through a custom endpoint',
    async (model, region, tier, expected) => {
      serveUsage({ tier });
      const result = await call(model, { apiBaseUrl: 'https://proxy.example/openai/v1', region });
      expectCost(result.cost, expected);
    },
  );

  it.each([
    ['global.openai.gpt-5.6-cyber', 'us-east-1', 0.0855625],
    ['us.openai.gpt-5.6-cyber', 'us-east-2', 0.09411875],
    ['us-gov.openai.gpt-5.6-cyber', 'us-gov-west-1', 0.115509375],
    ['global.openai.gpt-daybreak-blue-5.6-sol', 'us-west-2', 0.034225],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-daybreak-blue-5.6-sol',
      'us-east-1',
      0.0376475,
    ],
    ['us-gov.openai.gpt-5.4', 'us-gov-east-1', undefined],
    [
      'arn:aws-us-gov:bedrock:us-gov-east-1:123456789012:inference-profile/us-gov.openai.gpt-5.6-cyber',
      'us-gov-west-1',
      undefined,
    ],
  ] as const)(
    'preserves the Runtime profile %s and prices only published routes',
    async (model, region, expected) => {
      serveUsage();
      const result = await call(model, { region, reasoning_effort: 'high', temperature: 0.5 });
      const body = await lastRequest().json();
      expect(body).toMatchObject({
        model,
        ...(mode === 'chat' ? { reasoning_effort: 'high' } : { reasoning: { effort: 'high' } }),
      });
      expect(body).not.toHaveProperty('temperature');
      expectCost(result.cost, expected);
    },
  );

  it.each(['us.openai.gpt-5.6-cyber', 'global.openai.gpt-daybreak-blue-5.6-sol'])(
    'requires a cache-write breakdown on Runtime for %s',
    async (model) => {
      const usage =
        mode === 'chat'
          ? { prompt_tokens: 1000, completion_tokens: 1000 }
          : { input_tokens: 1000, output_tokens: 1000 };
      serve({ ...reply, usage });
      expect((await call(model)).cost).toBeUndefined();
    },
  );

  it.each([
    ['2026-11-30T23:59:59Z', 0.0007216],
    ['2026-12-01T00:00:00Z', 0.001012],
  ] as const)(
    'uses the Sol 5.6 response timestamp %s for the Bedrock promotion',
    async (date, expected) => {
      for (const model of ['us.openai.gpt-5.6-sol', 'us.openai.gpt-daybreak-blue-5.6-sol']) {
        serve({ ...reply, [mode === 'chat' ? 'created' : 'created_at']: Date.parse(date) / 1000 });
        expectCost((await call(model)).cost, expected);
      }
    },
  );

  it.each(['us.openai.gpt-5.4', 'global.openai.gpt-5.5', 'future.unpriced-model'])(
    'keeps unpublished Bedrock rates unknown for %s',
    async (model) => {
      serve(reply);
      const result = await call(model, { inputCost: 0.01 });
      expect(result.cost).toBeUndefined();
    },
  );

  it('does not price an unsupported GPT6 service tier', async () => {
    serve({ ...reply, service_tier: 'priority' });
    const result = await call('us.openai.gpt-6-sol');
    expect(result.cost).toBeUndefined();
  });

  it('forwards Bedrock guardrail headers without adding SDK wrappers to the body', async () => {
    serve(reply);
    const headers = {
      'X-Amzn-Bedrock-GuardrailIdentifier': 'guardrail-fixture',
      'X-Amzn-Bedrock-GuardrailVersion': '1',
    };
    await call('us.openai.gpt-5.6-sol', { headers });
    for (const [name, value] of Object.entries(headers)) {
      expect(lastRequest().headers.get(name)).toBe(value);
    }
    const body = await lastRequest().json();
    expect(body).not.toHaveProperty('extra_headers');
  });

  it.each([
    { tier: 'default', cacheWrite: 0, manual: false, expected: 0.000286 },
    { tier: 'default', cacheWrite: 10, manual: false, expected: undefined },
    { tier: 'default', cacheWrite: 10, manual: true, expected: 1.4 },
    { tier: 'priority', cacheWrite: 0, manual: false, expected: 0.0005005 },
    { tier: 'priority', cacheWrite: 10, manual: false, expected: undefined },
    { tier: 'priority', cacheWrite: 10, manual: true, expected: 1.4 },
  ] as const)(
    'preserves cache-write pricing uncertainty (tier: $tier, writes: $cacheWrite, manual: $manual)',
    async ({ tier, cacheWrite, manual, expected }) => {
      serveUsage({ input: 100, output: 20, read: 40, write: cacheWrite });
      const provider = new Provider('us.xai.grok-4.6', {
        config: {
          apiKey: 'fixture',
          service_tier: tier,
          ...(manual ? { inputCost: 0.01, outputCost: 0.02 } : {}),
        },
      });
      const result = await provider.callApi('hello');
      expect(result.error).toBeUndefined();
      expectCost(result.cost, expected);
      expect(result.tokenUsage?.completionDetails?.cacheCreationInputTokens).toBe(cacheWrite);
    },
  );

  it.each([
    ['global.xai.grok-4.6', 0.0077, 0.013475, 0.00385],
    ['us.xai.grok-4.6', 0.00847, 0.0148225, 0.004235],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.xai.grok-4.6',
      0.0077,
      0.013475,
      0.00385,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.xai.grok-4.6',
      0.00847,
      0.0148225,
      0.004235,
    ],
    ['global.xai.grok-4.7', 0.0077, 0.013475, 0.00385],
    ['us.xai.grok-4.7', 0.00847, 0.0148225, 0.004235],
    ['global.moonshotai.kimi-k3', 0.017535, 0.03068625, 0.0087675],
    ['us.moonshotai.kimi-k3', 0.0192885, 0.033754875, 0.00964425],
    ['in.moonshotai.kimi-k3', 0.0192885, undefined, undefined],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.moonshotai.kimi-k3',
      0.017535,
      0.03068625,
      0.0087675,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.moonshotai.kimi-k3',
      0.0192885,
      0.033754875,
      0.00964425,
    ],
    [
      'arn:aws:bedrock:ap-south-1:123456789012:inference-profile/in.moonshotai.kimi-k3',
      0.0192885,
      undefined,
      undefined,
    ],
    ['global.moonshotai.kimi-k3.1', 0.02334, 0.040845, 0.01167],
    ['us.moonshotai.kimi-k3.1', 0.025674, 0.0449295, 0.012837],
    ['in.moonshotai.kimi-k3.1', 0.025674, undefined, undefined],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.moonshotai.kimi-k3.1',
      0.02334,
      0.040845,
      0.01167,
    ],
    [
      'arn:aws:bedrock:ap-south-1:123456789012:inference-profile/in.moonshotai.kimi-k3.1',
      0.025674,
      undefined,
      undefined,
    ],
  ] as const)(
    'prices only documented Runtime HTTP tiers for %s',
    async (model, standard, priority, flex) => {
      for (const [tier, expected] of [
        ['default', standard],
        ['priority', priority],
        ['flex', flex],
      ] as const) {
        serveUsage({ write: model.includes('kimi-k3') ? 100 : 0 });
        const result = await call(model, {
          region: model.includes('in.moonshotai.kimi-k3') ? 'ap-south-1' : 'us-east-1',
          service_tier: tier,
        });
        expectCost(result.cost, expected);
        const request = lastRequest();
        expect(await request.json()).toMatchObject({ model, service_tier: tier });
      }
    },
  );

  it.each([
    ['global.xai.grok-4.6', 'priority', { inputCost: 0.01 }, 10.0105],
    ['global.xai.grok-4.6', 'priority', { outputCost: 0.02 }, 20.002975],
    ['global.xai.grok-4.6', 'priority', { inputCost: 0 }, 0.0105],
    ['global.xai.grok-4.6', 'priority', { outputCost: 0 }, 0.002975],
    ['global.xai.grok-4.6', 'flex', { inputCost: 0.01 }, 10.003],
    ['global.xai.grok-4.6', 'flex', { outputCost: 0.02 }, 20.00085],
    ['us.xai.grok-4.6', 'priority', { inputCost: 0.01, outputCost: 0.02 }, 30],
    ['us.xai.grok-4.6', 'priority', { cost: 0 }, 0],
    ['global.moonshotai.kimi-k3', 'priority', { inputCost: 0.01 }, 10.02625],
    ['global.moonshotai.kimi-k3', 'priority', { outputCost: 0.02 }, 20.00443625],
    ['global.moonshotai.kimi-k3', 'priority', { inputCost: 0 }, 0.02625],
    ['global.moonshotai.kimi-k3', 'priority', { outputCost: 0 }, 0.00443625],
    ['global.moonshotai.kimi-k3', 'flex', { inputCost: 0.01 }, 10.0075],
    ['global.moonshotai.kimi-k3', 'flex', { outputCost: 0.02 }, 20.0012675],
    ['us.moonshotai.kimi-k3', 'priority', { inputCost: 0.01, outputCost: 0.02 }, 30],
    ['us.moonshotai.kimi-k3', 'ultrafast', { inputCost: 0.01, outputCost: 0.02 }, 30],
    ['us.moonshotai.kimi-k3', 'priority', { cost: 0 }, 0],
    ['in.moonshotai.kimi-k3', 'priority', { inputCost: 0.01, outputCost: 0.02 }, 30],
    ['in.moonshotai.kimi-k3', 'priority', { cost: 0 }, 0],
    ['in.moonshotai.kimi-k3', 'priority', { inputCost: 0 }, undefined],
    ['in.moonshotai.kimi-k3', 'flex', { outputCost: 0 }, undefined],
    ['global.moonshotai.kimi-k3.1', 'priority', { inputCost: 0.01 }, 10.035],
    ['global.moonshotai.kimi-k3.1', 'priority', { outputCost: 0.02 }, 20.005845],
    ['global.moonshotai.kimi-k3.1', 'flex', { inputCost: 0.01 }, 10.01],
    ['in.moonshotai.kimi-k3.1', 'priority', { inputCost: 0 }, undefined],
  ] as const)(
    'keeps Runtime manual rates authoritative for %s %s %j',
    async (model, tier, costs, expected) => {
      serveUsage({ write: model.includes('kimi-k3') ? 100 : 0 });
      const result = await call(model, {
        region: model.startsWith('in.') ? 'ap-south-1' : 'us-east-1',
        service_tier: tier,
        ...costs,
      });
      expectCost(result.cost, expected);
    },
  );

  it.each([
    ['global.moonshotai.kimi-k3', 100, 0.0087675],
    ['global.moonshotai.kimi-k3.1', 100, 0.01167],
    ['global.xai.grok-4.6', 0, 0.00385],
  ] as const)('prices the reported tier for %s from India', async (model, cacheWrite, expected) => {
    serveUsage({ write: cacheWrite, tier: 'flex' });
    const result = await call(model, {
      region: 'ap-south-1',
      passthrough: { service_tier: 'priority' },
    });
    expect(result.cost).toBeCloseTo(expected, 12);
    const request = lastRequest();
    expect((await request.json()).service_tier).toBe('priority');
  });

  it.each([
    ['default', 0.010164],
    ['priority', 0.017787],
    ['flex', 0.005082],
  ] as const)('prices GovCloud Grok 4.7 on the reported %s tier', async (serviceTier, expected) => {
    serveUsage({ write: 0, tier: serviceTier });
    const result = await call('us.xai.grok-4.7', {
      region: 'us-east-1',
      apiBaseUrl: 'https://bedrock-runtime-fips.us-gov-east-1.amazonaws.com/openai/v1',
    });
    expectCost(result.cost, expected);
  });

  it('does not invent a price for a reported Kimi Reserved tier', async () => {
    serveUsage({ tier: 'reserved' });
    const result = await call('global.moonshotai.kimi-k3');
    expect(result.cost).toBeUndefined();
  });

  it.each(['global.xai.grok-4.6', 'global.moonshotai.kimi-k3'])(
    'keeps HTTP tier cost unknown without usage for %s',
    async (model) => {
      serve({ ...reply, usage: undefined, service_tier: 'priority' });
      const result = await call(model);
      expect(result.cost).toBeUndefined();
    },
  );

  if (mode === 'chat') {
    it.each([
      'qwen.qwen3-coder-next',
      'arn:aws:bedrock:us-east-1::foundation-model/qwen.qwen3-coder-next',
    ])('does not borrow legacy Qwen prices for %s', async (model) => {
      for (const [costs, expected] of [
        [{}, undefined],
        [{ inputCost: 0 }, undefined],
        [{ outputCost: 0 }, undefined],
        [{ inputCost: 0.0000005, outputCost: 0.0000012 }, 0.0017],
        [{ cost: 0 }, 0],
      ] as const) {
        serveUsage({ read: 0, write: 0 });
        const result = await call(model, costs);
        expectCost(result.cost, expected);
      }
    });
  }

  it('pins the Runtime endpoint and preserves profile IDs and Bedrock authentication', async () => {
    serve(reply);
    const provider = new Provider('us.openai.gpt-5.6-sol', {
      config: {
        apiKey: 'bedrock-fixture',
        region: 'us-east-1',
        reasoning_effort: 'low',
        ...(mode === 'chat' ? { max_completion_tokens: 64 } : { max_output_tokens: 64 }),
      },
    });
    const result = await provider.callApi('hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('READY');
    const request = lastRequest();
    expect(request.url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/${path}`);
    expect(request.headers.get('authorization')).toBe('Bearer bedrock-fixture');
    const body = await request.json();
    expect(body.model).toBe('us.openai.gpt-5.6-sol');
    expect(body.temperature).toBeUndefined();
    expect(mode === 'chat' ? body.reasoning_effort : body.reasoning.effort).toBe('low');
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
  });

  it('preserves client functions, structured output and explicit extra request fields', async () => {
    serve(reply);
    const lookup = {
      name: 'lookup',
      description: 'Lookup',
      parameters: { type: 'object', properties: {} },
    };
    const tool = { type: 'function', function: lookup };
    const format = { type: 'json_object' };
    const passthrough = {
      metadata: { suite: 'fixture' },
      ...(mode === 'chat' ? { response_format: format } : { text: { format } }),
    };
    await call('us.openai.gpt-5.6-sol', { tools: [tool], passthrough });
    expect(await lastRequest().json()).toMatchObject({
      ...passthrough,
      tools: [mode === 'chat' ? tool : { type: 'function', ...lookup }],
    });
  });

  it.each([
    ['global', {}, 0.00092],
    ['us', {}, 0.001012],
    ['global', { inputCost: 0.01 }, 1.0006],
    ['us', { inputCost: 0.01 }, 1.00066],
    ['global', { outputCost: 0.02 }, 0.40032],
    ['us', { outputCost: 0.02 }, 0.400352],
    ['global', { inputCost: 0 }, 0.0006],
    ['global', { outputCost: 0 }, 0.00032],
  ] as const)(
    'preserves catalog rates with partial overrides for %s %j',
    async (profile, costs, expected) => {
      serve(reply);
      expectCost((await call(`${profile}.openai.gpt-5.6-sol`, costs)).cost, expected);
    },
  );

  it.each(['priority', 'flex', 'reserved'])('omits unpublished GPT %s prices', async (tier) => {
    for (const model of [
      'us.openai.gpt-5.6-sol',
      'us.openai.gpt-daybreak-blue-5.6-sol',
      'global.openai.gpt-5.6-cyber',
    ]) {
      serve({ ...reply, service_tier: tier });
      expect((await call(model)).cost).toBeUndefined();
    }
  });

  it('does not invent prices for unknown Runtime models and honors manual rates', async () => {
    serve(reply);
    const unknown = await call('example.new-model');
    expect(unknown.cost).toBeUndefined();
    const manual = await call('example.new-model', { inputCost: 0.001, outputCost: 0.002 });
    expect(manual.cost).toBeCloseTo(0.14, 10);
  });

  it.each([
    ['us-gov-west-1', 'bedrock-runtime.us-gov-west-1.amazonaws.com'],
    ['cn-north-1', 'bedrock-runtime.cn-north-1.amazonaws.com.cn'],
  ])('sends %s requests to %s', async (region, host) => {
    await post(mode, 'example.model', { region });
    expect(lastRequest().url).toBe(`https://${host}/openai/v1/${path}`);
  });

  it('rejects malformed regions', () => {
    expect(
      () => new Provider('example.model', { config: { region: 'evil.example/path' } }),
    ).toThrow('Invalid AWS region');
  });
});

describe('Runtime Responses restrictions and state', () => {
  it('preserves stored conversation controls and Runtime service tiers', async () => {
    const body = await post('responses', 'us.openai.gpt-5.6-sol', {
      service_tier: 'priority',
      passthrough: { store: false, previous_response_id: 'previous' },
    });
    expect(body).toMatchObject({
      model: 'us.openai.gpt-5.6-sol',
      service_tier: 'priority',
      store: false,
      previous_response_id: 'previous',
    });
  });

  it.each([
    [{ background: true }, 'background=true'],
    [
      { model: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/fixture' },
      'application inference profiles',
    ],
    [{ tools: [{ type: 'web_search' }] }, 'server-side tools'],
    [{ tools: [{ type: 'web_search_preview_2025_03_11' }] }, 'server-side tools'],
    [{ model: 'openai.gpt-oss-120b-1:0' }, 'GPT OSS'],
    [{ tools: [{ type: 'code_interpreter', container: { type: 'auto' } }] }, 'server-side tools'],
  ] as const)('rejects unavailable Runtime features %j', async (passthrough, error) => {
    const provider = new BedrockRuntimeResponsesProvider('us.openai.gpt-5.6-sol', {
      config: { apiKey: 'fixture', passthrough },
    });
    await expect(provider.callApi('hello')).rejects.toThrow(error);
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves Grok reasoning and explicit sampling for profile IDs', async () => {
    const body = await post('responses', 'global.xai.grok-4.7', {
      reasoning_effort: 'high',
      top_p: 0.8,
      temperature: 0.2,
    });
    expect(body).toMatchObject({
      model: 'global.xai.grok-4.7',
      reasoning: { effort: 'high' },
      top_p: 0.8,
      temperature: 0.2,
    });
  });
});

it.each(['chat', 'responses'] as const)(
  'parses the Runtime %s route without discarding model version colons',
  (api) => {
    expect(getBedrockTextRoute(`bedrock:runtime:${api}:openai.gpt-oss-120b-1:0`)).toEqual({
      apiMode: `runtime-${api}`,
      modelId: 'openai.gpt-oss-120b-1:0',
    });
  },
);

describe('Runtime Chat streaming', () => {
  const sse = (chunks: unknown[], done = true) =>
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('') +
    (done ? 'data: [DONE]\r\n\r\n' : '');

  const lookup = { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const toolChoice = { index: 0, message: { role: 'assistant', tool_calls: [lookup] } };
  const finished = { ...toolChoice, finish_reason: 'tool_calls' };
  const partial = { ...toolChoice, finish_reason: null };
  const unfinishedText = { index: 1, message: { content: 'partial' }, finish_reason: null };
  const usage = chatReply.usage;
  const accounting = { choices: [], usage, service_tier: 'default' };
  const incomplete = 'before a complete response';

  function toolDelta(index: number, choice = 0) {
    return { choices: [{ index: choice, delta: { tool_calls: [{ index, ...lookup }] } }] };
  }

  const finish = (index = 0) => ({ choices: [{ index, delta: {}, finish_reason: 'tool_calls' }] });
  const initial = [toolDelta(0), accounting];

  function chat(config: Record<string, unknown> = {}) {
    return new BedrockRuntimeChatProvider('us.openai.gpt-5.6-sol', {
      config: { apiKey: 'fixture', stream: true, ...config },
    }).callApi('hello');
  }

  const failure = { error: { message: 'Service failed' } };
  const billedFailure = { ...failure, usage, service_tier: 'default' };
  it.each([
    ['billed JSON error', billedFailure, 'Service failed'],
    ['billed SSE error', sse([toolDelta(0), finish(), billedFailure]), 'Service failed'],
    [
      'revised usage on error after billing',
      sse([
        toolDelta(0),
        {
          ...finish(),
          usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
          service_tier: 'priority',
        },
        { ...billedFailure, usage: responsesReply.usage },
      ]),
      'Service failed',
    ],
    [
      'partial usage on error after billing',
      sse([
        ...initial,
        { ...billedFailure, usage: { completion_tokens: 20 }, service_tier: 'priority' },
      ]),
      'Service failed',
    ],
    ['JSON missing finish reason', { choices: [toolChoice], usage }, incomplete],
    ['unfinished second text choice', { choices: [finished, unfinishedText], usage }, incomplete],
    ['empty choices', { choices: [], usage }, incomplete],
    ['missing choices', { usage }, incomplete],
    ['error type on unfinished choice', { choices: [partial], type: 'error', usage }, incomplete],
    [
      'error on unfinished choice',
      { choices: [partial], error: { message: 'failed' }, usage },
      incomplete,
    ],
    ['empty error on unfinished choice', { choices: [partial], error: {}, usage }, incomplete],
    ['missing DONE', sse([...initial, finish()], false), incomplete],
    ['missing finish reason', sse(initial), incomplete],
    [
      'unfinished text',
      sse([{ choices: [{ index: 0, delta: { content: 'partial' } }], usage }]),
      incomplete,
    ],
    ['negative tool index', sse([...initial, toolDelta(-1), finish()]), 'invalid tool index'],
    ['small tool gap', sse([...initial, toolDelta(2), finish()]), 'non-contiguous tool indexes'],
    ['sparse tools', sse([...initial, toolDelta(10_000), finish()]), 'non-contiguous tool indexes'],
    [
      'missing choice zero',
      sse([toolDelta(0, 1), accounting, finish(1)]),
      'non-contiguous choice indexes',
    ],
    ['small choice gap', sse([...initial, finish(), finish(2)]), 'non-contiguous choice indexes'],
    [
      'sparse choices',
      sse([...initial, finish(), finish(10_000)]),
      'non-contiguous choice indexes',
    ],
    [
      'tool after finish',
      sse([...initial, finish(), toolDelta(0)]),
      'received data after choice 0 finished',
    ],
    ['service error', sse([...initial, failure]), 'Service failed'],
    [
      'error payload after finish',
      sse([...initial, finish(), { type: 'error', message: 'Late failure' }]),
      'Late failure',
    ],
    [
      'error event after finish',
      sse([...initial, finish()], false) +
        'event: error\ndata: {"message":"Late failure"}\n\ndata: [DONE]\n\n',
      'Late failure',
    ],
    ['malformed JSON', sse(initial, false) + 'data: {broken}\n\n', 'SyntaxError'],
  ] as const)('rejects %s before executing tools and preserves charges', async (_, data, error) => {
    const callback = vi.fn();
    serve(data);
    const result = await chat({ functionToolCallbacks: { lookup: callback } });
    expect(result.error).toContain(error);
    expect(result.error!.length).toBeLessThan(500);
    expect(result.output).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
    expect(result.tokenUsage).toMatchObject({
      total: 120,
      prompt: 100,
      completion: 20,
      completionDetails: { cacheReadInputTokens: 40, cacheCreationInputTokens: 0 },
    });
    expectCost(result.cost, 0.001012);
  });

  it.each([
    ['SSE', {}, 1.4],
    ['JSON', { audio_prompt_tokens: 50, audio_input_tokens: 50 }, 2.4],
    ['JSON', { audio_prompt_tokens: 0, audio_input_tokens: 50 }, undefined],
    ['SSE', { audio_completion_tokens: 0, audio_output_tokens: 10 }, undefined],
    ['JSON', { audio_input_tokens: 0, input_tokens_details: { audio_tokens: 50 } }, undefined],
  ] as const)(
    'checks audio counts %s %j before applying manual rates to failures',
    async (format, audio, cost) => {
      const stream = format === 'SSE';
      const data = {
        ...failure,
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, ...audio },
      };
      serve(stream ? sse([data]) : data);
      const result = await chat({ stream, inputCost: 0.01, outputCost: 0.02, audioCost: 0.03 });
      expect(result.error).toContain('Service failed');
      expect(result.tokenUsage).toEqual({
        numRequests: 1,
        prompt: 100,
        completion: 20,
        total: 120,
      });
      expectCost(result.cost, cost);
    },
  );

  it.each([
    [
      'an oversized prompt count in JSON',
      {
        ...billedFailure,
        usage: { prompt_tokens: 1_000_000_001, input_tokens: 4, completion_tokens: 1 },
      },
      { prompt: 4, completion: 1 },
    ],
    [
      'a positive total with zero input and output',
      {
        ...failure,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 1_000_000_000 },
      },
      { prompt: 0, completion: 0, total: 1_000_000_000 },
    ],
    [
      'a total with only an output count',
      { ...failure, usage: { total_tokens: 120, output_tokens: 20 } },
      { prompt: 0, completion: 20, total: 120 },
    ],
    [
      'cache reads with only an output count',
      { ...failure, usage: { output_tokens: 20, cached_tokens: 40 } },
      { prompt: 0, completion: 20, completionDetails: { cacheReadInputTokens: 40 } },
    ],
    [
      'more cache reads than the total less the output',
      { ...billedFailure, usage: { total_tokens: 120, output_tokens: 20, cached_tokens: 101 } },
      { prompt: 0, completion: 20, total: 120 },
    ],
    [
      'a negative cache read count in revised SSE usage',
      sse([
        ...initial,
        {
          ...billedFailure,
          usage: {
            input_tokens: 4,
            output_tokens: 1,
            input_tokens_details: { cached_tokens: -1, cache_write_tokens: 2 },
          },
        },
      ]),
      { prompt: 4, completion: 1, completionDetails: { cacheCreationInputTokens: 2 } },
    ],
  ] as const)('keeps usable counts and omits the charge with %s', async (_, data, expected) => {
    serve(data);
    const result = await chat({
      stream: typeof data === 'string',
      inputCost: 0.01,
      outputCost: 0.02,
    });
    expect(result.error).toContain('Service failed');
    expect(result.tokenUsage).toEqual({ numRequests: 1, ...expected });
    expect(result.cost).toBeUndefined();
  });

  it.each([
    [1_000_000_000, 0, undefined],
    [80, 40, undefined],
    [80, 20, 0.0004389],
  ] as const)(
    'accounts for %i cache reads and %i writes on failure with 100 input tokens',
    async (read, write, cost) => {
      serve({
        ...billedFailure,
        usage: {
          ...usage,
          prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      });
      const result = await chat({ stream: false, passthrough: { model: 'us.moonshotai.kimi-k3' } });
      expect(result.error).toContain('Service failed');
      expectCost(result.cost, cost);
      expect(result.tokenUsage).toEqual({
        numRequests: 1,
        prompt: 100,
        completion: 20,
        total: 120,
        completionDetails:
          cost === undefined
            ? { reasoning: 20 }
            : { reasoning: 20, cacheReadInputTokens: read, cacheCreationInputTokens: write },
      });
    },
  );

  it.each([
    [
      { text_tokens: 100, cached_tokens_details: { text_tokens: 40 } },
      { text_tokens: 20, accepted_prediction_tokens: 10, rejected_prediction_tokens: 10 },
      0.001012,
    ],
    [{ cached_tokens_details: { text_tokens: 100 } }, {}, undefined],
    [{ cached_tokens_details: { text_tokens: 30, image_tokens: 11 } }, {}, undefined],
    [{ cached_tokens_details: { text_tokens: 39 } }, {}, undefined],
    [
      { cached_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0 } },
      {},
      undefined,
    ],
    [{ cached_tokens_details: {} }, {}, 0.001012],
    [{ cached_tokens_details: {} }, {}, undefined, { cached_tokens_details: { text_tokens: 100 } }],
    [
      { cached_tokens_details: { text_tokens: 40 } },
      {},
      undefined,
      { cached_tokens_details: { text_tokens: 39 } },
    ],
    [{ cached_tokens_details: {} }, {}, 0.001012, { cached_tokens_details: { text_tokens: 40 } }],
    [
      { cache_write_tokens_details: {} },
      {},
      undefined,
      { cache_write_tokens_details: { ttl_12h_tokens: 1 } },
    ],
    [
      { text_tokens: 20, image_tokens: 80, cached_tokens_details: { text_tokens: 40 } },
      {},
      undefined,
    ],
    [{ cache_write_tokens_details: { ttl_30m_tokens: 1 } }, {}, undefined],
    [{ text_tokens: 80, image_tokens: 21 }, {}, undefined],
    [{ text_tokens: 99 }, {}, undefined],
    [{}, { text_tokens: 19 }, undefined],
    [{}, { reasoning_tokens: 21 }, undefined],
    [{}, { accepted_prediction_tokens: 10, rejected_prediction_tokens: 11 }, undefined],
    [{}, { text_tokens: 1_000_000_000 }, undefined],
  ] as const)(
    'checks input %j and output %j before pricing a failure (case %#)',
    async (input, output, cost, inputAlias?: Record<string, unknown>) => {
      serve({
        ...billedFailure,
        usage: {
          ...usage,
          prompt_tokens_details: { ...usage.prompt_tokens_details, ...input },
          input_tokens_details: inputAlias,
          completion_tokens_details: output,
        },
      });
      const result = await chat();
      expect(result.error).toContain('Service failed');
      expect(result.tokenUsage).toMatchObject({
        prompt: 100,
        completion: 20,
        total: 120,
        completionDetails: { cacheReadInputTokens: 40, cacheCreationInputTokens: 0 },
      });
      expectCost(result.cost, cost);
    },
  );

  it.each([
    { input_token_details: { cached_tokens: 40, cache_write_tokens: 0 } },
    { cached_input_tokens: 40, cache_write_input_tokens: 0 },
    { cached_tokens: 40, cache_write_input_tokens: 0 },
  ])('uses the same cache reads for pricing and reporting on failure with %j', async (cache) => {
    serve({ ...failure, usage: { input_tokens: 100, output_tokens: 20, ...cache } });
    for (const [model, cost] of [
      ['us.openai.gpt-5.6-sol', 0.001012],
      ['us.moonshotai.kimi-k3', 0.0005412],
    ] as const) {
      const result = await chat({ passthrough: { model } });
      expect(result.error).toContain('Service failed');
      expectCost(result.cost, cost);
      expect(result.tokenUsage?.completionDetails).toEqual({
        cacheReadInputTokens: 40,
        cacheCreationInputTokens: 0,
      });
    }
  });

  it('prices partial terminal usage with the tier reported by the stream', async () => {
    const partial = { prompt_tokens: 100, prompt_tokens_details: usage.prompt_tokens_details };
    serve(
      sse([
        { ...finish(), service_tier: 'default' },
        { ...billedFailure, usage: partial, service_tier: 'priority' },
      ]),
    );
    const result = await chat();
    expect(result.error).toContain('Service failed');
    expect(result.tokenUsage?.prompt).toBe(100);
    expectCost(result.cost, 0.000352);
  });

  it.each([
    ['incomplete JSON', { choices: [partial] }, incomplete],
    ['unfinished SSE', sse([toolDelta(0), finish()], false), incomplete],
    ['error without usage', failure, 'Service failed'],
    ['error with empty usage', { ...failure, usage: {} }, 'Service failed'],
    ['error with invalid total', { ...failure, usage: { total_tokens: -1 } }, 'Service failed'],
  ] as const)('rejects %s without inventing usage or cost', async (_, data, message) => {
    const callback = vi.fn();
    serve(data);
    const result = await chat({ functionToolCallbacks: { lookup: callback } });
    expect(result.error).toContain(message);
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage).toBeUndefined();
    expect(result.cost).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
  });

  it.each([
    ['text', chatReply, 'READY', 0],
    ['tool', { choices: [finished], usage }, 'TOOL_OK', 1],
    [
      'mixed error',
      { choices: [finished], usage, error: { message: 'ignored error' } },
      'TOOL_OK',
      1,
    ],
  ] as const)('accepts a complete %s JSON fallback', async (_, data, output, calls) => {
    const callback = vi.fn(async () => 'TOOL_OK');
    serve(data);
    const result = await chat({ functionToolCallbacks: { lookup: callback } });
    expect(result.output).toBe(output);
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
    expect(callback).toHaveBeenCalledTimes(calls);
  });

  it('collects reasoning, text, usage and actual service tier before shared normalization', async () => {
    serve(
      sse([
        { choices: [{ index: 0, delta: { reasoning_content: 'Consider.' } }] },
        { choices: [{ index: 0, delta: { content: 'REA' } }] },
        { choices: [{ index: 0, delta: { content: 'DY' }, finish_reason: 'stop' }] },
        { choices: [], usage: chatReply.usage, service_tier: 'default' },
      ]),
    );
    const result = await chat({ service_tier: 'priority' });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Thinking: Consider.\n\nREADY');
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20 });
    expect(await lastRequest().json()).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expectCost(result.cost, 0.001012);
  });

  it('executes both tools of the first choice in index order when deltas arrive out of order', async () => {
    const call = (index: number, city: string) => ({
      index,
      id: 'call-' + city,
      type: 'function',
      function: { name: 'lookup', arguments: JSON.stringify({ city }) },
    });
    const callback = vi.fn(async (args: string) => JSON.parse(args).city);
    serve(
      sse([
        {
          choices: [
            { index: 1, delta: { tool_calls: [call(0, 'Paris')] } },
            { index: 0, delta: { tool_calls: [call(1, 'Oslo'), call(0, 'Lima')] } },
          ],
        },
        finish(0),
        finish(1),
      ]),
    );
    const result = await chat({ functionToolCallbacks: { lookup: callback } });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Lima\nOslo');
    expect(callback.mock.calls.map(([args]) => JSON.parse(args).city)).toEqual(['Lima', 'Oslo']);
  });

  it('joins fragmented client tool arguments', async () => {
    serve(
      sse([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'lookup', arguments: '{"x":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        },
      ]),
    );
    const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
      config: { apiKey: 'fixture', stream: true },
    });
    const result = await provider.callApi('hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual([
      { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } },
    ]);
  });
});

it.each([true, false])(
  'preserves Runtime Responses parsing-error accounting only when reported (usage: %s)',
  async (reported) => {
    const callback = vi.fn();
    serve({
      ...responsesReply,
      usage: reported ? responsesReply.usage : undefined,
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: { type: 'function_call', name: 'lookup', arguments: '{}' },
        },
      ],
    });
    const provider = new BedrockRuntimeResponsesProvider('us.xai.grok-4.6', {
      config: {
        apiKey: 'fixture',
        inputCost: 0.01,
        outputCost: 0.02,
        functionToolCallbacks: { lookup: callback },
      },
    });
    const result = await provider.callApi('hello');
    expect(result.error).toContain('Error parsing response');
    expect(result.output).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
    if (reported) {
      expect(result.tokenUsage).toMatchObject({
        total: 120,
        prompt: 100,
        completion: 20,
        completionDetails: { cacheReadInputTokens: 40, cacheCreationInputTokens: 0 },
      });
      expect(result.cost).toBeCloseTo(1.4);
    } else {
      expect(result.tokenUsage).toBeUndefined();
      expect(result.cost).toBeUndefined();
    }
  },
);

it('preserves an explicit completion cap for models outside the reasoning catalog', async () => {
  const body = await post('chat', 'example.future-model', { max_completion_tokens: 64 });
  expect(body.max_completion_tokens).toBe(64);
  expect(body.max_tokens).toBeUndefined();
});

it('preserves streamed log probabilities for perplexity assertions', async () => {
  const chunks = [
    {
      choices: [
        {
          index: 0,
          delta: { content: 'REA' },
          logprobs: { content: [{ token: 'REA', logprob: -0.2 }] },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { content: 'DY' },
          logprobs: { content: [{ token: 'DY', logprob: -0.1 }] },
          finish_reason: 'stop',
        },
      ],
    },
  ];
  serve(chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n');
  const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
    config: { apiKey: 'fixture', stream: true },
  });
  const result = await provider.callApi('hello', undefined, { includeLogProbs: true });
  expect(result.output).toBe('READY');
  expect(result.logProbs).toEqual([-0.2, -0.1]);
});

it('preserves environment sampling defaults for Runtime reasoning models', async () => {
  vi.stubEnv('OPENAI_TOP_P', '0.7');
  const body = await post('responses', 'us.xai.grok-4-7', { reasoning_effort: 'high' });
  expect(body).toMatchObject({ top_p: 0.7, reasoning: { effort: 'high' } });
});

it.each(['<html>upstream unavailable</html>', '{"error":{"message":"upstream unavailable"}}'])(
  'preserves HTTP status and diagnostic bodies for streaming failures',
  async (data) => {
    serve(data, { status: 502, statusText: 'Bad Gateway' });
    const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
      config: { apiKey: 'fixture', stream: true, maxRetries: 0 },
    });
    const result = await provider.callApi('hello');
    expect(result.error).toContain('502 Bad Gateway');
    expect(result.error).toContain('upstream unavailable');
    expect(result.metadata?.http).toMatchObject({ status: 502 });
  },
);

it('joins legacy function-call deltas before parsing the completed response', async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { function_call: { name: 'lookup', arguments: '{"x":' } } }] },
    {
      choices: [
        { index: 0, delta: { function_call: { arguments: '1}' } }, finish_reason: 'function_call' },
      ],
    },
  ];
  serve(chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join('') + 'data: [DONE]\n\n');
  const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
    config: { apiKey: 'fixture', stream: true },
  });
  const result = await provider.callApi('hello');
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual({ name: 'lookup', arguments: '{"x":1}' });
});

it.each(['chat', 'responses'] as const)(
  'allows account-scoped system profiles for Runtime %s',
  async (mode) => {
    const model = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.openai.gpt-5.6-sol';
    expect((await post(mode, model)).model).toBe(model);
  },
);

it('rejects application profiles in Runtime Chat before transport', async () => {
  const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
    config: {
      apiKey: 'fixture',
      passthrough: {
        model: 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/fixture',
      },
    },
  });
  await expect(provider.callApi('hello')).rejects.toThrow('application inference profiles');
  expect(send).not.toHaveBeenCalled();
});

it.each([
  { read: 40, write: 0, costs: {}, expected: undefined },
  { read: 0, write: 10, costs: {}, expected: undefined },
  { read: 40, write: 0, costs: { outputCost: 0.02 }, expected: undefined },
  { read: 0, write: 10, costs: { outputCost: 0.02 }, expected: undefined },
  { read: 0, write: 0, costs: {}, expected: 0.000027 },
  { read: 0, write: 0, costs: { outputCost: 0.02 }, expected: 0.400015 },
  { read: 40, write: 10, costs: { inputCost: 0.01 }, expected: 1.000012 },
  { read: 40, write: 10, costs: { inputCost: 0 }, expected: 0.000012 },
  {
    read: 40,
    write: 10,
    costs: { inputCost: 0.01, outputCost: 0.02 },
    cached: false,
    expected: 1.4,
  },
  { read: 40, write: 10, costs: { inputCost: 0, outputCost: 0 }, expected: 0 },
])('preserves GPT OSS cache pricing uncertainty (%j)', async ({ read, write, costs, expected }) => {
  serve({
    ...chatReply,
    usage: {
      ...chatReply.usage,
      prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
    },
  });
  const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
    config: { apiKey: 'fixture', region: 'us-east-1', ...costs },
  });
  const result = await provider.callApi('hello');
  expect(result.error).toBeUndefined();
  expect(result.tokenUsage?.prompt).toBe(100);
  expectCost(result.cost, expected);
});

describe('Runtime Chat streaming lifecycle', () => {
  const completed =
    'data: {"choices":[{"index":0,"delta":{"content":"READY"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

  it.each(['provider', 'prompt'] as const)(
    'preserves an explicit false %s streaming override',
    async (scope) => {
      const override = { passthrough: { stream: false } };
      const body = await post(
        'chat',
        'openai.gpt-oss-120b-1:0',
        { stream: true, ...(scope === 'provider' ? override : {}) },
        scope === 'prompt' ? override : undefined,
      );
      expect(body.stream).toBe(false);
      expect(body.stream_options).toBeUndefined();
    },
  );

  it.each([true, false])('measures full body latency only for streaming=%s', async (stream) => {
    vi.useFakeTimers();
    send.mockImplementation(async () => {
      vi.advanceTimersByTime(5);
      const body = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(Buffer.from(stream ? completed : JSON.stringify(chatReply)));
            controller.close();
          }, 25);
        },
      });
      return new Response(body);
    });
    const provider = new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
      config: { apiKey: 'fixture', stream },
    });
    const pending = provider.callApi('hello');
    await vi.advanceTimersByTimeAsync(30);
    const result = await pending;
    expect(result.output).toBe('READY');
    expect(result.latencyMs).toBe(stream ? 30 : 5);
    expect(vi.getTimerCount()).toBe(0);
  });

  function stallResponseBody() {
    send.mockImplementation(
      async ({ signal }) =>
        new Response(
          new ReadableStream({
            start(body) {
              signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
            },
          }),
        ),
    );
    return new BedrockRuntimeChatProvider('openai.gpt-oss-120b-1:0', {
      config: { apiKey: 'fixture', stream: true },
    });
  }

  it('keeps the stream deadline active until body collection ends', async () => {
    vi.useFakeTimers();
    vi.stubEnv('REQUEST_TIMEOUT_MS', '50');
    const pending = stallResponseBody().callApi('hello');
    await vi.advanceTimersByTimeAsync(50);
    expect(lastRequest().signal.aborted).toBe(true);
    const result = await pending;
    expect(result.error).toContain('stream timed out after 50ms');
    expect(result.output).toBeUndefined();
  });

  it('preserves caller cancellation while a stream is pending', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = stallResponseBody().callApi('hello', undefined, {
      abortSignal: controller.signal,
    });
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejected;
    expect(lastRequest().signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each([
  'openai.gpt-5.6-sol',
  'gpt-6.1-sol',
  'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-5.6-sol',
])(
  'rejects closed GPT foundation ID %s in the effective Runtime Responses request',
  async (model) => {
    const provider = new BedrockRuntimeResponsesProvider('us.openai.gpt-5.6-sol', {
      config: { apiKey: 'fixture', passthrough: { model } },
    });
    await expect(provider.callApi('hello')).rejects.toThrow('require a system inference profile');
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(['us.openai.gpt-6-sol', 'us.openai.gpt-6.1-sol'])(
  'preserves explicit provider and prompt GPT6 output-cap resets for %s',
  async (model) => {
    const config = { max_completion_tokens: 512 };
    const reset = { passthrough: { max_completion_tokens: null } };
    expect((await post('chat', model, config)).max_completion_tokens).toBe(512);
    for (const body of [
      await post('chat', model, { ...config, ...reset }),
      await post('chat', model, config, reset),
    ]) {
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(body).not.toHaveProperty('max_tokens');
    }
  },
);

it.each([
  'us.xai.grok-4.6',
  'global.xai.grok-4.6',
  'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.xai.grok-4.6',
])('filters unsupported Grok parameters for effective Runtime model %s', async (model) => {
  const config = {
    temperature: 0.4,
    top_p: 0.8,
    presence_penalty: 0.2,
    frequency_penalty: 0.3,
    stop: ['END'],
  };
  const body = await post('chat', 'openai.gpt-oss-120b-1:0', config, { passthrough: { model } });
  expect(body).toMatchObject({ model, temperature: 0.4, top_p: 0.8 });
  expect(body).not.toHaveProperty('presence_penalty');
  expect(body).not.toHaveProperty('frequency_penalty');
  expect(body).not.toHaveProperty('stop');
});

describe('Runtime Responses terminal stream policy', () => {
  const delta = { type: 'response.output_text.delta', delta: 'READY' };
  const tool = {
    type: 'function_call',
    name: 'lookup',
    call_id: 'call-fixture',
    arguments: '{}',
  };
  const event = (
    type: string,
    status: string,
    output = responsesReply.output,
    reported = true,
  ) => ({
    type,
    response: {
      ...responsesReply,
      status,
      output,
      usage: reported ? responsesReply.usage : undefined,
    },
  });
  const sse = (events: unknown[]) =>
    events
      .map((item) => `data: ${item === '[DONE]' ? item : JSON.stringify(item)}\r\n\r\n`)
      .join('');

  it.each([
    { name: 'delta-only EOF', events: [delta], reported: false },
    { name: 'delta plus DONE', events: [delta, '[DONE]'], reported: false },
    {
      name: 'created response and deltas',
      events: [event('response.created', 'in_progress', [], false), delta],
      reported: false,
    },
    {
      name: 'nonterminal text',
      events: [event('response.in_progress', 'in_progress')],
      reported: true,
    },
    {
      name: 'nonterminal tool',
      events: [event('response.in_progress', 'in_progress', [tool] as any)],
      reported: true,
    },
    {
      name: 'mismatched completed event',
      events: [event('response.completed', 'in_progress', [tool] as any)],
      reported: true,
    },
    {
      name: 'mismatched failed event',
      events: [event('response.failed', 'completed', [tool] as any)],
      reported: true,
    },
    {
      name: 'nonterminal snapshot after completion',
      events: [
        event('response.completed', 'completed'),
        event('response.in_progress', 'in_progress', [tool] as any),
      ],
      reported: true,
    },
    {
      name: 'completed event without response',
      events: [delta, { type: 'response.completed' }],
      reported: false,
    },
    {
      name: 'nonterminal snapshot without usage',
      events: [event('response.in_progress', 'in_progress', [tool] as any, false)],
      reported: false,
    },
  ])('rejects $name before output or callbacks', async ({ events, reported }) => {
    const callback = vi.fn().mockResolvedValue('TOOL_OK');
    serve(sse(events));
    const provider = new BedrockRuntimeResponsesProvider('us.xai.grok-4.6', {
      config: {
        apiKey: 'fixture',
        stream: true,
        inputCost: 0.01,
        outputCost: 0.02,
        functionToolCallbacks: { lookup: callback },
      },
    });
    const result = await provider.callApi('hello');
    expect(result.error).toContain('before a terminal response event');
    expect(result.error!.length).toBeLessThan(200);
    expect(result.output).toBeUndefined();
    expect(result.raw).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
    if (reported) {
      expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
      expect(result.cost).toBeCloseTo(1.4);
      expect(result.cached).toBe(false);
    } else {
      expect(result.tokenUsage).toBeUndefined();
      expect(result.cost).toBeUndefined();
    }
  });

  it('enforces the policy when passthrough enables streaming', async () => {
    serve(sse([delta]));
    const provider = new BedrockRuntimeResponsesProvider('us.xai.grok-4.6', {
      config: { apiKey: 'fixture', stream: false, passthrough: { stream: true } },
    });
    expect((await provider.callApi('hello')).error).toContain('before a terminal response event');
  });

  it.each(['completed', 'incomplete', 'failed'] as const)(
    'preserves valid %s terminal behavior',
    async (status) => {
      const callback = vi.fn().mockResolvedValue('READY');
      const response = {
        ...responsesReply,
        status,
        output: status === 'completed' ? [tool] : responsesReply.output,
        ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        ...(status === 'failed'
          ? { error: { code: 'server_error', message: 'FIXTURE_FAILED' } }
          : {}),
      };
      serve(sse([{ type: `response.${status}`, response }]));
      const result = await new BedrockRuntimeResponsesProvider('us.xai.grok-4.6', {
        config: {
          apiKey: 'fixture',
          stream: true,
          inputCost: 0.01,
          outputCost: 0.02,
          functionToolCallbacks: { lookup: callback },
        },
      }).callApi('hello');
      if (status === 'failed') {
        expect(result.error).toContain('FIXTURE_FAILED');
        expect(result.output).toBeUndefined();
      } else {
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('READY');
        expect(result.tokenUsage).toMatchObject({ total: 120 });
        expect(result.cost).toBeCloseTo(1.4);
        expect(result.finishReason).toBe(status === 'incomplete' ? 'length' : undefined);
      }
      expect(callback).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
    },
  );

  it.each([
    ['OpenAI', OpenAiResponsesProvider, 'gpt-4.1'],
    ['Mantle', BedrockOpenAiResponsesProvider, 'openai.gpt-5.6-sol'],
  ] as const)('keeps the existing %s delta fallback unchanged', async (_name, Provider, model) => {
    serve(sse([delta]));
    const result = await new Provider(model, {
      config: { apiKey: 'fixture', stream: true },
    }).callApi('hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('READY');
  });
});

describe.each([
  ['chat', BedrockRuntimeChatProvider],
  ['responses', BedrockRuntimeResponsesProvider],
] as const)('Runtime %s tier spelling', (mode, Provider) => {
  it.each(['provider', 'provider-passthrough', 'prompt', 'prompt-passthrough'])(
    'rejects camelCase serviceTier in %s before transport',
    async (scope) => {
      const override = scope.endsWith('passthrough')
        ? { passthrough: { serviceTier: { type: 'priority' } } }
        : { serviceTier: { type: 'priority' } };
      const provider = new Provider('us.xai.grok-4.6', {
        config: { apiKey: 'fixture', ...(scope.startsWith('provider') ? override : {}) },
      });
      const context = scope.startsWith('prompt')
        ? { vars: {}, prompt: { raw: 'hello', label: 'hello', config: override } }
        : undefined;
      await expect(provider.callApi('hello', context)).rejects.toThrow(
        'Replace serviceTier with service_tier',
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(['priority', 'flex'] as const)(
    'retains Runtime %s through prompt passthrough',
    async (tier) => {
      const body = await post(mode, 'us.xai.grok-4.6', {}, { passthrough: { service_tier: tier } });
      expect(body.service_tier).toBe(tier);
    },
  );

  it.each(['root', 'passthrough'])(
    'allows a prompt override to clear %s serviceTier with undefined',
    async (scope) => {
      const providerTier = { serviceTier: { type: 'priority' } };
      const promptTier = { serviceTier: undefined, service_tier: 'flex' };
      const body = await post(
        mode,
        'us.xai.grok-4.6',
        scope === 'passthrough' ? { passthrough: providerTier } : providerTier,
        scope === 'passthrough' ? { passthrough: promptTier } : promptTier,
      );
      expect(body.service_tier).toBe('flex');
      expect(body.serviceTier).toBeUndefined();
    },
  );
});

it.each(['auto', 'concise', 'detailed'])(
  'forwards GLM 5.4 summary style %s on Responses',
  async (summary) => {
    const reasoning = { effort: 'high', summary };
    const body = await post('responses', 'us.zai.glm-5.4', { reasoning });
    expect(body.reasoning).toEqual(reasoning);
  },
);

describe.each(['chat', 'responses'] as const)('Runtime GLM %s contract', (mode) => {
  it.each([
    'us.zai.glm-5.4',
    'global.zai.glm-5.4',
    'us.zai.glm-5.3',
    'global.zai.glm-5.3',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.zai.glm-5.3',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.zai.glm-5.3',
  ])('preserves explicit reasoning and sampling for effective %s', async (model) => {
    for (const [selector, config, prompt] of modelPlacements(model, 'qwen.qwen3-coder-next')) {
      for (const reasoning_effort of ['low', 'high', 'max']) {
        const body = await post(
          mode,
          selector,
          { reasoning_effort, temperature: 0, top_p: 0.8, ...config },
          prompt,
        );
        expect(body).toMatchObject({ model, temperature: 0, top_p: 0.8 });
        expect(mode === 'chat' ? body.reasoning_effort : body.reasoning?.effort).toBe(
          reasoning_effort,
        );
      }
    }
  });

  it('does not invent reasoning, sampling or token defaults', async () => {
    const body = await post(mode, 'us.zai.glm-5.3');
    for (const field of [
      'reasoning',
      'reasoning_effort',
      'temperature',
      'top_p',
      'max_tokens',
      'max_completion_tokens',
      'max_output_tokens',
    ]) {
      expect(body).not.toHaveProperty(field);
    }
  });
});

it.each([
  { config: { max_tokens: 37 }, expected: 37 },
  { config: { max_completion_tokens: 48 }, expected: 48 },
  { config: { passthrough: { max_tokens: 37 } }, expected: 37 },
  { config: { passthrough: { max_completion_tokens: 48 } }, expected: 48 },
  { config: { max_completion_tokens: 48, passthrough: { max_tokens: 37 } }, expected: 37 },
  { config: { max_tokens: 37, passthrough: { max_completion_tokens: 48 } }, expected: 48 },
  { config: { max_tokens: 37, max_completion_tokens: 48 }, expected: 48 },
  { config: { max_tokens: 37, passthrough: { max_tokens: null } }, expected: null },
  {
    config: { max_completion_tokens: 48, passthrough: { max_completion_tokens: null } },
    expected: null,
  },
  { config: { max_tokens: 0 }, expected: 0 },
])('preserves the explicit GLM Chat cap %j', async ({ config, expected }) => {
  const defaults = { reasoning_effort: 'low' };
  for (const body of [
    await post('chat', 'us.zai.glm-5.3', { ...defaults, ...config }),
    await post('chat', 'us.zai.glm-5.3', defaults, config),
  ]) {
    expect(body.max_completion_tokens).toBe(expected);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.reasoning_effort).toBe('low');
  }
});

it('forwards structured reasoning for an effective Kimi Responses model', async () => {
  const body = await post('responses', 'qwen.qwen3-coder-next', {
    reasoning: { effort: 'low' },
    passthrough: { model: 'global.moonshotai.kimi-k3' },
  });
  expect(body.reasoning).toEqual({ effort: 'low' });
});

it('preserves full GLM Responses reasoning settings and output cap', async () => {
  const body = await post('responses', 'global.zai.glm-5.3', {
    reasoning: { effort: 'low', summary: 'auto' },
    max_output_tokens: 73,
  });
  expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  expect(body.max_output_tokens).toBe(73);
});

it.each([
  { completion: undefined, config: {}, expected: 37 },
  { completion: '48', config: {}, expected: 48 },
  { completion: '48', config: { max_tokens: 19 }, expected: 19 },
  { completion: '48', config: { max_completion_tokens: 23 }, expected: 23 },
  { completion: '48', config: { passthrough: { max_tokens: 29 } }, expected: 29 },
  { completion: '48', config: { passthrough: { max_completion_tokens: null } }, expected: null },
])('preserves GLM environment cap precedence %j', async ({ completion, config, expected }) => {
  vi.stubEnv('OPENAI_MAX_TOKENS', '37');
  vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', completion);
  const body = await post('chat', 'us.zai.glm-5.3', config);
  expect(body.max_completion_tokens).toBe(expected);
  expect(body).not.toHaveProperty('max_tokens');
});

it('does not apply the GLM legacy environment cap to Grok', async () => {
  vi.stubEnv('OPENAI_MAX_TOKENS', '37');
  vi.stubEnv('OPENAI_MAX_COMPLETION_TOKENS', undefined);
  const body = await post('chat', 'us.xai.grok-4.6');
  expect(body).not.toHaveProperty('max_completion_tokens');
  expect(body).not.toHaveProperty('max_tokens');
});
