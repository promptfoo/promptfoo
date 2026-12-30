import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import {
  BedrockMantleChatProvider,
  createBedrockMantleChatProvider as create,
} from '../../../src/providers/bedrock/mantleChat';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { monkeyPatchFetch } from '../../../src/util/fetch/monkeyPatchFetch';
import { mockProcessEnv } from '../../util/utils';
import { withCompletedCache } from '../openai/shared';
import { installTracerSpy } from '../openai/tracing';

vi.mock('../../../src/util/fetch/monkeyPatchFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/fetch/monkeyPatchFetch')>()),
  monkeyPatchFetch: vi.fn(),
}));
vi.mock('../../../src/util/time', () => ({ sleep: () => Promise.resolve() }));

const send = vi.mocked(monkeyPatchFetch);
const grok = 'xai.grok-4.3';
const sol = 'openai.gpt-5.6-sol';
const terra = 'openai.gpt-5.6-terra';
const luna = 'openai.gpt-5.6-luna';
const deepseek = 'deepseek.v3.1';
const east = 'https://bedrock-mantle.us-east-1.api.aws';
const west = 'https://bedrock-mantle.us-west-2.api.aws';
const proxy = 'https://proxy.example/v1';
const runtime = 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1';
const reasoning = { reasoning_effort: 'high', max_completion_tokens: 2000 } as const;
const usage = {
  prompt_tokens: 1000,
  completion_tokens: 500,
  total_tokens: 1500,
  prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
  completion_tokens_details: { reasoning_tokens: 2 },
};
const context = (model: string) => ({
  vars: {},
  prompt: { raw: 'hello', label: 'fixture', config: { passthrough: { model } } },
});
const body = () => JSON.parse(String(send.mock.lastCall![1]?.body));
const headers = () => new Headers(send.mock.lastCall![1]?.headers);
function expectEndpoint(base: string) {
  const [url, init] = send.mock.lastCall!;
  expect(init?.method).toBe('POST');
  expect(url).toBe(`${base}/chat/completions`);
}

let restore: () => void;
beforeEach(() => {
  restore = mockProcessEnv(
    {
      AWS_BEARER_TOKEN_BEDROCK: 'ambient-key',
      OPENAI_API_HOST: 'unrelated.example',
      OPENAI_ORGANIZATION: 'unrelated-org',
    },
    { clearPrefixes: ['AWS_', 'OPENAI_'] },
  );
  send.mockReset().mockImplementation(async () =>
    Response.json({
      choices: [{ message: { content: 'Mantle answer' }, finish_reason: 'stop' }],
      usage,
    }),
  );
});
afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

it('sends chat to the configured AWS region with a fallback token and reports Bedrock usage', async () => {
  mockProcessEnv({ AWS_BEDROCK_REGION: 'us-east-2' });
  const spans = installTracerSpy();
  const result = await create(deepseek, {
    config: { region: 'us-west-2', apiKey: '{{env.UNSET}}' },
    env: { AWS_DEFAULT_REGION: 'eu-west-1' },
  }).callApi('hello');
  expectEndpoint(`${west}/v1`);
  expect(body()).toMatchObject({ model: deepseek, messages: [{ role: 'user', content: 'hello' }] });
  expect(headers().get('authorization')).toBe('Bearer ambient-key');
  expect(headers().has('openai-organization')).toBe(false);
  expect(result).toMatchObject({
    output: 'Mantle answer',
    tokenUsage: { total: 1500, prompt: 1000, completion: 500, numRequests: 1 },
  });
  expect(
    spans.find((span) => span.name === `chat ${deepseek}`)?.attributes['gen_ai.provider.name'],
  ).toBe('aws.bedrock');
});

it('uses the bare /v1 route for GPT OSS', async () => {
  await create('openai.gpt-oss-20b-1:0').callApi('hello');
  expectEndpoint(`${east}/v1`);
});

it('forwards Gemma reasoning on the /openai/v1 route', async () => {
  await create('google.gemma-4-31b', { config: { reasoning_effort: 'high' } }).callApi('hello');
  expectEndpoint(`${east}/openai/v1`);
  expect(body().reasoning_effort).toBe('high');
});

it('rejects a malformed region before sending credentials', () => {
  expect(() => create(deepseek, { config: { region: 'evil.com/x' } })).toThrow(
    /Invalid AWS region/,
  );
});

it('does not guess Chat support for an unlisted frontier model', () => {
  expect(() =>
    create('openai.gpt-future', {
      config: { apiKey: 'bedrock-key' },
    }),
  ).toThrow(/Use the bare "bedrock:openai\.gpt-future" id/);
});
it('defaults Grok to the launch region and leaves temperature unset despite omitDefaults=false', async () => {
  await create(grok, { config: { omitDefaults: false } }).callApi('hello');
  expectEndpoint(`${west}/openai/v1`);
  expect(body()).not.toHaveProperty('temperature');
});

