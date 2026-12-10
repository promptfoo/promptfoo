import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { createDiskCache } from '../../../src/cache/storage';
import { setEnvOverridesProvider } from '../../../src/envOverrides';
import { createBedrockAnthropicMessagesProvider as createProvider } from '../../../src/providers/bedrock/anthropicMessages';
import { AwsBedrockCompletionProvider } from '../../../src/providers/bedrock/index';
import { awsProviderFactories } from '../../../src/providers/families/aws';
import { mockProcessEnv } from '../../util/utils';
import { installTracerSpy } from '../openai/tracing';

const opus = 'anthropic.claude-opus-5';
const opus48 = 'anthropic.claude-opus-4-8';
const fable = 'anthropic.claude-fable-5';
const mythos = 'anthropic.claude-mythos-5';
const preview = 'anthropic.claude-mythos-preview';
const fable51 = 'anthropic.claude-fable-5-1';
const mythos51 = 'anthropic.claude-mythos-5-1';
const apiKey = 'bedrock-key';
const mantle = 'https://bedrock-mantle.us-east-1.api.aws/anthropic';
const gov = 'https://bedrock-mantle.us-gov-west-1.api.aws/anthropic';
const runtime = 'https://bedrock-runtime.us-west-2.amazonaws.com/anthropic';
const proxy = 'https://proxy.example/anthropic';
const sampling = { temperature: 0.5, top_p: 0.9, top_k: 40 };
const prompt = (config: Record<string, unknown>) => ({
  vars: {},
  prompt: { raw: 'hello', label: 'fixture', config },
});
const send = vi.fn<typeof fetch>();

function reply(model: string, usage: object = { input_tokens: 5, output_tokens: 1 }) {
  return Response.json({
    model,
    id: 'msg-1',
    role: 'assistant',
    type: 'message',
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text: 'ok' }],
    usage,
  });
}

function sent() {
  const [url, init] = send.mock.lastCall!;
  return { url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
}

function load(id: string, config: object) {
  return awsProviderFactories.find((factory) => factory.test(id))!.create(id, { config }, {});
}

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv({}, { clearPrefixes: ['ANTHROPIC_', 'AWS_'] });
  send
    .mockReset()
    .mockImplementation(async (_url, init) => reply(JSON.parse(String(init?.body)).model));
  vi.spyOn(globalThis, 'fetch').mockImplementation(send);
});
afterEach(() => {
  restoreEnv();
  setEnvOverridesProvider(undefined);
  vi.restoreAllMocks();
});

