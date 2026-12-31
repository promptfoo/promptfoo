import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache } from '../../../src/cache';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import {
  BedrockOpenAiResponsesProvider,
  createBedrockOpenAiResponsesProvider as createProvider,
} from '../../../src/providers/bedrock/openaiResponses';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withCompletedCache } from '../openai/shared';
import { installTracerSpy } from '../openai/tracing';

const send = mockHttp('AWS_');
const output = [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paris' }] },
];
const usage = {
  input_tokens: 10,
  output_tokens: 5,
  total_tokens: 15,
  input_tokens_details: { cache_write_tokens: 0 },
};
const astra = 'openai.gpt-6-astra';
const sol = 'openai.gpt-5.6-sol';
const terra = 'openai.gpt-5.6-terra';
const luna = 'openai.gpt-5.6-luna';
const grok = 'xai.grok-4.3';
const ossUrl = 'https://bedrock-mantle.us-east-1.api.aws/v1/responses';
const oss = 'openai.gpt-oss-120b';
const proxy = { apiKey: 'proxy-key', apiBaseUrl: 'http://localhost:15571/openai/v1/' };
const controls = { reasoning_effort: 'high', verbosity: 'low' };
const endpoint = (region: string) => `https://bedrock-mantle.${region}.api.aws/openai/v1/responses`;
const prompt = (config: Record<string, unknown>) => ({
  prompt: { raw: 'hello', label: 'fixture', config },
  vars: {},
});
const sent = () => send.mock.lastCall![0];
const sentBody = () => sent().json();

async function load(route: string, config: Record<string, unknown> = {}) {
  const id = 'bedrock:' + route;
  const provider = await loadApiProvider(id, { options: { config } });
  expect(provider.id()).toBe(id);
  return provider;
}

function reply(body: object = {}) {
  send.mockResolvedValueOnce(Response.json({ output, usage, ...body }));
}

beforeEach(() => {
  send.mockImplementation(async () => Response.json({ output, usage }));
  return mockProcessEnv(
    {
      AWS_BEARER_TOKEN_BEDROCK: 'ambient-bedrock',
      OPENAI_API_KEY: 'unrelated-key',
      OPENAI_API_HOST: 'unrelated.invalid',
      OPENAI_BASE_URL: 'https://unrelated.invalid/v1',
      OPENAI_API_BASE_URL: 'https://unrelated.invalid/v1',
      OPENAI_ORGANIZATION: 'unrelated-org',
    },
    { clearPrefixes: ['OPENAI_'] },
  );
});

afterEach(() => vi.restoreAllMocks());