it.each(['none', 'provider', 'prompt'])(
  'sends Grok reasoning and zero temperature with override scope %s',
  async (scope) => {
    const config = {
      ...reasoning,
      temperature: 0,
      presence_penalty: 0.5,
      frequency_penalty: 0.7,
      stop: ['\n'],
      passthrough: scope === 'provider' ? { model: grok } : undefined,
    };
    await create(grok, { config }).callApi('hello', scope === 'prompt' ? context(grok) : undefined);
    expect(body()).toMatchObject({ model: grok, ...reasoning, temperature: 0 });
    for (const field of ['max_tokens', 'presence_penalty', 'frequency_penalty', 'stop']) {
      expect(body()).not.toHaveProperty(field);
    }
  },
);

it('selects capabilities from the override model through a proxy', async () => {
  const config = {
    apiBaseUrl: proxy,
    ...reasoning,
    max_tokens: 1000,
    temperature: 0.4,
    passthrough: { model: 'gpt-4.1' },
  };
  await create(grok, { config }).callApi('hello');
  expect(body()).toMatchObject({ model: 'gpt-4.1', max_tokens: 1000, temperature: 0.4 });
  expect(body()).not.toHaveProperty('max_completion_tokens');
  expect(body()).not.toHaveProperty('reasoning_effort');
});

function expectReasoning(model: string) {
  const request = body();
  expect(request).toMatchObject({ model, ...reasoning });
  expect(request).not.toHaveProperty('max_tokens');
  expect(request).not.toHaveProperty('temperature');
}

// 700 ordinary input tokens, 200 cache reads, 100 writes, 500 output.
it.each([
  [sol, 0.014718],
  [terra, 0.008459],
  [luna, 0.0008459],
] as const)('sends reasoning to Mantle and bills AWS rates for %s', async (model, cost) => {
  const result = await create(model, { config: reasoning }).callApi('hello');
  expectEndpoint(`${east}/openai/v1`);
  expectReasoning(model);
  expect(result.cost).toBeCloseTo(cost, 12);
});

it.each([
  undefined,
  'https://bedrock-mantle.us-west-2.api.aws/openai/v1',
  'https://BEDROCK-MANTLE.us-east-1.api.aws./openai/v1',
  'https://bedrock-mantle.cn-north-1.api.aws/openai/v1',
  'https://bedrock-mantle.cn-north-1.amazonaws.com.cn/openai/v1',
])('rejects a Runtime profile on Mantle endpoint %s', (apiBaseUrl) => {
  expect(() => create(`us.${sol}`, { config: { apiBaseUrl } })).toThrow(`bedrock:mantle:${sol}`);
});

it.each([
  [`us.${sol}`, runtime],
  [`global.${sol}`, runtime],
  [`us.${sol}`, 'https://proxy.example/bedrock-mantle/openai/v1'],
  [`us.${sol}`, 'http://localhost:1234/v1'],
])('sends profile %s to %s with explicit auth and headers', async (model, apiBaseUrl) => {
  const config = {
    apiBaseUrl,
    apiKey: 'configured',
    omitDefaults: true,
    headers: { 'X-Proxy-Route': 'selected' },
  };
  await create(model, { config }).callApi('hello');
  expectEndpoint(apiBaseUrl);
  expect(body()).toEqual({ model, messages: [{ role: 'user', content: 'hello' }] });
  expect(headers().get('authorization')).toBe('Bearer configured');
  expect(headers().get('x-proxy-route')).toBe('selected');
  expect(headers().has('openai-organization')).toBe(false);
});

it.each([
  [terra, { AWS_BEDROCK_REGION: 'us-gov-west-1' }, undefined, undefined, 0.0103815],
  [terra, { AWS_REGION: 'us-gov-east-1' }, undefined, undefined, 0.0103815],
  [
    luna,
    { AWS_REGION: 'us-east-1' },
    { AWS_BEDROCK_REGION: 'us-gov-west-1' },
    undefined,
    0.00103815,
  ],
  [luna, { AWS_REGION: 'us-east-1' }, undefined, 'us-gov-west-1', 0.00103815],
] as const)(
  'bills GovCloud pricing through a proxy for %s (%j,%j,%s)',
  async (model, ambient, env, region, cost) => {
    mockProcessEnv(ambient);
    const provider = new BedrockMantleChatProvider(model, {
      config: { apiBaseUrl: proxy, region },
      env,
    });
    expect((await provider.callApi('hello')).cost).toBeCloseTo(cost, 12);
  },
);

