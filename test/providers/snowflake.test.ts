import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearCache, disableCache, enableCache, getCache, isCacheEnabled } from '../../src/cache';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createTempDir, mockProcessEnv, PROXY_ENV_KEYS, removeTempDir } from '../util/utils';

const model = 'tenant/custom-model:stable';
const id = 'snowflake:' + model;
const pathSuffix = '/api/v2/cortex/inference:complete';
const choice = { message: { content: 'Cortex reply' }, finish_reason: 'stop' };
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
const fetchMock = vi.fn<typeof fetch>();

function expectRequest(baseUrl: string, token: string) {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0];
  const headers = new Headers(init?.headers);
  expect(url).toBe(baseUrl + pathSuffix);
  expect(init?.method).toBe('POST');
  expect(headers.get('authorization')).toBe('Bearer ' + token);
  expect(headers.get('content-type')).toBe('application/json');
  return headers;
}

function loadCortex(modelName = model) {
  return loadApiProvider('snowflake:' + modelName, {
    options: { config: { accountIdentifier: 'tenant', maxRetries: 0 } },
  });
}

beforeEach(() => {
  onTestFinished(
    mockProcessEnv(
      {
        SNOWFLAKE_API_KEY: 'process-token',
        PROMPTFOO_RETRY_5XX: 'true',
        PROMPTFOO_REQUEST_BACKOFF_MS: '1',
      },
      { clearPrefixes: ['SNOWFLAKE_', 'OPENAI_', ...PROXY_ENV_KEYS] },
    ),
  );
  onTestFinished(isCacheEnabled() ? enableCache : disableCache);
  enableCache();
  fetchMock.mockImplementation(async () => Response.json({ choices: [choice], usage }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fetchMock.mockReset();
  await clearCache();
});

describe('Snowflake Cortex configuration', () => {
  it('forwards generation options and credentials from the loader and redacts the serialized token', async () => {
    const provider = await loadApiProvider(id, {
      options: {
        id: 'customer-cortex',
        config: {
          accountIdentifier: 'org-account_123',
          apiKey: 'configured-token',
          temperature: 0.25,
          max_tokens: 27,
          headers: { 'X-Cortex-Test': 'configured-header' },
          passthrough: { top_k: 4 },
        },
      },
    });
    expect(provider.id()).toBe('customer-cortex');
    expect(String(provider)).toBe('[Snowflake Cortex Provider ' + model + ']');
    const serialized = JSON.stringify(provider);
    expect(JSON.parse(serialized)).toMatchObject({
      provider: 'snowflake',
      model,
      config: { temperature: 0.25 },
    });
    expect(serialized).not.toContain('configured-token');
    expect(await provider.callApi('Hello')).toMatchObject({
      output: 'Cortex reply',
      cached: false,
      finishReason: 'stop',
      tokenUsage: { prompt: 3, completion: 2, total: 5, numRequests: 1 },
    });
    const headers = expectRequest(
      'https://org-account_123.snowflakecomputing.com',
      'configured-token',
    );
    expect(headers.get('x-cortex-test')).toBe('configured-header');
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toMatchObject({
      model,
      messages: [{ role: 'user', content: 'Hello' }],
      temperature: 0.25,
      max_tokens: 27,
      top_k: 4,
    });
  });

  it('requires an account unless a base URL is configured', async () => {
    await expect(loadApiProvider(id)).rejects.toThrow('requires an account identifier');
    const [provider] = await loadApiProviders([
      {
        id,
        config: { apiBaseUrl: 'https://example.com/cortex', apiKey: 'explicit' },
        env: { SNOWFLAKE_API_KEY: 'provider-token' },
      },
    ]);
    expect(provider.id()).toBe(id);
    await provider.callApi('Hello');
    expectRequest('https://example.com/cortex', 'explicit');
  });

  it.each([undefined, 'provider-token'])(
    'combines suite templates with provider key %s',
    async (key) => {
      const [provider] = await loadApiProviders(
        [
          {
            id,
            config: { headers: { 'X-Suite': '{{ env.OPENAI_ORGANIZATION }}' } },
            env: key ? { SNOWFLAKE_API_KEY: key } : {},
          },
        ],
        {
          env: {
            SNOWFLAKE_ACCOUNT_IDENTIFIER: 'suite-account',
            SNOWFLAKE_API_KEY: 'suite-token',
            OPENAI_ORGANIZATION: 'suite-org',
          },
        },
      );
      await provider.callApi('Hello');
      const headers = expectRequest(
        'https://suite-account.snowflakecomputing.com',
        key ?? 'suite-token',
      );
      expect(headers.get('x-suite')).toBe('suite-org');
    },
  );

  it.each([undefined, 'caller-token'])(
    'overrides credential defaults in a provider file with caller key %s',
    async (key) => {
      const dir = createTempDir();
      onTestFinished(() => removeTempDir(dir));
      await writeFile(
        path.join(dir, 'provider.yaml'),
        'id: ' +
          id +
          '\nconfig:\n  accountIdentifier: file-account\nenv:\n  SNOWFLAKE_API_KEY: file-token\n',
      );
      const provider = await loadApiProvider('file://provider.yaml', {
        basePath: dir,
        env: { SNOWFLAKE_API_KEY: 'suite-token' },
        options: key ? { env: { SNOWFLAKE_API_KEY: key } } : undefined,
      });
      await provider.callApi('Hello');
      expectRequest('https://file-account.snowflakecomputing.com', key ?? 'suite-token');
    },
  );

  it.each([
    [false, 0],
    [false, 2],
    [true, 0],
    [true, 2],
  ] as const)(
    'with scheduler disabled=%s, spends a single retry budget of %i',
    async (disabled, maxRetries) => {
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', String(disabled));
      fetchMock.mockImplementation(async () =>
        Response.json({ error: 'temporarily unavailable' }, { status: 503 }),
      );
      const [provider] = await loadApiProviders([
        { id, config: { accountIdentifier: 'tenant', maxRetries } },
      ]);
      vi.useFakeTimers();
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      try {
        const pending = registry.execute(provider, () => provider.callApi('Hello'));
        await vi.runAllTimersAsync();
        expect((await pending).error).toContain('503');
        expect(fetchMock).toHaveBeenCalledTimes(maxRetries + 1);
      } finally {
        registry.dispose();
      }
    },
  );
});

describe('Snowflake cost estimates', () => {
  const reported = { ...usage, cost: 99 };
  const known = 'gpt-4.1';
  const long = 'gpt-6.1-sol';
  const custom = 'openai/gpt-4o';
  const rates = { cost: 0.005, inputCost: 0.001, outputCost: 0.002 };

  it.each([
    [known, {}, { ...usage, cost: 0 }, 0],
    [custom, {}, reported, 99],
    [known, {}, { prompt_tokens: 0, completion_tokens: 0 }, 0],
    [long, {}, { prompt_tokens: 272_000, completion_tokens: 1000 }, expect.closeTo(0.554, 10)],
    [long, {}, { prompt_tokens: 272_001, completion_tokens: 1000 }, expect.closeTo(1.103004, 10)],
    [known, { outputCost: 0 }, reported, expect.closeTo(0.000006, 12)],
    [custom, rates, reported, 0.007],
    [custom, { cost: 0 }, reported, 0],
    [custom, { cost: 0.003, outputCost: 0.002 }, reported, expect.closeTo(0.013, 12)],
    [custom, rates, { cost: 99 }, undefined],
    [custom, rates, { ...reported, prompt_tokens: -1 }, undefined],
    [known, rates, { ...reported, completion_tokens: '2' }, undefined],
    [known, rates, { ...reported, prompt_tokens: 1e308 }, undefined],
    [known, rates, { ...reported, completion_tokens: -1 }, undefined],
    [known, rates, { ...reported, completion_tokens: 1e308 }, undefined],
  ] as const)(
    'bills %s with prompt rates %j and reported usage %j',
    async (model, config, usage, cost) => {
      const provider = await loadCortex(model);
      fetchMock.mockResolvedValueOnce(Response.json({ choices: [choice], usage }));
      const result = await provider.callApi('Hello', {
        vars: {},
        prompt: { raw: 'Hello', label: 'hello', config },
      });
      expect(result.output).toBe('Cortex reply');
      expect(result.cost).toEqual(cost);
    },
  );

  it.each(['-1', '1e309', '"0.01"'])('discards an invalid reported charge %s', async (charge) => {
    disableCache();
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(
      new Response(`{"choices":[${JSON.stringify(choice)}],"usage":{"cost":${charge}}}`),
    );
    const result = await provider.callApi('Hello');
    expect(result.output).toBe('Cortex reply');
    expect(result.cost).toBeUndefined();
  });
});

describe('Snowflake Cortex responses', () => {
  const audio = { id: 'audio-1', data: 'UklGRg==', transcript: 'private audio' };
  const malformed = 'Malformed response data: expected choices[0].message';
  const calls = [{ id: 'search', type: 'function', function: { name: 'lookup', arguments: '{}' } }];

  it('preserves tool calls alongside accompanying text', async () => {
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(
      Response.json({ choices: [{ message: { tool_calls: calls, content: 'searching' } }] }),
    );
    expect((await provider.callApi('Hello')).output).toEqual(calls);
  });

  it.each([
    [{ refusal: 'Cannot comply' }, 'stop', 'Cannot comply'],
    [{ content: null }, 'content_filter', 'Content filtered by provider'],
  ] as const)('reports %j as a flagged refusal', async (message, finishReason, output) => {
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(
      Response.json({ choices: [{ message, finish_reason: finishReason }] }),
    );
    expect(await provider.callApi('Hello')).toMatchObject({
      output,
      finishReason,
      isRefusal: true,
      guardrails: { flagged: true },
    });
  });

  it('accepts alternate cache and reasoning counters without any token totals', async () => {
    const provider = await loadCortex();
    const usage = {
      cached_tokens: 32,
      cache_write_input_tokens: 4,
      output_tokens_details: { reasoning_tokens: 10 },
    };
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [choice], usage }));
    expect((await provider.callApi('Hello')).tokenUsage).toEqual({
      prompt: 0,
      completion: 0,
      numRequests: 1,
      completionDetails: { cacheReadInputTokens: 32, cacheCreationInputTokens: 4, reasoning: 10 },
    });
    expect((await provider.callApi('Hello')).tokenUsage).toEqual({ numRequests: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([-1, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, { private: 'diagnostic' }])(
    'discards malformed usage %j and retains valid counts',
    async (bad) => {
      const provider = await loadCortex();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          choices: [choice],
          usage: {
            total_tokens: bad,
            prompt_tokens: bad,
            completion_tokens: 2,
            cost: 'free',
            completion_tokens_details: {
              reasoning_tokens: 'private',
              accepted_prediction_tokens: 1,
            },
          },
        }),
      );
      const result = await provider.callApi('Hello');
      expect(result.output).toBe('Cortex reply');
      expect(result.tokenUsage).toEqual({
        numRequests: 1,
        prompt: 0,
        completion: 2,
        completionDetails: { acceptedPrediction: 1 },
      });
      expect(result.cost).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('diagnostic');
    },
  );

  it('ignores an adversarially nested cache count in an uncached request', async () => {
    disableCache();
    const nested = '['.repeat(5000) + '1' + ']'.repeat(5000);
    const body =
      '{"choices":[' +
      JSON.stringify(choice) +
      '],"usage":{"prompt_tokens_details":{"cached_tokens":' +
      nested +
      '}}}';
    fetchMock.mockResolvedValueOnce(new Response(body));
    const provider = await loadCortex();
    const result = await provider.callApi('Hello');
    expect(result.output).toBe('Cortex reply');
    expect(result.tokenUsage).toEqual({ numRequests: 1, prompt: 0, completion: 0 });
  });

  it.each([
    ['null body', null],
    ['missing choices', {}],
    ['empty choices', { choices: [] }],
    ['indexed object', { choices: { 0: choice } }],
    ['null first choice with valid second choice', { choices: [null, choice] }],
    ['unsupported audio-only message', { choices: [{ message: { content: null, audio } }] }],
    [
      'structured content',
      { choices: [{ message: { content: [{ type: 'text', text: 'hello' }] } }] },
    ],
    ['blank content', { choices: [{ message: { content: '    ' } }] }],
    ['numeric content', { choices: [{ message: { content: 42 } }] }],
    [
      'invalid function arguments',
      { choices: [{ message: { function_call: { name: 'lookup' } } }] },
    ],
    [
      'tool call missing ID',
      {
        choices: [{ message: { tool_calls: [{ type: 'function', function: calls[0].function }] } }],
      },
    ],
    ['unsafe error code', { message: 'private', code: 'private diagnostic' }],
  ] as const)('rejects %s without grading or exposing the payload', async (_label, data) => {
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(Response.json(data));
    expect(await provider.callApi('Hello')).toEqual({
      error: malformed,
      cached: false,
      latencyMs: expect.any(Number),
      tokenUsage: { numRequests: 1 },
    });
  });

  it.each([
    [
      { code: 390112, message: 'private diagnostic', request_id: 'private ID' },
      {
        error: 'API error: Snowflake provider returned error code 390112',
        metadata: { snowflakeErrorCode: '390112' },
      },
    ],
    [
      { choices: [{ message: { content: 'partial' }, finish_reason: 'error' }] },
      { error: 'API error: Snowflake provider returned a generation error', finishReason: 'error' },
    ],
  ])('evicts an unsuccessful HTTP 200 result %j before retrying', async (data, expected) => {
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(Response.json(data));
    expect(await provider.callApi('Hello')).toEqual({
      ...expected,
      cached: false,
      latencyMs: expect.any(Number),
      tokenUsage: { numRequests: 1 },
    });
    expect(await provider.callApi('Hello')).toMatchObject({
      cached: false,
      output: 'Cortex reply',
    });
    expect(await provider.callApi('Hello')).toMatchObject({ cached: true, output: 'Cortex reply' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('accounts for a malformed cached completion and evicts it before the next request', async () => {
    const provider = await loadApiProvider('snowflake:gpt-4o', {
      options: { config: { accountIdentifier: 'tenant', inputCost: 0.001, outputCost: 0.002 } },
    });
    fetchMock.mockResolvedValueOnce(
      Response.json({
        choices: [{ finish_reason: 'content_filter' }],
        usage: { ...usage, cost: 99 },
        private: 'diagnostic',
      }),
    );
    // Retain the first response to represent an entry written before message validation.
    vi.spyOn(getCache(), 'del').mockResolvedValueOnce(true);
    const first = await provider.callApi('Hello');
    expect(first).toMatchObject({ error: malformed, cached: false, latencyMs: expect.any(Number) });
    expect(await provider.callApi('Hello')).toEqual({
      error: malformed,
      cached: true,
      latencyMs: first.latencyMs,
      tokenUsage: { cached: 5, total: 5, numRequests: 0 },
      cost: 0.007,
      finishReason: 'content_filter',
    });
    expect(await provider.callApi('Hello')).toMatchObject({
      cached: false,
      output: 'Cortex reply',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports HTTP and transport failures', async () => {
    const provider = await loadCortex();
    fetchMock.mockResolvedValueOnce(
      Response.json('bad input', { status: 400, statusText: 'Bad Request' }),
    );
    expect((await provider.callApi('Hello')).error).toContain('400 Bad Request');
    fetchMock.mockRejectedValue(new Error('connection lost'));
    vi.useFakeTimers();
    const pending = provider.callApi('Hello');
    await vi.runAllTimersAsync();
    expect((await pending).error).toContain('connection lost');
  });
});

it.each([undefined, '', ' '])(
  'rejects missing Snowflake credentials (%s) without dispatch',
  async (key) => {
    vi.stubEnv('SNOWFLAKE_API_KEY', key);
    const provider = await loadCortex();
    await expect(provider.callApi('test')).rejects.toThrow('SNOWFLAKE_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it('refuses a blank explicit header without sending the ambient token', async () => {
  const provider = await loadApiProvider(id, {
    options: { config: { accountIdentifier: 'tenant', headers: { authorization: '  ' } } },
  });
  await expect(provider.callApi('test')).rejects.toThrow('Authorization header');
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  ['Authorization', ''],
  ['authorization', 'ambient'],
  ['', ''],
])('accepts %s or anonymous access through preflight and dispatch', async (header, key) => {
  const config = header ? { headers: { [header]: 'Bearer supplied' } } : { apiKeyRequired: false };
  const provider = await loadApiProvider(id, {
    options: {
      config: { accountIdentifier: 'tenant', ...config },
      env: { SNOWFLAKE_API_KEY: key },
    },
  });
  expect(checkProviderApiKeys([provider]).size).toBe(0);
  expect((await provider.callApi('test')).output).toBe('Cortex reply');
  expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe(
    header ? 'Bearer supplied' : null,
  );
});