describe('Gemma 4 on Mantle', () => {
  it.each([
    ['google.gemma-4-31b', undefined, undefined, 0.14, 0.4],
    ['google.gemma-4-e2b', 'eu-central-1', 'priority', 0.084, 0.168],
    ['responses:google.gemma-4-26b-a4b', 'us-gov-west-1', 'flex', 0.078, 0.24],
  ] as const)('routes and prices %s in %s', async (route, region, service_tier, input, output) => {
    const client = await load(route, { region, service_tier, reasoning_effort: 'high' });
    const response = await client.callApi('hello');
    expect(sent().url).toBe(endpoint(region ?? 'us-east-1'));
    const body = await sentBody();
    expect(body).toMatchObject({
      model: route.replace(/^responses:/, ''),
      reasoning: { effort: 'high' },
    });
    expect(body.service_tier).toBe(service_tier);
    expect(response.output).toBe('Paris');
    expect(response.cost).toBeCloseTo((10 * input + 5 * output) / 1_000_000, 12);
  });

  it.each(['completion', 'converse', 'runtime:responses', 'runtime:chat'])(
    'rejects %s before dispatch',
    async (api) => {
      await expect(load(`${api}:google.gemma-4-e2b`)).rejects.toThrow(
        'Gemma 4 requires Bedrock Mantle',
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(['mantle', 'responses'])('rejects an AWS Runtime URL for Gemma 4 on %s', async (api) => {
    const client = await load(`${api}:google.gemma-4-e2b`, {
      apiBaseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    });
    await expect(client.callApi('hello')).rejects.toThrow('Gemma 4 requires Bedrock Mantle');
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects inference profiles and the bare /v1 path on AWS before dispatch', async () => {
    await expect(load('runtime:chat:us.google.gemma-4-e2b')).rejects.toThrow('Gemma 4 requires');
    const client = await load('google.gemma-4-e2b', {
      apiBaseUrl: 'https://bedrock-mantle.us-east-1.api.aws/v1',
    });
    await expect(client.callApi('hello')).rejects.toThrow('requires the /openai/v1');
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the wire model, AWS endpoint and returned tier when estimating cost', async () => {
    const client = await load('google.gemma-4-31b', {
      apiBaseUrl: 'https://bedrock-mantle.eu-central-1.api.aws/openai/v1',
      region: 'us-east-1',
      service_tier: 'priority',
      passthrough: { model: 'google.gemma-4-e2b' },
    });
    reply({ service_tier: 'default' });
    const result = await client.callApi('hello');
    expect(result.cost).toBeCloseTo((10 * 0.048 + 5 * 0.096) / 1_000_000, 12);
  });

  it('rejects overrides outside Gemma 4', async () => {
    const client = await load('google.gemma-4-e2b');
    await expect(
      client.callApi('hello', prompt({ passthrough: { model: 'google.gemma-3-4b-it' } })),
    ).rejects.toThrow('Configure a separate provider');
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves unlisted regions unpriced and respects explicit rates', async () => {
    const model = 'google.gemma-4-31b';
    const region = 'ap-south-1';
    const client = await load(model, { region });
    expect((await client.callApi('hello')).cost).toBeUndefined();
    const custom = await load(model, { region, inputCost: 0.001, outputCost: 0.002 });
    expect((await custom.callApi('hello')).cost).toBeCloseTo(0.02);
  });
});

describe('Bedrock Responses routing', () => {
  it.each([
    'us.openai.gpt-5.6-sol',
    'eu.openai.gpt-5.4',
    'global.openai.gpt-5.5',
    'openai.gpt-oss-120b-1:0',
    'us.openai.gpt-oss-120b',
    'google.gemma-4-future',
    'xai.other-model',
    'us.xai.grok-4.6',
    'anthropic.claude-opus-4-8',
  ])('rejects an unsupported Mantle Responses ID %s', (model) => {
    expect(() => createProvider(model)).toThrow(/not a supported Mantle Responses model/);
  });

  it.each([
    [sol, grok, 'provider'],
    [sol, oss, 'prompt'],
    [grok, sol, 'prompt'],
    [grok, oss, 'provider'],
    [oss, sol, 'provider'],
    [oss, grok, 'prompt'],
  ])('rejects %s switching to %s via %s config before dispatch', async (model, override, scope) => {
    const config = { passthrough: { model: override } };
    const provider = createProvider(model, { config: scope === 'provider' ? config : {} });
    await expect(
      provider.callApi('hello', scope === 'prompt' ? prompt(config) : undefined),
    ).rejects.toThrow(
      `Bedrock model ${override} cannot use the ${model} Responses provider. Configure a separate provider using bedrock:responses:${override}.`,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [astra, 'us-west-2'],
    ['openai.gpt-6.2-cyber', 'us-east-1'],
    ['openai.gpt-6-cyber', 'us-east-1'],
    ['openai.gpt-6.1-sol', 'us-east-1'],
    ['openai.gpt-6.1-terra', 'us-east-1'],
    ['openai.gpt-6.2-sol', 'us-east-1'],
    ['openai.gpt-6.2-astra', 'us-east-1'],
    ['openai.gpt-6.3-astra', 'us-east-1'],
    ['openai.gpt-5.6-cyber', 'us-east-2'],
    ['openai.gpt-6-sol', 'us-east-1'],
    ['openai.gpt-6-luna', 'us-east-1'],
    [sol, 'us-east-2'],
    [terra, 'us-east-2'],
    [luna, 'us-east-2'],
    ['openai.gpt-5.5', 'us-east-2'],
    ['openai.gpt-5.4', 'us-east-2'],
  ])('posts %s to its default %s region with reasoning controls', async (model, region) => {
    const provider = await load(model, controls);
    expect((await provider.callApi('hello')).output).toBe('Paris');
    const body = await sentBody();
    expect(sent().url).toBe(endpoint(region));
    expect(body).toMatchObject({
      model,
      reasoning: { effort: 'high' },
      text: { verbosity: 'low' },
    });
    expect(body).not.toHaveProperty('temperature');
  });

  it.each(['openai.gpt-6-sol', 'openai.gpt-6-luna', 'openai.gpt-6.1-sol'])(
    'omits sampling and output limits by default for %s',
    async (model) => {
      await createProvider(model).callApi('hello');
      const body = await sentBody();
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_output_tokens');
    },
  );

  it('pins the direct constructor to the regional endpoint despite ambient OpenAI hosts', async () => {
    const spans = installTracerSpy();
    await new BedrockOpenAiResponsesProvider(astra).callApi('hello');
    expect(
      spans.find((span) => span.name === 'chat openai.gpt-6-astra')?.attributes[
        'gen_ai.provider.name'
      ],
    ).toBe('aws.bedrock');
    expect(sent().url).toBe(endpoint('us-west-2'));
  });

  it.each([
    ['AWS_BEDROCK_REGION', 'eu-west-1'],
    ['AWS_REGION', 'us-east-1'],
    ['AWS_DEFAULT_REGION', 'ap-southeast-4'],
  ])('uses %s for Astra', async (envVar, region) => {
    mockProcessEnv({ [envVar]: region });
    await createProvider(astra).callApi('hello');
    expect(sent().url).toBe(endpoint(region));
  });

  it.each([
    [astra, 'us-east-1'],
    ['openai.gpt-6.1-sol', 'us-west-2'],
    ['openai.gpt-6.1-terra', 'us-west-2'],
    ['openai.gpt-6-sol', 'us-west-2'],
    ['openai.gpt-6-luna', 'us-east-2'],
    [sol, 'us-gov-west-1'],
    [terra, 'eu-west-1'],
    [luna, 'ap-southeast-2'],
    ['converse:openai.gpt-5.5', 'us-east-2'],
    ['completion:openai.gpt-5.4', 'us-west-2'],
  ])('honors the selected region for %s (%s)', async (model, region) => {
    mockProcessEnv({ AWS_REGION: 'eu-central-1' });
    const provider = await load(model, { region });
    expect((await provider.callApi('hello')).output).toBe('Paris');
    expect((await sentBody()).model).toBe(model.replace(/^(completion|converse):/, ''));
    expect(sent().url).toBe(endpoint(region));
  });

  it.each(['evil.com/x', 'us_east_2'])('rejects a malformed region %s', (region) => {
    expect(() => createProvider(sol, { config: { region } })).toThrow(/Invalid AWS region/);
  });

  it.each([
    'bedrock-mantle.us-east-2.api.aws/openai/v1',
    'file:///tmp/responses',
    'https://user:password@example.test/openai/v1',
    'https://example.test/openai/v1?token=secret',
    'https://example.test/openai/v1#responses',
  ])('rejects an invalid base URL %s', (apiBaseUrl) => {
    expect(() => createProvider(sol, { config: { apiBaseUrl } })).toThrow(/Invalid apiBaseUrl/);
  });

  it('uses the provider environment ahead of ambient Bedrock credentials and region', async () => {
    mockProcessEnv({ AWS_REGION: 'us-east-1' });
    await createProvider('openai.gpt-5.4', {
      env: { AWS_REGION: 'us-west-2', AWS_BEARER_TOKEN_BEDROCK: 'scoped-key' },
    }).callApi('hello');
    expect(sent().url).toBe(endpoint('us-west-2'));
    expect(sent().headers.get('authorization')).toBe('Bearer scoped-key');
  });

  it('skips an unresolved key template when selecting a bearer token', async () => {
    const provider = createProvider('openai.gpt-5.5', {
      config: { apiKey: '{{env.AWS_BEARER_TOKEN_BEDROCK}}' },
    });
    await provider.callApi('hello');
    expect(sent().headers.get('authorization')).toBe('Bearer ambient-bedrock');
    mockProcessEnv({
      AWS_BEARER_TOKEN_BEDROCK: undefined,
      AWS_ACCESS_KEY_ID: 'team-key',
      AWS_SECRET_ACCESS_KEY: 'team-secret',
    });
    expect((await provider.callApi('hello')).output).toBe('Paris');
    const auth = sent().headers.get('authorization')!;
    const prefix = 'Bearer bedrock-api-key-';
    expect(auth).toMatch(/^Bearer bedrock-api-key-/);
    const url = new URL(
      'https://' + Buffer.from(auth.slice(prefix.length), 'base64').toString('utf8'),
    );
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(
      /^team-key\/\d+\/us-east-2\/bedrock\//,
    );
  });

  it.each([
    [terra, endpoint('us-east-2')],
    [grok, endpoint('us-west-2')],
    ['responses:' + oss, ossUrl],
  ])('isolates %s requests from OpenAI credentials and persistent caching', async (model, url) => {
    const provider = await load(model, { headers: { 'x-tenant': 'local' } });
    await withCompletedCache(async () => {
      const write = vi.spyOn(await getCache(), 'set');
      expect((await provider.callApi('hello')).output).toBe('Paris');
      expect((await provider.callApi('hello')).output).toBe('Paris');
      expect(write).not.toHaveBeenCalled();
    });
    expect(send).toHaveBeenCalledTimes(2);
    const req = sent();
    expect(req.url).toBe(url);
    expect(req.headers.get('authorization')).toBe('Bearer ambient-bedrock');
    expect(req.headers.get('openai-organization')).toBeNull();
    expect(req.headers.get('x-tenant')).toBe('local');
  });
});

describe('Mantle region hints', () => {
  function unavailable(model: string, status = 404) {
    const data = {
      error: { code: 'not_found_error', message: `The model '${model}' does not exist` },
    };
    const statusText = status === 404 ? 'Not Found' : 'Bad Request';
    send.mockImplementation(async () => Response.json(data, { status, statusText }));
    return `API error: ${status} ${statusText}\n${JSON.stringify(data)}`;
  }

  it.each([
    [astra, 'us-east-2', 'us-west-2, us-east-1'],
    ['openai.gpt-6.1-sol', 'us-east-2', 'us-east-1'],
    ['openai.gpt-6.3-astra', 'us-east-2', 'us-east-1'],
    ['openai.gpt-5.6-cyber', 'us-gov-west-1', 'us-east-2, us-gov-east-1'],
    ['openai.gpt-6-sol', 'us-east-2', 'us-east-1'],
    [sol, 'us-west-2', 'us-east-1, us-east-2'],
    ['openai.gpt-5.5', 'us-west-2', 'us-east-1, us-east-2'],
    [luna, 'eu-west-1', 'us-east-1, us-east-2, us-west-2, us-gov-west-1, us-gov-east-1'],
  ])('explains a 404 for %s in %s', async (model, region, listed) => {
    const log = vi.spyOn(logger, 'error');
    const original = unavailable(model);
    mockProcessEnv({ AWS_REGION: region });
    const provider = createProvider(model);
    const hint = `Amazon Bedrock does not list ${model} on the Mantle endpoint in ${region}. Set config.region or AWS_BEDROCK_REGION to a listed Region: ${listed}.`;
    const first = await provider.callApi('hello');
    expect(first.error).toBe(`${original}\n\n${hint}`);
    expect(first.metadata?.http?.status).toBe(404);
    expect((await provider.callApi('hello')).error).toBe(first.error);
    expect(log.mock.calls.filter(([msg]) => msg === hint)).toHaveLength(1);
  });

  it.each([
    ['factory', 'us-east-1'],
    ['direct', 'us-east-1'],
    ['factory', 'us-west-2'],
    ['direct', 'us-west-2'],
  ])('points users with an explicit URL to apiBaseUrl (%s, %s)', async (mode, region) => {
    unavailable(astra);
    const options = {
      config: { region, apiBaseUrl: 'https://bedrock-mantle.us-east-2.api.aws/openai/v1' },
    };
    const provider =
      mode === 'factory'
        ? createProvider(astra, options)
        : new BedrockOpenAiResponsesProvider(astra, options);
    const result = await provider.callApi('hello');
    expect(sent().url).toBe(endpoint('us-east-2'));
    expect(result.error).toContain(
      'on the Mantle endpoint in us-east-2. Point config.apiBaseUrl at a listed Region: us-west-2, us-east-1.',
    );
    expect(result.error).not.toContain('Set config.region');
  });

  it.each(['factory', 'direct'])(
    'keeps region remediation for a generated Mantle endpoint (%s)',
    async (mode) => {
      unavailable('openai.gpt-6-astra');
      const options = {
        config: { apiKey: 'bedrock-key', region: 'us-east-2', apiBaseUrl: '' },
      };
      const provider =
        mode === 'factory'
          ? createProvider('openai.gpt-6-astra', options)
          : new BedrockOpenAiResponsesProvider('openai.gpt-6-astra', options);

      const result = await provider.callApi('hello');

      expect(provider.getApiUrl()).toBe('https://bedrock-mantle.us-east-2.api.aws/openai/v1');
      expect(result.error).toContain(
        'Set config.region or AWS_BEDROCK_REGION to a listed Region: us-west-2, us-east-1.',
      );
      expect(result.error).not.toContain('Point config.apiBaseUrl');
    },
  );
  it('suggests a region change for an empty base URL and the prompt-selected model', async () => {
    const model = 'openai.gpt-6-sol';
    unavailable(model);
    const provider = createProvider(terra, { config: { region: 'us-east-2', apiBaseUrl: '' } });
    const result = await provider.callApi('hello', prompt({ passthrough: { model } }));
    expect(sent().url).toBe(endpoint('us-east-2'));
    expect(result.error).toContain(
      'Amazon Bedrock does not list openai.gpt-6-sol on the Mantle endpoint in us-east-2. Set config.region or AWS_BEDROCK_REGION to a listed Region: us-east-1.',
    );
  });

  it('preserves a refusal with HTTP 404', async () => {
    const log = vi.spyOn(logger, 'error');
    send.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'invalid_prompt', message: 'Invalid prompt' } },
        { status: 404 },
      ),
    );
    const result = await createProvider(astra, { config: { region: 'us-east-1' } }).callApi(
      'hello',
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Amazon Bedrock does not list'));
    expect(result.isRefusal).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it.each([
    [terra, { region: 'us-west-2' }, 404],
    ['openai.gpt-5.5-2026-04-23', { region: 'us-west-2' }, 404],
    [astra, { region: 'us-east-1', ...proxy }, 404],
    [astra, { region: 'us-east-1' }, 400],
  ] as const)(
    'keeps the API error without region advice for %s / %j / %s',
    async (model, config, status) => {
      const log = vi.spyOn(logger, 'error');
      const original = unavailable(model, status);
      const result = await createProvider(model, { config }).callApi('hello');
      expect(result.error).toBe(original);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Amazon Bedrock does not list'));
    },
  );
});

describe('Bedrock Responses billing', () => {
  it('applies regional GPT OSS rates unless token prices are configured', async () => {
    const config = { region: 'eu-west-2' };
    // Ten input and five output tokens at the London rates of $0.23/$0.93 per million.
    const regional = await createProvider(oss, { config }).callApi('hello');
    expect(regional.cost).toBeCloseTo(0.00000695, 12);
    const custom = createProvider(oss, {
      config: { ...config, inputCost: 0.01, outputCost: 0.02 },
    });
    expect((await custom.callApi('hello')).cost).toBe(0.2);
  });

  // 500 regular, 200 read, 300 written and 500 output tokens.
  const mixed = {
    input_tokens: 1000,
    output_tokens: 500,
    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 },
  };
  // Long context: 150K regular, 100K read, 50K written and 1K output tokens.
  const long = {
    input_tokens: 300_000,
    output_tokens: 1000,
    input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 50_000 },
  };

  it.each([
    [sol, 0.0214225, 2.497],
    [terra, 0.008569, 0.9988],
    [luna, 0.0008569, 0.09988],
  ] as const)(
    'uses published cache and long-context prices for %s',
    async (model, smallCost, longCost) => {
      reply({ usage: mixed });
      const provider = createProvider(model, { config: proxy });
      expect((await provider.callApi('hello')).cost).toBeCloseTo(smallCost, 12);
      expect(sent().url).toBe('http://localhost:15571/openai/v1/responses');
      reply({ usage: long });
      expect((await createProvider(model).callApi('hello')).cost).toBeCloseTo(longCost, 10);
      reply({
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          input_tokens_details: { cached_tokens: 200 },
        },
      });
      const incomplete = await provider.callApi('hello');
      expect(incomplete.output).toBe('Paris');
      expect(incomplete.cost).toBeUndefined();
    },
  );

  it.each([
    ['openai.gpt-5.5', 0.00022, {}],
    ['openai.gpt-5.4', 0.00011, {}],
    [terra, 0.000088, { apiKey: 'bedrock-key', apiBaseUrl: 'http://localhost:15571/openai/v1' }],
  ] as const)('applies regional processing prices for %s', async (model, cost, config) => {
    const provider = await load(model, config);
    expect((await provider.callApi('hello')).cost).toBeCloseTo(cost, 10);
  });

  it('bills a reported web search at the model tool rate', async () => {
    reply({
      output: [{ type: 'web_search_call', action: { type: 'search' } }, ...output],
      usage: { ...usage, input_tokens: 1000, output_tokens: 500 },
    });
    const provider = createProvider(sol, { config: { tools: [{ type: 'web_search_preview' }] } });
    expect((await provider.callApi('hello')).cost).toBeCloseTo(0.032, 10);
  });

  it('honors the effective model for capabilities and billing', async () => {
    reply({ usage: { ...usage, input_tokens: 1_000_000, output_tokens: 1_000_000 } });
    const provider = createProvider(sol, {
      config: { passthrough: { model: luna }, reasoning_effort: 'high', temperature: 0 },
    });
    const result = await provider.callApi('hello');
    const body = await sentBody();
    expect(body).toMatchObject({ model: luna, reasoning: { effort: 'high' } });
    expect(body).not.toHaveProperty('temperature');
    expect(result.cost).toBeCloseTo(2.42, 10);
  });

  it('retains GovCloud rates for a prompt-selected model through a proxy', async () => {
    reply({ usage: { input_tokens: 1000, output_tokens: 1000, cache_write_input_tokens: 0 } });
    const provider = createProvider(sol, { config: { ...proxy, region: 'us-gov-west-1' } });
    const result = await provider.callApi('hello', prompt({ passthrough: { model: luna } }));
    expect((await sentBody()).model).toBe(luna);
    expect(result.cost).toBeCloseTo(0.00189, 10);
  });

  it.each([
    [terra, 'us-gov-east-1', 0.000108],
    [terra, 'us-gov-west-1', 0.000108],
    [luna, 'us-gov-east-1', 0.0000108],
    [luna, 'us-gov-west-1', 0.0000108],
  ] as const)('bills %s in %s', async (model, region, cost) => {
    expect((await createProvider(model, { config: { region } }).callApi('hello')).cost).toBeCloseTo(
      cost,
      10,
    );
  });

  it.each([{ AWS_BEDROCK_REGION: 'us-gov-west-1' }, { AWS_REGION: 'us-gov-east-1' }])(
    'uses the environment region %j for proxy billing',
    async (env) => {
      mockProcessEnv(env);
      expect((await createProvider(terra, { config: proxy }).callApi('hello')).cost).toBeCloseTo(
        0.000108,
        10,
      );
    },
  );

  it('uses scoped regions for proxy billing through the factory and direct constructor', async () => {
    const viaFactory = createProvider(terra, {
      config: proxy,
      env: { AWS_BEDROCK_REGION: 'us-gov-west-1' },
    });
    const direct = new BedrockOpenAiResponsesProvider(luna, {
      config: proxy,
      env: { AWS_REGION: 'us-gov-west-1' },
    });
    expect((await viaFactory.callApi('hello')).cost).toBeCloseTo(0.000108, 10);
    expect((await direct.callApi('hello')).cost).toBeCloseTo(0.0000108, 10);
  });

  it('applies the Bedrock rate for Grok cached input through a proxy', async () => {
    reply({
      usage: {
        input_tokens: 1000,
        output_tokens: 500,
        input_tokens_details: { cached_tokens: 200 },
      },
    });
    const provider = createProvider(grok, { config: { ...proxy, passthrough: { model: grok } } });
    expect((await provider.callApi('hello')).cost).toBeCloseTo(0.00229, 12);
  });

  it.each(['batch', 'flex', 'fast', 'priority'])(
    'leaves Grok cost unset for an unpriced %s tier',
    async (service_tier) => {
      reply({ service_tier });
      const result = await createProvider(grok).callApi('hello');
      expect(result.output).toBe('Paris');
      expect(result.cost).toBeUndefined();
    },
  );
});