it.each([
  ['provider', terra, 0.008459],
  ['prompt', terra, 0.008459],
  ['provider', 'openai.gpt-6.1-terra', 0.0036685],
  ['prompt', 'openai.gpt-6.1-terra', 0.0036685],
] as const)(
  'bills the effective model for a %s override to %s through a proxy',
  async (scope, model, cost) => {
    const config = {
      ...reasoning,
      apiBaseUrl: proxy,
      passthrough: scope === 'provider' ? { model } : undefined,
    };
    const result = await create(sol, { config }).callApi(
      'hello',
      scope === 'prompt' ? context(model) : undefined,
    );
    expectEndpoint(proxy);
    expectReasoning(model);
    expect(result.cost).toBeCloseTo(cost, 12);
  },
);

it.each([
  ['provider', sol, deepseek, '/v1'],
  ['prompt', deepseek, sol, '/openai/v1'],
])(
  'rejects %s override from %s to %s requiring %s before sending',
  async (scope, model, override, path) => {
    const provider = create(model, {
      config: scope === 'provider' ? { passthrough: { model: override } } : {},
    });
    await expect(
      provider.callApi('hello', scope === 'prompt' ? context(override) : undefined),
    ).rejects.toThrow(`requires the ${path} Mantle endpoint`);
    expect(send).not.toHaveBeenCalled();
  },
);

it('surfaces the service rejection', async () => {
  send.mockResolvedValueOnce(
    Response.json(
      { error: { message: 'model access denied' } },
      { status: 403, statusText: 'Forbidden' },
    ),
  );
  expect((await create(sol).callApi('hello')).error).toContain('403 Forbidden');
});

it('retains the structured rate limit after exhausted retries', async () => {
  send.mockImplementation(async () =>
    Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429 }),
  );
  const result = await create(deepseek).callApi('hello');
  expect(result.error).toContain('Rate limit exceeded: HTTP 429');
  expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http: { status: 429 } });
});

it('surfaces a request timeout', async () => {
  send.mockRejectedValue(new Error('Request timed out'));
  expect((await create(deepseek).callApi('hello')).error).toContain('Request timed out');
});

it('sends inference to the highest scope with an unmasked region alias', async () => {
  async function invoke(expected: string, env?: Record<string, string>) {
    send.mockClear();
    await create(deepseek, { env }).callApi('hello');
    expectEndpoint(`https://bedrock-mantle.${expected}.api.aws/v1`);
  }
  mockProcessEnv({ AWS_REGION: 'us-gov-east-1' });
  await invoke('us-gov-east-1');
  mockProcessEnv({ AWS_REGION: undefined, AWS_BEDROCK_REGION: 'us-west-2' });
  const mask = { AWS_BEDROCK_REGION: '' };
  await invoke('us-east-1', mask);
  await cliState.withEnvFileOverrides({ AWS_REGION: 'us-east-2' }, () => invoke('us-east-2'));
  await cliState.withEnvFileOverrides({ AWS_DEFAULT_REGION: 'eu-west-1' }, async () => {
    await invoke('eu-west-1');
    await cliState.withEnv({ AWS_BEDROCK_REGION: 'eu-central-1' }, async () => {
      await invoke('eu-central-1');
      await invoke('eu-west-1', mask);
      await invoke('us-east-2', { AWS_DEFAULT_REGION: 'us-east-2' });
    });
  });
});

it.each(['openai.gpt-6.3-astra', 'openai.gpt-6.2-astra', 'openai.gpt-6.2-sol'])(
  'sends %s to the configured Mantle Chat endpoint with GPT-6 reasoning parameters',
  async (model) => {
    const provider = create(model, {
      config: { apiKey: 'test', region: 'us-east-1', reasoning_effort: 'max', temperature: 1 },
    });
    expect((await provider.callApi('hello')).output).toBe('Mantle answer');
    expectEndpoint('https://bedrock-mantle.us-east-1.api.aws/openai/v1');
    const payload = body();
    expect(payload).toMatchObject({ model, reasoning_effort: 'max' });
    expect(payload).not.toHaveProperty('temperature');
  },
);

it.each([
  ['openai.gpt-6-astra', 'us-west-2'],
  ['openai.gpt-6.1-sol', 'us-east-1'],
  ['openai.gpt-6.1-terra', 'us-east-1'],
  ['openai.gpt-6-sol', 'us-east-1'],
  ['openai.gpt-6-luna', 'us-east-1'],
  ['openai.gpt-5.5', 'us-east-1'],
  ['openai.gpt-5.4', 'us-east-1'],
  ['openai.gpt-daybreak-blue-5.6-sol', 'us-east-2'],
])('sends %s through its published Chat endpoint', async (model, region) => {
  const provider = create(model, {
    config: { apiKey: 'test', reasoning_effort: 'high' },
  });
  const result = await provider.callApi('hello');
  expect(result.output).toBe('Mantle answer');
  expectEndpoint(`https://bedrock-mantle.${region}.api.aws/openai/v1`);
  expect(body()).toMatchObject({ model, reasoning_effort: 'high' });
});