describe('Bedrock Messages routes and request bodies', () => {
  it.each([
    [fable, 'us-east-1', mantle],
    [mythos, 'us-east-1', mantle],
    [`us.${fable51}`, 'us-west-2', runtime],
    [`us.${mythos51}`, 'us-west-2', runtime],
  ])('suppresses unsupported sampling and thinking and prices %s', async (model, region, base) => {
    const provider = await load(`bedrock:messages:${model}`, {
      region,
      apiKey,
      max_tokens: 4096,
      ...sampling,
      thinking: { type: 'disabled' },
    });
    const result = await provider.callApi('hello');
    expect(sent().url).toBe(`${base}/v1/messages`);
    expect(sent().body).toMatchObject({ model, max_tokens: 4096 });
    const { body } = sent();
    for (const field of ['temperature', 'top_p', 'top_k', 'thinking']) {
      expect(body).not.toHaveProperty(field);
    }
    expect(provider.id()).toBe(`bedrock:messages:${model}`);
    expect(result.output).toBe('ok');
    expect(result.cost).toBeCloseTo(0.00011, 8);
  });

  it.each([
    [fable51, 'us-gov-west-1', gov],
    [preview, 'ap-southeast-4', 'https://bedrock-mantle.ap-southeast-4.api.aws/anthropic'],
    ['anthropic.claude-opus-4-7', 'us-east-1', mantle],
    [opus48, 'us-east-1', mantle],
    [`global.${fable51}`, 'us-west-2', runtime],
    [`global.${mythos51}`, 'us-west-2', runtime],
  ])('dispatches %s to its Messages host in %s', async (model, region, base) => {
    const provider = await load(`bedrock:messages:${model}`, { apiKey, region });
    await provider.callApi('hello');
    expect(sent().url).toBe(`${base}/v1/messages`);
    expect(sent().body.model).toBe(model);
  });

  it.each(['anthropic.claude-sonnet-4-6', mythos51])(
    'rejects an unsupported explicit Messages ID %s',
    async (model) => {
      await expect(load(`bedrock:messages:${model}`, { apiKey })).rejects.toThrow(
        /not supported by the Anthropic Messages/,
      );
    },
  );

  it('routes explicit Sonnet 5 to Messages and the bare selector to IAM', async () => {
    const model = 'anthropic.claude-sonnet-5';
    const provider = await load(`bedrock:messages:${model}`, {
      apiKey,
      thinking: { type: 'adaptive' },
    });
    expect((await provider.callApi('hello')).output).toBe('ok');
    expect(sent().url).toBe(`${mantle}/v1/messages`);
    expect(sent().body).toMatchObject({ model, thinking: { type: 'adaptive' } });
    expect(sent().body).not.toHaveProperty('temperature');
    expect(await load(`bedrock:${model}`, {})).toBeInstanceOf(AwsBedrockCompletionProvider);
  });

  it.each([
    [mythos, 'only available in us-east-1'],
    [preview, 'only available in us-east-1 and ap-southeast-4'],
    [fable, 'only in us-east-1 and eu-north-1'],
    [fable51, 'uses Mantle only in us-gov-west-1'],
  ])('rejects %s in us-west-2', (model, error) => {
    expect(() => createProvider(model, { config: { region: 'us-west-2', apiKey } })).toThrow(error);
  });

  it('validates the region before interpolating a Runtime hostname', () => {
    expect(() =>
      createProvider(`us.${fable51}`, { config: { region: 'evil.example/x', apiKey } }),
    ).toThrow(/Invalid AWS region/);
  });

  it('honors a provisioned Fable 5.1 endpoint outside GovCloud', async () => {
    const provider = createProvider(fable51, {
      config: { region: 'us-west-2', apiKey, apiBaseUrl: proxy },
    });
    await provider.callApi('hello');
    expect(sent().url).toBe(`${proxy}/v1/messages`);
  });

  it.each([
    [
      {
        ...sampling,
        max_tokens: 4096,
        thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
      },
      { type: 'adaptive', display: 'summarized' },
      4096,
    ],
    [{ max_tokens: 4096, thinking: { type: 'adaptive' } }, { type: 'adaptive' }, 4096],
    [{ top_p: 0.7, thinking: { type: 'disabled' } }, undefined, 2048],
  ] as const)(
    'adjusts thinking and output headroom for Mythos Preview with %j',
    async (config, thinking, max_tokens) => {
      await createProvider(preview, { config: { apiKey, ...config } }).callApi('hello');
      const { body } = sent();
      expect(body).toMatchObject({ model: preview, max_tokens });
      expect(body.thinking).toEqual(thinking);
      for (const field of ['temperature', 'top_p', 'top_k']) {
        expect(body).not.toHaveProperty(field);
      }
    },
  );

  it('posts Opus 5 through the SDK and reports usage, price and trace identity', async () => {
    const spans = installTracerSpy();
    send.mockResolvedValueOnce(
      reply(opus, {
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 100,
      }),
    );
    const provider = await load(`bedrock:messages:${opus}`, { apiKey, max_tokens: 4096 });
    const result = await provider.callApi('hello');
    expect(sent().url).toBe(`${mantle}/v1/messages`);
    expect(sent().body).toMatchObject({
      model: opus,
      max_tokens: 4096,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    });
    expect(sent().headers.get('x-api-key')).toBe(apiKey);
    expect(sent().headers.get('authorization')).toBeNull();
    expect(result.output).toBe('ok');
    expect(result.tokenUsage).toEqual({
      total: 1800,
      prompt: 1300,
      completion: 500,
      completionDetails: { cacheReadInputTokens: 200, cacheCreationInputTokens: 100 },
    });
    expect(result.cost).toBeCloseTo(0.0200475, 10);
    expect(
      spans.find((span) => span.name === `chat ${opus}`)?.attributes['gen_ai.provider.name'],
    ).toBe('aws.bedrock');
  });

  it('returns a rejected Messages request with the HTTP status and service error type', async () => {
    send.mockResolvedValueOnce(
      Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Opus request rejected' },
        },
        { status: 400 },
      ),
    );
    const result = await createProvider(opus, { config: { apiKey } }).callApi('hello');
    expect(result).toEqual({
      error: 'API call error: Opus request rejected, status 400, type invalid_request_error',
    });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('Opus 4.8 Messages billing', () => {
  beforeEach(() => {
    send.mockImplementation(async () =>
      reply(opus48, {
        input_tokens: 1000,
        output_tokens: 1000,
        cache_read_input_tokens: 2000,
        cache_creation_input_tokens: 4000,
        cache_creation: { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 1000 },
      }),
    );
  });

  it.each([
    ['us-gov-west-1', undefined, undefined, 0.0717],
    ['us-east-1', undefined, undefined, 0.065725],
    ['us-east-1', gov, undefined, 0.0717],
    ['us-gov-west-1', mantle, undefined, 0.065725],
    ['us-gov-west-1', proxy, undefined, 0.0717],
    ['us-gov-west-1', proxy, `global.${opus48}`, 0.05975],
    ['us-gov-west-1', proxy, 'claude-opus-4-8', 0.05975],
  ] as const)(
    'prices both cache TTLs for the selected region, host and model (%s, %s, %s)',
    async (region, apiBaseUrl, model, cost) => {
      const provider = createProvider(opus48, {
        env: { AWS_REGION: region },
        config: { apiKey, apiBaseUrl, ...(model && { extra_body: { model } }) },
      });
      const result = await provider.callApi('hello');
      expect(sent().body.model).toBe(model ?? opus48);
      expect(result.cost).toBeCloseTo(cost, 12);
    },
  );

  it('requires a complete price override for Haiku 4.5 on GovCloud Mantle', async () => {
    const model = 'anthropic.claude-haiku-4-5';
    send.mockImplementation(async () => reply(model, { input_tokens: 100, output_tokens: 10 }));
    const provider = createProvider(model, { config: { apiKey, region: 'us-gov-west-1' } });
    for (const [pricing, expected] of [
      [{}, undefined],
      [{ inputCost: 0.01 }, undefined],
      [{ cost: 0 }, 0],
      [{ inputCost: 0.01, outputCost: 0.02 }, 1.2],
    ] as const) {
      const response = await provider.callApi('rate', prompt(pricing));
      expect(response.output).toBe('ok');
      expect(response.cost).toBe(expected);
    }
  });

  it.each([{ cost: 0 }, { inputCost: 0, outputCost: 0 }])(
    'honors zero prompt-level rates %j in GovCloud',
    async (rates) => {
      const provider = createProvider(opus48, { config: { apiKey, region: 'us-gov-west-1' } });
      expect((await provider.callApi('hello', prompt(rates))).cost).toBe(0);
    },
  );
});

describe('Bedrock Messages authentication', () => {
  const hostile = {
    aUtHoRiZaTiOn: 'Bearer unrelated',
    'X-Api-Key': 'unrelated',
    'aNtHrOpIc-VeRsIoN': 'wrong-version',
    'X-Tenant': 'safe',
  };
  const scoped =
    'Authorization: Bearer scoped-token\nx-api-key: scoped-key\nX-Scoped-Secret: scoped-only\nAnthropic-Version: wrong-version';

  it('uses scoped Bedrock credentials at dispatch without resolving a local Anthropic profile', async () => {
    mockProcessEnv({ AWS_BEARER_TOKEN_BEDROCK: 'other-account' });
    const resolveProfile = vi
      .spyOn(
        Anthropic.prototype as unknown as { _resolveDefaultCredentials(): Promise<void> },
        '_resolveDefaultCredentials',
      )
      .mockResolvedValue(undefined);
    const provider = createProvider(fable, {
      env: { AWS_BEARER_TOKEN_BEDROCK: 'override', AWS_REGION: 'eu-north-1' },
    });
    expect(provider.anthropic.apiKey).toBeNull();
    expect(provider.anthropic.authToken).toBeNull();
    await provider.callApi('hello');
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(sent().url).toBe('https://bedrock-mantle.eu-north-1.api.aws/anthropic/v1/messages');
    expect(sent().headers.get('x-api-key')).toBe('override');
    expect(sent().headers.get('authorization')).toBeNull();
  });

  it('keeps the response and credential identifiers out of an enabled disk cache', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bedrock-cache-'));
    const file = path.join(dir, 'cache.json');
    const disk = createDiskCache(file, 60_000);
    onTestFinished(async () => {
      await disk.disconnect();
      await rm(dir, { force: true, recursive: true });
    });
    vi.spyOn(cache, 'getCache').mockReturnValue(disk);
    await disk.set('existing', 'response');
    const before = await readFile(file);
    const provider = createProvider(opus, { config: { apiKey } });
    await cache.withCacheEnabled(true, async () => {
      expect((await provider.callApi('hello')).output).toBe('ok');
      const again = await provider.callApi('hello');
      expect(again.output).toBe('ok');
      expect(again.cached).not.toBe(true);
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await readFile(file)).toEqual(before);
  });

  function expectNativeAuth(headers: Headers) {
    expect(headers.get('x-api-key')).toBe(apiKey);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
  }

  it('isolates duplicate case variants in ambient and configured Anthropic headers', async () => {
    mockProcessEnv({
      ANTHROPIC_CUSTOM_HEADERS:
        'x-api-key: first\nX-Api-Key: second\nX-Proxy-Secret: first\nx-proxy-secret: second\nAuthorization: Bearer ambient\nAnthropic-Version: wrong-version',
    });
    setEnvOverridesProvider(() => ({ ANTHROPIC_CUSTOM_HEADERS: scoped }));
    await createProvider(opus, { config: { apiKey } }).callApi('hello');
    const { headers } = sent();
    expectNativeAuth(headers);
    expect(headers.get('x-proxy-secret')).toBeNull();
    expect(headers.get('x-scoped-secret')).toBeNull();
  });

  it.each(['provider', 'process'])('suppresses Anthropic defaults from %s alone', async (scope) => {
    const env = { ANTHROPIC_CUSTOM_HEADERS: scoped };
    if (scope === 'process') {
      mockProcessEnv(env);
    }
    const provider = createProvider(fable, {
      config: { apiKey },
      env: scope === 'provider' ? env : undefined,
    });
    await provider.callApi('hello');
    const { headers } = sent();
    expectNativeAuth(headers);
    expect(headers.get('x-scoped-secret')).toBeNull();
  });

  it.each([
    ['provider', 'wrong-version'],
    ['prompt', 'wrong-version'],
    ['provider', '2023-06-01'],
  ])('restores the required version and preserves safe %s headers (%s)', async (scope, version) => {
    const requested = { ...hostile, 'aNtHrOpIc-VeRsIoN': version };
    mockProcessEnv({
      ANTHROPIC_CUSTOM_HEADERS:
        'anthropic-version: 2023-06-01\nAuthorization: Bearer ambient\nX-Ambient-Secret: ambient-only\nX-Api-Key: ambient-key',
    });
    const provider = createProvider(opus, {
      env: { ANTHROPIC_CUSTOM_HEADERS: scoped },
      config: { apiKey, ...(scope === 'provider' && { headers: requested }) },
    });
    await provider.callApi(
      'hello',
      scope === 'prompt' ? prompt({ headers: requested }) : undefined,
    );
    const { headers } = sent();
    expectNativeAuth(headers);
    expect(headers.get('x-ambient-secret')).toBeNull();
    expect(headers.get('x-scoped-secret')).toBeNull();
    expect(headers.get('x-tenant')).toBe('safe');
  });

  it.each([
    [proxy, 'Authorization', undefined, 'provider'],
    [proxy, 'aUtHoRiZaTiOn', 'x-ApI-kEy', 'prompt'],
    [
      'https://gateway.execute-api.us-east-1.amazonaws.com/anthropic',
      'Authorization',
      'X-API-Key',
      'provider',
    ],
    [proxy, 'Authorization', 'x-api-key', 'provider'],
  ] as const)(
    'allows explicit proxy credentials at %s via %s / %s (%s)',
    async (apiBaseUrl, auth, key, scope) => {
      mockProcessEnv({
        ANTHROPIC_AUTH_TOKEN: 'anthropic-token',
        ANTHROPIC_CUSTOM_HEADERS:
          'Authorization: Bearer ambient-token\nX-API-Key: ambient-key\nX-Ambient-Secret: ambient-only',
      });
      const headers = {
        [auth]: 'Bearer proxy-token',
        ...(key && { [key]: 'proxy-key' }),
        'Anthropic-Version': 'wrong-version',
        'X-Tenant': 'safe',
      };
      const provider = createProvider(fable, {
        env: { ANTHROPIC_CUSTOM_HEADERS: scoped },
        config: { apiKey, apiBaseUrl, ...(scope === 'provider' && { headers }) },
      });
      const result = await provider.callApi(
        'hello',
        scope === 'prompt' ? prompt({ headers }) : undefined,
      );
      expect(result.output).toBe('ok');
      expect(sent().url).toBe(`${apiBaseUrl}/v1/messages`);
      const req = sent().headers;
      expect(req.get('authorization')).toBe('Bearer proxy-token');
      expect(req.get('x-api-key')).toBe(key ? 'proxy-key' : null);
      expect(req.get('anthropic-version')).toBe('2023-06-01');
      expect(req.get('x-tenant')).toBe('safe');
      expect(req.get('x-ambient-secret')).toBeNull();
      expect(req.get('x-scoped-secret')).toBeNull();
      expect(provider.anthropic.authToken).toBeNull();
    },
  );

  it.each([
    mantle,
    gov,
    'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic',
    'https://bedrock-runtime.us-east-1.api.aws/anthropic',
    'https://bedrock-runtime-fips.us-gov-west-1.amazonaws.com/anthropic',
    'https://bedrock-runtime.cn-north-1.amazonaws.com.cn/anthropic',
    'https://vpce-example.bedrock-runtime.us-east-1.vpce.amazonaws.com/anthropic',
    'https://BEDROCK-MANTLE.US-EAST-1.API.AWS.:443/anthropic',
  ])('protects native Bedrock headers at %s', async (apiBaseUrl) => {
    await createProvider(fable, { config: { apiKey, apiBaseUrl, headers: hostile } }).callApi(
      'hello',
    );
    expectNativeAuth(sent().headers);
  });
});