describe('Bedrock Responses payloads', () => {
  it.each([
    [{ service_tier: 'flex' }, undefined, 'flex'],
    [{ service_tier: 'ultrafast' }, undefined, 'ultrafast'],
    [{ service_tier: 'default', passthrough: { service_tier: 'priority' } }, undefined, 'priority'],
    [{ service_tier: 'default' }, prompt({ service_tier: 'flex' }), 'flex'],
    [{ service_tier: 'default' }, prompt({ passthrough: { service_tier: 'fast' } }), 'fast'],
  ] as const)(
    'rejects an unsupported tier from %j / %j before dispatch',
    async (config, context, tier) => {
      await expect(createProvider(sol, { config }).callApi('hello', context)).rejects.toThrow(
        `does not support the requested service tier through this adapter; received "${tier}"`,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 'default', null])(
    'supports the standard tier with service_tier=%j',
    async (service_tier) => {
      await createProvider(sol, { config: { service_tier } }).callApi('hello');
      expect((await sentBody()).service_tier).toBe(service_tier ?? undefined);
    },
  );

  it('forwards GPT-5.6 cache breakpoints, structured output, tools and state controls', async () => {
    const parameters = { type: 'object', properties: { id: { type: 'string' } } };
    const format = {
      name: 'answer',
      strict: true,
      schema: {
        type: 'object',
        properties: { result: { type: 'string' } },
        required: ['result'],
        additionalProperties: false,
      },
    };
    const options = {
      reasoning: { effort: 'max', context: 'current_turn' },
      max_output_tokens: 1024,
      prompt_cache_key: 'support-v1',
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      store: false,
    };
    const provider = createProvider(sol, {
      config: {
        ...options,
        verbosity: 'low',
        tools: [{ type: 'function', function: { name: 'lookup_order', parameters } }],
        tool_choice: { type: 'function', function: { name: 'lookup_order' } },
        response_format: { type: 'json_schema', json_schema: format },
      },
    });
    const input = [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'Stable instructions',
            prompt_cache_breakpoint: { mode: 'explicit' },
          },
          { type: 'input_text', text: 'Look up order 42' },
        ],
      },
    ];
    await provider.callApi(JSON.stringify(input));
    const body = await sentBody();
    expect(body).toMatchObject({
      ...options,
      model: sol,
      input,
      tools: [{ type: 'function', name: 'lookup_order', parameters }],
      tool_choice: { type: 'function', name: 'lookup_order' },
      text: { verbosity: 'low', format: { type: 'json_schema', ...format } },
    });
    expect(body.tools[0]).not.toHaveProperty('function');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
  });

  it.each([grok, 'xai.grok-4.6'])(
    'omits the inherited temperature default for %s',
    async (model) => {
      const provider = await load(model, { omitDefaults: false });
      await provider.callApi('hello');
      const body = await sentBody();
      expect(body.model).toBe(model);
      expect(sent().url).toBe(endpoint('us-west-2'));
      expect(body).not.toHaveProperty('temperature');
    },
  );

  it.each([
    ['converse:' + grok, grok, 'provider', endpoint('us-west-2')],
    ['completion:' + grok, 'xai.grok-4.20-0309', 'provider', endpoint('us-west-2')],
    ['responses:' + oss, oss, 'provider', ossUrl],
    ['responses:' + oss, 'openai.gpt-oss-20b', 'provider', ossUrl],
    ['responses:' + oss, 'openai.gpt-oss-20b', 'prompt', ossUrl],
  ])(
    'forwards sampling alongside reasoning for %s using %s (%s)',
    async (model, selected, scope, url) => {
      const override = { passthrough: { model: selected } };
      const provider = await load(model, {
        omitDefaults: false,
        reasoning_effort: 'high',
        temperature: 0,
        top_p: 0.8,
        ...(scope === 'provider' ? override : {}),
      });
      await provider.callApi('hello', scope === 'prompt' ? prompt(override) : undefined);
      expect(sent().url).toBe(url);
      const body = await sentBody();
      expect(body).toMatchObject({
        model: selected,
        reasoning: { effort: 'high' },
        temperature: 0,
        top_p: 0.8,
      });
      expect(body).not.toHaveProperty('max_output_tokens');
      expect(body.text?.verbosity).toBeUndefined();
    },
  );
});