it.each([
  [undefined, 'us-east-2', (5 * 13.75 + 5 * 82.5) / 1e6],
  ['us-gov-east-1', 'us-gov-east-1', (5 * 16.875 + 5 * 101.25) / 1e6],
] as const)(
  'sends GPT-5.6 Cyber Chat to its regional endpoint (%s)',
  async (region, expectedRegion, cost) => {
    send.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: 'Mantle answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }),
    );
    const provider = create('openai.gpt-5.6-cyber', {
      config: { apiKey: 'bedrock-key', region },
    });

    const result = await provider.callApi('hello');

    const [[url, request]] = send.mock.calls;
    expect(url).toBe(`https://bedrock-mantle.${expectedRegion}.api.aws/openai/v1/chat/completions`);
    expect(JSON.parse(request?.body as string).model).toBe('openai.gpt-5.6-cyber');
    expect(result.output).toBe('Mantle answer');
    expect(result.cost).toBeCloseTo(cost, 10);
  },
);

it.each([
  ['openai.gpt-6-sol', 2.2, 0.22, 2.75, 11],
  ['openai.gpt-6-luna', 0.11, 0.011, 0.1375, 0.55],
  ['openai.gpt-6.1-terra', 1.1, 0.055, 1.375, 5.5],
] as const)(
  'preserves Mantle rates for %s through a proxy',
  async (model, input, read, write, output) => {
    for (const apiBaseUrl of [undefined, proxy]) {
      const provider = create(model, {
        config: { apiKey: 'bedrock-key', region: 'us-east-1', apiBaseUrl },
      });
      const result = await provider.callApi('hello');
      expect(result.error).toBeUndefined();
      expect(result.cost).toBeCloseTo(
        (700 * input + 200 * read + 100 * write + 500 * output) / 1e6,
        12,
      );
    }
  },
);
it('keeps first-party OpenAI rates through the same proxy', async () => {
  const provider = new OpenAiChatCompletionProvider('gpt-6.1-terra', {
    config: { apiKey: 'openai-key', apiBaseUrl: proxy },
  });
  const result = await provider.callApi('hello');
  expect(result.error).toBeUndefined();
  expect(result.cost).toBeCloseTo(0.003335, 12);
});

it('bills both proxy requests at explicit rates under an enabled cache', async () => {
  const p = create('openai.gpt-6.1-terra', {
    config: {
      apiKey: 'test',
      region: 'us-east-1',
      apiBaseUrl: proxy,
      inputCost: 2e-6,
      outputCost: 3e-6,
    },
  });
  await withCompletedCache(async () => {
    const fresh = await p.callApi('hello');
    expect(fresh.cost).toBeCloseTo(0.0035, 12);
    expect((await p.callApi('hello')).cost).toBeCloseTo(0.0035, 12);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it('does not re-add Gemma reasoning effort after an explicit false override', async () => {
  const provider = create('google.gemma-4-31b', {
    config: {
      apiKey: 'bedrock-key',
      isReasoningModel: false,
      reasoning_effort: 'high',
      max_tokens: 33,
      temperature: 0.5,
    },
  });

  const { body } = await provider.getOpenAiBody('hello');

  expect(body).toMatchObject({ max_tokens: 33, temperature: 0.5 });
  expect(body.reasoning_effort).toBeUndefined();
});

it('preserves the rendered Gemma reasoning effort for an explicit true override', async () => {
  const provider = create('google.gemma-4-31b', {
    config: {
      apiKey: 'bedrock-key',
      isReasoningModel: true,
      reasoning_effort: '{{ effort }}',
      max_completion_tokens: 44,
    },
  });

  const { body } = await provider.getOpenAiBody('hello', {
    vars: { effort: 'low' },
    prompt: { raw: 'hello', label: 'hello' },
  });

  expect(body).toMatchObject({ max_completion_tokens: 44, reasoning_effort: 'low' });
});

it('keeps configured Gemma effort ahead of passthrough without an override', async () => {
  await create('google.gemma-4-31b', {
    config: { reasoning_effort: 'high', passthrough: { reasoning_effort: 'none' } },
  }).callApi('hello');
  expect(body().reasoning_effort).toBe('high');
});