describe('Bedrock Responses streaming', () => {
  const delta =
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial answer"}\n\n';

  function stream(model: string) {
    return createProvider(model, {
      config: { stream: true, reasoning_effort: 'max', include: ['reasoning.encrypted_content'] },
    }).callApi('hello');
  }

  it('returns the completed answer, usage, cost and request ID after partial output', async () => {
    const response = {
      id: 'resp_stream',
      model: terra,
      output: [
        {
          type: 'reasoning',
          summary: [{ text: 'internal reasoning' }],
          encrypted_content: 'opaque',
        },
        ...output,
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        total_tokens: 120,
        input_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 },
        output_tokens_details: { reasoning_tokens: 5 },
      },
    };
    const event = JSON.stringify({ type: 'response.completed', response });
    send.mockResolvedValueOnce(
      new Response(delta + `event: response.completed\ndata: ${event}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'r1' },
      }),
    );
    const result = await stream(terra);
    expect(sent().url).toBe(endpoint('us-east-2'));
    expect(await sentBody()).toMatchObject({
      model: terra,
      stream: true,
      include: ['reasoning.encrypted_content'],
    });
    expect(result.output).toBe('Paris');
    expect(result.tokenUsage).toEqual({
      total: 120,
      prompt: 100,
      completion: 20,
      numRequests: 1,
      completionDetails: { reasoning: 5, cacheReadInputTokens: 10, cacheCreationInputTokens: 30 },
    });
    expect(result.cost).toBeCloseTo(0.0004807, 10);
    expect(result.metadata?.http?.headers).toMatchObject({ 'x-request-id': 'r1' });
  });

  it('discards partial output after a terminal SSE error', async () => {
    send.mockResolvedValueOnce(
      new Response(
        delta +
          'event: error\ndata: {"type":"error","code":"server_error","message":"capacity exhausted"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    const result = await stream(sol);
    expect(result.error).toContain('OpenAI streaming response error (server_error)');
    expect(result.error).toContain('capacity exhausted');
    expect(result.output).toBeUndefined();
  });

  it('surfaces a JSON HTTP error during streaming', async () => {
    send.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'model_not_found', message: 'not enabled' } },
        { status: 404, statusText: 'Not Found' },
      ),
    );
    const result = await stream(luna);
    expect(result.error).toContain('API error: 404 Not Found');
    expect(result.error).toContain('not enabled');
  });
});

it.each(['openai.gpt-oss-safeguard-20b', 'openai.gpt-oss-safeguard-120b'])(
  'calls %s on the Mantle Responses API with the requested service tier',
  async (model) => {
    const provider = createProvider(model, {
      config: { apiKey: 'test', service_tier: 'flex' },
    });
    await provider.callApi('hello');
    const { url } = sent();
    expect(url).toBe('https://bedrock-mantle.us-east-1.api.aws/v1/responses');
    expect(await sentBody()).toMatchObject({ model, service_tier: 'flex' });
  },
);

it.each(['openai.gpt-oss-20b', 'openai.gpt-oss-120b'])(
  'preserves explicit pricing for catalogued %s',
  async (model) => {
    const provider = createProvider(model, {
      config: { apiKey: 'fixture', inputCost: 0.001, outputCost: 0.002 },
    });
    expect((await provider.callApi('hello')).cost).toBeCloseTo(0.02);
  },
);

it('prices GPT OSS Standard using the region of the actual AWS endpoint', async () => {
  const provider = createProvider('openai.gpt-oss-120b', {
    config: {
      apiKey: 'bedrock-key',
      region: 'us-east-1',
      apiBaseUrl: 'https://bedrock-mantle.eu-central-1.api.aws/v1',
    },
  });

  const result = await provider.callApi('hello');

  expect(result.cost).toBeCloseTo((10 * 0.2 + 5 * 0.79) / 1e6, 10);
});

it('sends Ultrafast for GPT-6.2 Astra and rejects it for GPT-6.2 Sol on Mantle', async () => {
  const options = {
    config: { apiKey: 'test', region: 'us-east-1', service_tier: 'ultrafast' as const },
  };
  const astra = createProvider('openai.gpt-6.2-astra', options);
  expect((await astra.callApi('hello')).output).toBe('Paris');
  const { url } = sent();
  expect(url).toBe('https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses');
  expect(await sentBody()).toMatchObject({
    model: 'openai.gpt-6.2-astra',
    service_tier: 'ultrafast',
  });

  const sol = createProvider('openai.gpt-6.2-sol', options);
  await expect(sol.callApi('hello')).rejects.toThrow(/does not support the requested service tier/);
  const west = createProvider('openai.gpt-6.2-astra', {
    config: { ...options.config, region: 'us-west-2' },
  });
  await expect(west.callApi('hello')).rejects.toThrow(/Ultrafast in us-east-1/);
  expect(send).toHaveBeenCalledTimes(1);
});

it('calls the configured GovCloud East Responses endpoint and applies its Cyber rates', async () => {
  const model = 'openai.gpt-5.6-cyber';
  const provider = createProvider(model, {
    config: { apiKey: 'bedrock-key', region: 'us-gov-east-1' },
  });
  const result = await provider.callApi('hello');
  const { url } = sent();
  expect(url).toBe('https://bedrock-mantle.us-gov-east-1.api.aws/openai/v1/responses');
  expect((await sentBody()).model).toBe(model);
  expect(result.output).toBe('Paris');
  expect(result.cost).toBeCloseTo((10 * 16.875 + 5 * 101.25) / 1e6, 10);
});

it.each([
  { region: 'us-west-2' },
  { region: 'us-east-1', apiBaseUrl: 'https://bedrock-mantle.us-west-2.api.aws/openai/v1' },
])('rejects Sol Ultrafast outside us-east-1 before fetching (%o)', async (config) => {
  const provider = createProvider('openai.gpt-6.1-sol', {
    config: { apiKey: 'bedrock-key', service_tier: 'ultrafast', ...config },
  });
  await expect(provider.callApi('hello')).rejects.toThrow(/Ultrafast in us-east-1/);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['provider config', { serviceTier: 'ultrafast' }, undefined],
  ['Converse-style provider config', { serviceTier: { type: 'priority' } }, undefined],
  ['null provider config', { serviceTier: null }, undefined],
  ['conflicting provider config', { service_tier: 'ultrafast', serviceTier: 'default' }, undefined],
  ['provider passthrough', { passthrough: { serviceTier: 'ultrafast' } }, undefined],
  ['prompt config', {}, { serviceTier: 'ultrafast' }],
  ['prompt passthrough', {}, { passthrough: { serviceTier: 'ultrafast' } }],
] as const)(
  'rejects camelCase serviceTier in %s before sending a request',
  async (_case, config, promptConfig) => {
    const provider = createProvider('openai.gpt-6.1-sol', {
      config: { apiKey: 'bedrock-key', ...config },
    });

    await expect(
      provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'hello', config: promptConfig },
        vars: {},
      }),
    ).rejects.toThrow('Replace serviceTier with service_tier');
    expect(send).not.toHaveBeenCalled();
  },
);

it.each(['priority', 'fast', 'flex', 'auto'] as const)(
  'rejects the unsupported %s tier',
  async (serviceTier) => {
    const provider = createProvider('openai.gpt-6.1-sol', {
      config: { apiKey: 'bedrock-key', service_tier: serviceTier },
    });

    await expect(provider.callApi('hello')).rejects.toThrow(
      `received "${serviceTier}". Remove service_tier or set service_tier to "default" or "ultrafast"`,
    );
    expect(send).not.toHaveBeenCalled();
  },
);

describe.each(['openai.gpt-oss-safeguard-20b', 'openai.gpt-oss-safeguard-120b'])(
  '%s manual rates',
  (model) => {
    it.each([
      { rates: { inputCost: 0.001, outputCost: 0.002 }, expected: 0.02 },
      { rates: { cost: 0.003 }, expected: 0.045 },
      { rates: { inputCost: 0, outputCost: 0 }, expected: 0 },
      { rates: { cost: 0 }, expected: 0 },
      { rates: { inputCost: 0.001 }, expected: undefined },
      { rates: { outputCost: 0.002 }, expected: undefined },
      { rates: {}, expected: undefined },
    ])('resolves provider and prompt rates $rates', async ({ rates, expected }) => {
      for (const scope of ['provider', 'prompt']) {
        const provider = createProvider(model, {
          config: { apiKey: 'fixture', ...(scope === 'provider' ? rates : {}) },
        });
        const result = await provider.callApi(
          'hello',
          scope === 'prompt'
            ? { prompt: { raw: 'hello', label: 'fixture', config: rates }, vars: {} }
            : undefined,
        );
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Paris');
        if (expected === undefined) {
          expect(result.cost).toBeUndefined();
        } else {
          expect(result.cost).toBeCloseTo(expected);
        }
      }
    });
  },
);

it.each([undefined, { input_tokens: 10 }, { output_tokens: 5 }])(
  'leaves the Safeguard charge unknown for incomplete usage %j',
  async (usage) => {
    reply({ usage });
    const p = createProvider('openai.gpt-oss-safeguard-20b', {
      config: { inputCost: 0.001, outputCost: 0.002 },
    });
    const result = await p.callApi('hello');
    expect(result.output).toBe('Paris');
    expect(result.cost).toBeUndefined();
  },
);

it('bills separate Safeguard requests at the explicit rates under an enabled cache', async () => {
  const p = createProvider('openai.gpt-oss-safeguard-20b', {
    config: { inputCost: 0.001, outputCost: 0.002 },
  });
  await withCompletedCache(async () => {
    for (const _ of [1, 2]) {
      expect((await p.callApi('hello')).cost).toBeCloseTo(0.02, 12);
    }
  });
  expect(send).toHaveBeenCalledTimes(2);
});

describe.each([
  ['openai.gpt-daybreak-blue-5.6-sol', 'us-east-2', 5.5, 33],
  ['openai.gpt-daybreak-blue-6-sol', 'us-east-1', 2.2, 11],
  ['openai.gpt-daybreak-blue-6-luna', 'us-east-1', 0.11, 0.55],
] as const)('%s on Mantle', (model, region, input, output) => {
  it.each([false, true])('preserves the Blue ID and rates (override: %s)', async (override) => {
    const config = { reasoning_effort: 'high', temperature: 0.5 };
    const provider = override
      ? createProvider(model.replace('daybreak-blue-', ''), {
          config: { ...config, passthrough: { model } },
        })
      : await load(model, config);
    const result = await provider.callApi('hello');
    const body = await sentBody();
    expect(body).toMatchObject({ model, reasoning: { effort: 'high' } });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('access_programs');
    expect(sent().url).toBe(endpoint(region));
    expect(result.cost).toBeCloseTo((10 * input + 5 * output) / 1e6, 12);
  });
});

it.each(['us-east-1', 'us-west-2'])(
  'honors the regional Ultrafast contract for GPT-6 Astra in %s',
  async (region) => {
    const provider = createProvider('openai.gpt-6-astra', {
      config: { region, apiKey: 'test', service_tier: 'ultrafast' },
    });
    const request = provider.callApi('hello');
    if (region === 'us-west-2') {
      await expect(request).rejects.toThrow(/Ultrafast in us-east-1/);
    } else {
      await request;
      expect((await sentBody()).service_tier).toBe('ultrafast');
    }
  },
);

it.each([
  ['openai.gpt-6-astra', 'us-west-2'],
  ['openai.gpt-6.1-sol', 'us-east-1'],
  ['openai.gpt-6.1-terra', 'us-east-1'],
  ['openai.gpt-5.6-cyber', 'us-east-2'],
])('defaults %s to %s in the factory and direct constructor', async (modelId, region) => {
  const provider = createProvider(modelId, {
    config: { apiKey: 'bedrock-key' },
  });
  const direct = new BedrockOpenAiResponsesProvider(modelId, {
    config: { apiKey: 'bedrock-key' },
  });

  for (const client of [provider, direct]) {
    expect((await client.callApi('hello')).output).toBe('Paris');
    expect(sent().url).toBe(endpoint(region));
    expect((await sentBody()).model).toBe(modelId);
  }
});

it.each([
  ['provider config', { service_tier: 'ultrafast' }, undefined],
  [
    'provider passthrough',
    { service_tier: 'default', passthrough: { service_tier: 'ultrafast' } },
    undefined,
  ],
  ['prompt config', { service_tier: 'default' }, { service_tier: 'ultrafast' }],
  [
    'prompt passthrough',
    { service_tier: 'default' },
    { passthrough: { service_tier: 'ultrafast' } },
  ],
] as const)('forwards the tier from %s', async (_case, config, promptConfig) => {
  const provider = createProvider('openai.gpt-6.1-sol', {
    config: { apiKey: 'bedrock-key', ...config },
  });

  await provider.callApi(
    'hello',
    promptConfig
      ? { prompt: { raw: 'hello', label: 'fixture', config: promptConfig }, vars: {} }
      : undefined,
  );

  expect(await sentBody()).toMatchObject({
    model: 'openai.gpt-6.1-sol',
    service_tier: 'ultrafast',
  });
});

it.each([null, 'default'] as const)(
  'allows a prompt to clear Ultrafast with %s',
  async (serviceTier) => {
    const provider = createProvider('openai.gpt-6.1-sol', {
      config: { apiKey: 'bedrock-key', passthrough: { service_tier: 'ultrafast' } },
    });
    await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'fixture', config: { service_tier: serviceTier } },
      vars: {},
    });

    expect((await sentBody()).service_tier).toBe(serviceTier ?? undefined);
  },
);

it.each(['provider', 'prompt'] as const)(
  'uses the %s model override to validate the tier',
  async (scope) => {
    const override = {
      passthrough: { model: 'openai.gpt-6.1-sol', service_tier: 'ultrafast' },
    };
    const provider = createProvider('openai.gpt-6-sol', {
      config: { apiKey: 'bedrock-key', ...(scope === 'provider' ? override : {}) },
    });
    await provider.callApi(
      'hello',
      scope === 'prompt'
        ? { prompt: { raw: 'hello', label: 'fixture', config: override }, vars: {} }
        : undefined,
    );

    const body = await sentBody();
    expect(body.model).toBe('openai.gpt-6.1-sol');
    expect(body.service_tier).toBe('ultrafast');

    await expect(
      provider.callApi('hello', {
        prompt: {
          raw: 'hello',
          label: 'fixture',
          config: {
            passthrough: { model: 'openai.gpt-6-sol', service_tier: 'ultrafast' },
          },
        },
        vars: {},
      }),
    ).rejects.toThrow('does not support the requested service tier');
  },
);

it.each([
  [undefined, 'ultrafast'],
  [undefined, 'default'],
  ['https://bedrock-proxy.example.test/openai/v1', undefined],
  ['https://bedrock-proxy.example.test/openai/v1', 'default'],
] as const)(
  'uses the returned Bedrock tier for billing on endpoint %s (returned tier %s)',
  async (apiBaseUrl, serviceTier) => {
    reply({
      model: 'openai.gpt-6.1-sol',
      service_tier: serviceTier,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
      },
    });
    const provider = createProvider('openai.gpt-6.1-sol', {
      config: { apiKey: 'bedrock-key', apiBaseUrl, service_tier: 'ultrafast' },
    });

    const result = await provider.callApi('hello');

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Paris');
    const standardCost = ((60 * 2 + 40 * 0.1 + 20 * 10) * 1.1) / 1e6;
    expect(result.cost).toBeCloseTo(standardCost * (serviceTier === 'default' ? 1 : 6), 10);
    const request = await sentBody();
    expect(request.service_tier).toBe('ultrafast');
  },
);

it('keeps an explicit zero rate for long-context Sol requests', async () => {
  const provider = createProvider('openai.gpt-6.1-sol', {
    config: { apiKey: 'bedrock-key', service_tier: 'ultrafast', cost: 0 },
  });
  reply({
    usage: {
      input_tokens: 300_000,
      output_tokens: 1000,
      input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 50_000 },
    },
  });
  const result = await provider.callApi('hello');
  expect(result).toMatchObject({ output: 'Paris', cost: 0 });
});

it.each(['openai.gpt-oss-20b', 'openai.gpt-oss-120b'])(
  'sends bare %s to Mantle Responses with the provider region and credentials',
  async (model) => {
    const id = 'bedrock:' + model;
    const provider = await loadApiProvider(id, {
      env: { AWS_BEDROCK_REGION: 'us-east-1' },
      options: { env: { AWS_REGION: 'us-west-2', AWS_BEARER_TOKEN_BEDROCK: 'scoped-key' } },
    });
    const result = await provider.callApi('hello');
    expect(provider.id()).toBe(id);
    expect(result.output).toBe('Paris');
    expect(result.cost).toBeGreaterThan(0);
    expect(sent().url).toBe('https://bedrock-mantle.us-west-2.api.aws/v1/responses');
    expect((await sentBody()).model).toBe(model);
    expect(sent().headers.get('authorization')).toBe('Bearer scoped-key');
  },
);
