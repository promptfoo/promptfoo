import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { loadApiProvider } from '../../src/providers/index';
import { OpenRouterProvider } from '../../src/providers/openrouter';
import { scheduledCalls } from '../scheduler/scheduledCalls';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withCompletedCache } from './openai/shared';

import type { ProviderResponse } from '../../src/types/index';

const fetch = mockHttp('OPENROUTER_');
const request = () => fetch.mock.lastCall![0];
const model = 'google/gemini-2.5-pro';
const tokenCounts = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
const fn = { name: 'get_weather', arguments: '{"city":"London"}' };
const tool = { id: 'call_1', type: 'function', function: fn };
const completion = { choices: [{ message: { content: 'Complete' }, finish_reason: 'stop' }] };

function provider(config: Record<string, unknown> = {}, name = model) {
  return new OpenRouterProvider(name, { config });
}

function reply(body: unknown, init?: ResponseInit) {
  fetch.mockResolvedValueOnce(Response.json(body, init));
}

aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    OPENROUTER_API_KEY: 'router-key',
    CUSTOM_OPENROUTER_KEY: 'custom-key',
    OPENAI_API_KEY: 'unrelated-key',
    OPENAI_API_HOST: 'unrelated.example.test',
  }),
);

describe('OpenRouter requests', () => {
  it('uses the gateway host and key when the overrides are empty', async () => {
    reply(completion);
    await provider({ apiKeyEnvar: '', apiBaseUrl: '' }).callApi('Hello');
    expect(request().url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer router-key');
  });

  it('loads a routed model and bills its response through a custom gateway', async () => {
    const model = 'anthropic/claude-opus-4.7:extended';
    const apiBaseUrl = 'https://proxy.example.com/openrouter/v1///?api-version=2026-08-18';
    const routing = {
      route: 'fallback',
      transforms: ['strip-xml-tags'],
      models: [model, 'anthropic/claude-sonnet-4.6'],
      provider: { order: ['google', 'anthropic'] },
    };
    const instance = await loadApiProvider('openrouter:' + model, {
      options: { config: { apiBaseUrl, apiKeyEnvar: 'CUSTOM_OPENROUTER_KEY', ...routing } },
    });
    reply({ ...completion, usage: { ...tokenCounts, cost: 0.25 } });
    expect(await instance.callApi('Hello')).toMatchObject({
      output: 'Complete',
      finishReason: 'stop',
      tokenUsage: { prompt: 10, completion: 20, total: 30, numRequests: 1 },
      cost: 0.25,
    });
    expect(request().url).toBe(
      'https://proxy.example.com/openrouter/v1/chat/completions?api-version=2026-08-18',
    );
    expect(request().method).toBe('POST');
    expect(request().headers.get('authorization')).toBe('Bearer custom-key');
    expect(await request().json()).toMatchObject({ model, ...routing });
    expect(instance.id()).toBe('openrouter:' + model);
    expect(instance.config.apiBaseUrl).toBe(apiBaseUrl);
  });

  const env = {
    OPENROUTER_API_KEY: 'scoped-router-key',
    CUSTOM_OPENROUTER_KEY: 'scoped-custom-key',
    OPENAI_API_KEY: 'selected-openai-key',
  };

  it.each([
    [undefined, 'scoped-router-key'],
    ['CUSTOM_OPENROUTER_KEY', 'scoped-custom-key'],
    ['OPENAI_API_KEY', 'selected-openai-key'],
  ])('sends the scoped credential for %s', async (apiKeyEnvar, expected) => {
    reply(completion);
    const instance = await loadApiProvider('openrouter:' + model, {
      options: { config: { apiKeyEnvar, apiBaseUrl: 'https://proxy.example.com/v1/' }, env },
    });
    await instance.callApi('Hello');
    expect(request().url).toBe('https://proxy.example.com/v1/chat/completions');
    expect(request().headers.get('authorization')).toBe('Bearer ' + expected);
  });

  it('sends the inline key in preference to the selected key and redacts it in saved configuration', async () => {
    const config = { apiKey: 'inline-key', apiKeyEnvar: 'CUSTOM_OPENROUTER_KEY', temperature: 0.7 };
    const instance = new OpenRouterProvider(model, { config, env });
    reply(completion);
    await instance.callApi('Hello');
    expect(request().headers.get('authorization')).toBe('Bearer inline-key');
    const saved = JSON.stringify(instance);
    expect(saved).not.toContain('inline-key');
    expect(JSON.parse(saved)).toMatchObject({
      provider: 'openrouter',
      model,
      config: {
        apiKeyEnvar: 'CUSTOM_OPENROUTER_KEY',
        temperature: 0.7,
        apiBaseUrl: 'https://openrouter.ai/api/v1',
      },
    });
  });

  it.each([undefined, 'CUSTOM_OPENROUTER_KEY'])(
    'does not select an unrelated credential when %s is absent',
    (apiKeyEnvar) => {
      const key = apiKeyEnvar ?? 'OPENROUTER_API_KEY';
      mockProcessEnv({ [key]: undefined });
      const instance = new OpenRouterProvider(model, {
        config: { apiKeyEnvar },
        env: { ...env, [key]: undefined },
      });
      expect(instance.getApiKey()).toBeUndefined();
    },
  );
});

describe('OpenRouter completions', () => {
  const text = [{ type: 'text', text: 'Hello' }];
  const content = [
    ...text,
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
  ];
  const customTool = {
    id: 'call_custom',
    type: 'custom',
    custom: { name: 'shell', input: 'echo hello' },
  };
  const namedTool = { id: 'call_2', function: fn };
  const thinking = { content: 'Answer', reasoning: 'Checking' };
  const schema = {
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'answer', schema: { type: 'object' } },
    },
  };
  const json = '{"answer":42}';

  it.each([
    ['default thinking', thinking, {}, 'Thinking: Checking\n\nAnswer'],
    ['hidden thinking', thinking, { showThinking: false }, 'Answer'],
    ['empty thinking', { content: 'Answer', reasoning: '' }, {}, 'Answer'],
    ['thinking alone', { reasoning: 'Checking' }, {}, 'Checking'],
    ['hidden thinking alone', { reasoning: 'Checking' }, { showThinking: false }, ''],
    ['text in a content array', { content: text }, {}, text],
    ['mixed text and image', { content }, {}, content],
    [
      'legacy function with blank content',
      { content: '   ', reasoning: 'Checking', function_call: fn },
      { showThinking: false },
      fn,
    ],
    [
      'tool with blank content',
      { content: '   ', reasoning: 'Checking', tool_calls: [tool] },
      {},
      [tool],
    ],
    ['custom tool input', { tool_calls: [customTool] }, {}, [customTool]],
    [
      'tool without type',
      { content: null, tool_calls: [namedTool] },
      {},
      [{ ...namedTool, type: 'function' }],
    ],
    [
      'schema output with thinking',
      { content: json, reasoning: 'Checking' },
      schema,
      { answer: 42 },
    ],
    ['schema output', { content: json }, schema, { answer: 42 }],
    ['invalid JSON', { content: 'broken {' }, schema, 'broken {'],
    ['JSON without a schema', { content: json }, {}, json],
  ] as const)('returns %s', async (_name, message, config, output) => {
    reply({ choices: [{ message }] });
    expect((await provider(config).callApi('Hello')).output).toEqual(output);
  });

  it('shows thinking for non-Gemini models too', async () => {
    reply({ choices: [{ message: thinking }] });
    const response = await provider({}, 'anthropic/claude-opus-4.7').callApi('Hello');
    expect(response.output).toBe('Thinking: Checking\n\nAnswer');
  });

  it.each([true, false])(
    'prioritizes Qwen tool calls over concurrent text and reasoning (showThinking=%s)',
    async (showThinking) => {
      reply({ choices: [{ message: { ...thinking, tool_calls: [tool] } }] });
      const response = await provider(
        { showThinking },
        'qwen/qwen3-235b-a22b-thinking-2507',
      ).callApi('Hello');
      expect(response.output).toEqual([tool]);
    },
  );

  it.each([
    [{ refusal: 'Cannot comply' }, 'stop', 'Cannot comply'],
    [{ content: null }, 'content_filter', 'Content filtered by the model provider.'],
    [{ content, refusal: 'Stopped' }, 'content_filter', content],
  ] as const)(
    'flags refusals and preserves partial output (%j)',
    async (message, finishReason, output) => {
      reply({ choices: [{ message, finish_reason: finishReason }], usage: { cost: 0.03 } });
      expect(await provider().callApi('Hello')).toMatchObject({
        output,
        finishReason,
        isRefusal: true,
        guardrails: { flagged: true },
        cost: 0.03,
        metadata: { openrouter: { accountCharge: 0.03 } },
      });
    },
  );

  it.each([
    [undefined, 'wav', 1730000000],
    ['mp3', 'mp3', undefined],
  ] as const)(
    'normalizes audio-only messages (requested format %s)',
    async (requested, format, expiresAt) => {
      const audio = { id: 'audio-1', data: 'UklGRg==', transcript: 'Hello there' };
      reply({
        choices: [
          {
            message: { content: null, audio: { ...audio, expires_at: expiresAt } },
            finish_reason: 'stop',
          },
        ],
        usage: { cost: 0.03 },
      });
      const config = requested ? { audio: { voice: 'alloy', format: requested } } : {};
      const response = await provider(config, 'openai/gpt-4o-audio-preview').callApi('Hello');
      expect(response).toMatchObject({
        output: 'Hello there',
        finishReason: 'stop',
        cost: 0.03,
        metadata: { openrouter: { accountCharge: 0.03 } },
      });
      expect(response.audio).toEqual({ ...audio, expiresAt, format });
    },
  );
});

const missing = 'Malformed response data: expected choices[0].message';
const unusable = 'Malformed response data: unusable choices[0].message';
const diagnostic = 'PRIVATE_DIAGNOSTIC_' + 'x'.repeat(10_000);
function choiceError(code: string | number, message: string, metadata?: Record<string, string>) {
  return {
    choices: [
      {
        message: { content: 'partial output' },
        finish_reason: 'error',
        error: { code, message, metadata },
      },
    ],
  };
}

describe('malformed OpenRouter responses', () => {
  it.each([
    [null, 'Malformed response data: null'],
    [{}, missing],
    [{ choices: { 0: { message: { content: 'wrong shape' } } } }, missing],
    [{ choices: [null] }, missing],
    [{ choices: [{ message: null }] }, missing],
    [
      { choices: [{ message: {} }, { message: { content: 'must not bypass first choice' } }] },
      unusable,
    ],
  ] as const)('rejects malformed envelopes (%j)', async (body, error) => {
    reply(body);
    const result = await provider().callApi('Hello');
    expect(result).toMatchObject({ error, cached: false, tokenUsage: { numRequests: 1 } });
    expect(result.output).toBeUndefined();
  });

  it.each([
    'wrong shape',
    { content: 42 },
    { content: null },
    { content: null, audio: {} },
    { content: '' },
    { content: '   ' },
    { content: [] },
    { content: [{ type: 'text' }] },
    { content: { private: 'secret' }, reasoning: 'Checking' },
    { content: 'partial', function_call: { name: 42, arguments: '{}' } },
    { content: 'partial', function_call: { name: 'lookup' } },
    { content: 'partial', tool_calls: [tool, null] },
    { tool_calls: [{ type: 'function', function: fn }] },
    { tool_calls: [{ id: 'call_custom', type: 'custom', custom: { name: 'shell' } }] },
  ])('rejects an unusable message (%j)', async (message) => {
    reply({ choices: [{ message }] });
    const result = await provider().callApi('Hello');
    expect(result.error).toBe(unusable);
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage).toEqual({ numRequests: 1 });
  });

  it.each([
    ['empty choices', { choices: [], private: diagnostic }, missing, undefined],
    [
      'invalid structured part',
      { choices: [{ message: { content: [{ type: 'text', text: diagnostic }, null] } }] },
      unusable,
      undefined,
    ],
    [
      'error finish reason',
      { choices: [{ message: { content: 'partial' }, finish_reason: 'error' }] },
      'API error: OpenRouter provider returned a generation error',
      'error',
    ],
  ] as const)(
    'evicts %s and preserves accounting on the failed attempt',
    async (_name, body, error, finishReason) => {
      reply({ ...body, usage: { total_tokens: 5, prompt_tokens: 3, completion_tokens: 2 } });
      reply(completion);
      const instance = provider({ inputCost: 0.001, outputCost: 0.002 });
      const failed = await instance.callApi('Hello');
      expect(failed).toMatchObject({
        error,
        cached: false,
        cost: 0.007,
        tokenUsage: { total: 5, prompt: 3, completion: 2, numRequests: 1 },
      });
      expect(failed.output).toBeUndefined();
      expect(failed.finishReason).toBe(finishReason);
      expect(JSON.stringify(failed)).not.toContain('PRIVATE_DIAGNOSTIC');
      expect(await instance.callApi('Hello')).toMatchObject({
        output: 'Complete',
        cached: false,
      });
      expect(await instance.callApi('Hello')).toMatchObject({ output: 'Complete', cached: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('bounds malformed usage without discarding valid completion tokens', async () => {
    reply({
      ...completion,
      usage: {
        total_tokens: { private: 'must-not-appear' },
        prompt_tokens: -1,
        completion_tokens: 2,
        cost: 'free',
      },
    });
    const result = await provider().callApi('Hello');
    expect(result.output).toBe('Complete');
    expect(result.tokenUsage).toMatchObject({ completion: 2, numRequests: 1 });
    expect(result.cost).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('must-not-appear');
  });
});

describe('OpenRouter choice errors inside HTTP 200 responses', () => {
  const { invoke } = scheduledCalls();

  it.each([
    [429, { total: 10, prompt: 7, completion: 3, numRequests: 1 }, 0.013],
    [503, { total: 15, prompt: 10, completion: 5, numRequests: 2 }, 0.02],
  ] as const)(
    'honors Retry-After for a choice-level %i and bills the recovered response',
    async (code, tokenUsage, cost) => {
      const start = Date.now();
      let retriedAt = start;
      reply(
        {
          ...choiceError(code, 'private-diagnostic'),
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        },
        { headers: { 'retry-after': '12' } },
      );
      fetch.mockImplementationOnce(async () => {
        retriedAt = Date.now();
        return Response.json({
          ...completion,
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        });
      });
      const instance = provider({ maxRetries: 1, inputCost: 0.001, outputCost: 0.002 });
      const result = await invoke(instance, { cached: true });
      expect(result).toMatchObject({ output: 'Complete', tokenUsage });
      expect(result.cost).toBeCloseTo(cost, 8);
      expect(retriedAt - start).toBeGreaterThanOrEqual(12_000);
      expect(JSON.stringify(result)).not.toContain('private-diagnostic');
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('returns the classified rate limit and its charge when retries are disabled', async () => {
    const headers = { 'retry-after': '12' };
    reply(
      { ...choiceError('429', 'limited'), usage: { ...tokenCounts, cost: 0.0042 } },
      { headers },
    );
    expect(await invoke(provider({ maxRetries: 0 }))).toMatchObject({
      error: 'API error: limited',
      finishReason: 'error',
      tokenUsage: { total: 30, prompt: 10, completion: 20, numRequests: 1 },
      cost: 0.0042,
      metadata: { rateLimitKind: 'rate_limit', http: { status: 200, headers } },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [503, { provider_code: 'credit_balance_exhausted' }, 'quota', 1],
    [
      429,
      { provider_code: 'credit_balance_exhausted', error_type: 'provider_overloaded' },
      'quota',
      1,
    ],
    [503, { error_type: 'rate_limit_exceeded' }, 'rate_limit', 2],
  ] as const)(
    'uses gateway classification for %i with %j',
    async (code, metadata, kind, requests) => {
      fetch.mockImplementation(async () =>
        Response.json({ ...choiceError(code, 'upstream failure', metadata), usage: tokenCounts }),
      );
      const result = await invoke(provider({ maxRetries: 1 }));
      expect(fetch).toHaveBeenCalledTimes(requests);
      expect(result.error).toContain('upstream failure');
      expect(result.output).toBeUndefined();
      expect(result.metadata?.rateLimitKind).toBe(kind);
      expect(result.metadata?.retryableErrorKind).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ total: 30, numRequests: 1 });
    },
  );

  it.each([
    ['provider_unavailable', 500, 'transient_availability'],
    ['provider_overloaded', 429, 'transient_availability'],
    ['timeout', 500, 'transient_availability'],
    ['server', 500, 'transient_availability'],
    ['authentication', 503, undefined],
    ['payment_required', 503, undefined],
    ['invalid_request', 503, undefined],
    ['context_length_exceeded', 503, undefined],
    ['unmapped', 502, 'transient_availability'],
    ['unmapped', 400, undefined],
  ] as const)('classifies %s before falling back to code %i', async (type, code, expected) => {
    reply(choiceError(code, 'upstream failure', { error_type: type }));
    const result = await provider().callApi('Hello');
    expect(result.error).toContain('upstream failure');
    expect(result.metadata?.retryableErrorKind).toBe(expected);
    expect(result.metadata?.rateLimitKind).toBeUndefined();
  });
});

describe('OpenRouter billing', () => {
  async function charge(usage: unknown) {
    reply({ ...completion, usage });
    // A known model would yield a native OpenAI price if gateway accounting were bypassed.
    const result = await provider({}, 'gpt-4o').callApi('Hello');
    expect(result.output).toBe('Complete');
    return result;
  }

  it('preserves independent upstream and server-tool costs without adding them to the account charge', async () => {
    const result = await charge({
      cost: 0.0012,
      is_byok: false,
      cost_details: {
        upstream_inference_cost: 0.03,
        upstream_inference_prompt_cost: 0.0008,
        upstream_inference_completions_cost: 0.0004,
        server_tool_cost: 0.05,
      },
    });
    expect(result.cost).toBe(0.0012);
    expect(result.metadata?.openrouter).toEqual({
      accountCharge: 0.0012,
      isByok: false,
      reportedUpstreamInferenceCost: 0.03,
      reportedUpstreamPromptCost: 0.0008,
      reportedUpstreamCompletionCost: 0.0004,
      reportedServerToolCost: 0.05,
    });
  });

  it('leaves BYOK status unknown for the documented usage example without a flag', async () => {
    const result = await charge({
      prompt_tokens: 194,
      completion_tokens: 2,
      total_tokens: 196,
      cost: 0.95,
      cost_details: { upstream_inference_cost: 19 },
    });
    expect(result.cost).toBe(0.95);
    expect(result.metadata?.openrouter).toEqual({
      accountCharge: 0.95,
      reportedUpstreamInferenceCost: 19,
    });
  });

  it('keeps zero and partial upstream facts without estimating separately billed BYOK costs', async () => {
    const result = await charge({
      cost: 0,
      is_byok: true,
      cost_details: {
        upstream_inference_cost: 0,
        upstream_inference_prompt_cost: '0.1',
        upstream_inference_completions_cost: 0.2,
        server_tool_cost: 0,
      },
    });
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.openrouter).toEqual({
      accountCharge: 0,
      isByok: true,
      reportedUpstreamInferenceCost: 0,
      reportedUpstreamCompletionCost: 0.2,
      reportedServerToolCost: 0,
    });
  });

  it('drops invalid amounts independently of a valid BYOK flag', async () => {
    const result = await charge({
      cost: -1,
      is_byok: false,
      cost_details: {
        upstream_inference_cost: '0.02',
        upstream_inference_prompt_cost: -1,
        upstream_inference_completions_cost: null,
        server_tool_cost: true,
      },
    });
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.openrouter).toEqual({ isByok: false });
  });

  const reported = { ...tokenCounts, cost: 0.25 };
  const account = { accountCharge: 0.25 };

  it.each([
    [{}, { cost: 0, is_byok: 'true' }, 0, { accountCharge: 0 }],
    [{}, { cost: 0.25, is_byok: 1 }, 0.25, account],
    [{}, null, undefined, undefined],
    [{}, tokenCounts, undefined, undefined],
    [{}, { cost: null }, undefined, undefined],
    [{}, { ...tokenCounts, cost: '0.25' }, undefined, undefined],
    [{ inputCost: 0.01 }, reported, undefined, account],
    [{ inputCost: -1, outputCost: 1 }, reported, undefined, account],
    [{ cost: Infinity }, reported, undefined, account],
    [{ cost: 0.01 }, { total_tokens: 30, cost: 0.25 }, undefined, account],
  ] as const)(
    'bills a known model with rates %j and incomplete gateway facts %j',
    async (config, usage, cost, metadata) => {
      const instance = provider(config, 'gpt-4o');
      reply({ ...completion, usage });
      for (const cached of [false, true]) {
        const result = await instance.callApi('Hello');
        expect(result).toMatchObject({ output: 'Complete', cached });
        expect(result.cost).toBe(cost);
        expect(result.metadata?.openrouter).toEqual(metadata);
      }
    },
  );

  it.each([
    [true, { cost: 0.02 }, 0.6],
    [false, { cost: 0 }, 0],
    [true, { inputCost: 0.01, outputCost: 0.02 }, 0.5],
  ] as const)(
    'applies prompt rates to a cached response (BYOK=%s, rates %j)',
    async (byok, config, expected) => {
      const instance = provider({ cost: 1 }, 'vendor/custom-model');
      const prompt = { raw: 'Hello', label: 'test' };
      reply({ ...completion, usage: { ...reported, is_byok: byok } });
      const first = await instance.callApi('Hello', {
        vars: {},
        prompt: { ...prompt, config: { cost: 0.001 } },
      });
      expect(first).toMatchObject({ cached: false, cost: 0.03 });
      const result = await instance.callApi('Hello', { vars: {}, prompt: { ...prompt, config } });
      expect(result.cached).toBe(true);
      expect(result.cost).toBeCloseTo(expected, 8);
      expect(result.metadata?.openrouter).toEqual({ accountCharge: 0.25, isByok: byok });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  const image = [
    { type: 'text', text: 'Describe this fixture' },
    {
      type: 'image_url',
      image_url: {
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=',
      },
    },
  ];
  it.each([
    ['reported charge', false, {}, 0.25],
    ['unknown BYOK total', true, {}, undefined],
    ['manual BYOK estimate', true, { cost: 0.001 }, 0.03],
    ['explicit zero rate', true, { cost: 0 }, 0],
  ] as const)(
    'keeps the %s and billing metadata on image replay',
    async (_name, byok, config, cost) => {
      const messages = [{ role: 'user', content: image }];
      const prompt = JSON.stringify(messages);
      const instance = provider(config);
      reply({
        ...completion,
        usage: { ...reported, is_byok: byok, cost_details: { upstream_inference_cost: 0.02 } },
      });
      const original = await instance.callApi(prompt);
      expect(original.cached).toBe(false);
      const cached = await instance.callApi(prompt);
      expect(cached).toMatchObject({ cached: true, tokenUsage: { cached: 30, numRequests: 0 } });
      for (const result of [original, cached]) {
        expect(result.cost).toBe(cost);
        expect(result.metadata?.openrouter).toEqual({
          accountCharge: 0.25,
          isByok: byok,
          reportedUpstreamInferenceCost: 0.02,
        });
      }
      expect((await request().json()).messages).toEqual(messages);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('returns the top-level transport error before considering a choice error or billing', async () => {
    reply(
      {
        ...choiceError(503, 'unavailable'),
        error: { message: 'Invalid model' },
        usage: { cost: 0.25 },
      },
      { status: 400, statusText: 'Bad Request' },
    );
    const result = await provider().callApi('Hello');
    expect(result.error).toContain('400 Bad Request');
    expect(result.cost).toBeUndefined();
    expect(result.metadata?.openrouter).toBeUndefined();
  });
});

describe('tool-call normalization', () => {
  const createCall = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'call_weather',
    function: { name: 'get_weather', arguments: '{"location":"Paris"}' },
    ...fields,
  });

  async function callWithTools(toolCalls: unknown[], message = {}) {
    const provider = new OpenRouterProvider('google/gemini-2.5-pro', {
      config: {
        apiKey: 'test-key',
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: {
                type: 'object',
                properties: { location: { type: 'string' } },
                required: ['location'],
                additionalProperties: false,
              },
            },
          },
        ],
      },
    });
    fetch.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: null, tool_calls: toolCalls, ...message } }],
      }),
    );
    return {
      provider,
      response: await provider.callApi('Weather?', {
        bustCache: true,
        prompt: { raw: 'Weather?', label: 'Weather?' },
        vars: {},
      }),
    };
  }

  async function expectValidity(
    provider: OpenRouterProvider,
    providerResponse: ProviderResponse,
    valid: boolean,
  ) {
    const grades = [];
    for (const inverse of [false, true]) {
      grades.push(
        await runAssertion({
          provider,
          providerResponse,
          assertion: {
            type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
          },
          test: {},
        }),
      );
    }
    expect(grades.map(({ pass, score }) => ({ pass, score }))).toEqual([
      { pass: valid, score: valid ? 1 : 0 },
      { pass: !valid, score: valid ? 0 : 1 },
    ]);
    for (const grade of grades) {
      expect(grade.reason).not.toContain('PRIVATE_ARGUMENT');
    }
  }

  it.each(
    [undefined, 'function'].flatMap((type) => [
      { type, arguments: ' { "location" : "\\u0050aris" } ', valid: true },
      { type, arguments: '{"location":42,"private":"PRIVATE_ARGUMENT"}', valid: false },
      { type, arguments: 'PRIVATE_ARGUMENT:{', valid: false },
    ]),
  )('validates normalized calls and preserves argument bytes: %j', async (testCase) => {
    const call = createCall({
      ...(testCase.type === undefined ? {} : { type: testCase.type }),
      function: { name: 'get_weather', arguments: testCase.arguments },
    });
    const { provider, response } = await callWithTools([call]);
    expect(response.error).toBeUndefined();
    await expectValidity(provider, response, testCase.valid);
    expect(response.output).toEqual([{ ...call, type: 'function' }]);
    await expectValidity(provider, JSON.parse(JSON.stringify(response)), testCase.valid);
  });

  it('preserves call order, duplicate IDs, and native typed calls', async () => {
    const first = createCall({
      extra: 'retained',
      function: {
        name: 'get_weather',
        arguments: '{ "location": "Paris" }',
        extra: 'retained',
      },
    });
    const second = createCall({
      type: 'function',
      function: { name: 'get_weather', arguments: '{"location":"London"}' },
    });
    const { provider, response } = await callWithTools([first, second]);
    expect(response.output).toEqual([{ ...first, type: 'function' }, second]);
    await expectValidity(provider, response, true);
  });

  it.each([null, '', ' ', 'unsupported', 'function_call', 'custom'])(
    'rejects an explicit unsupported type without coercion: %j',
    async (type) => {
      const { response } = await callWithTools([createCall({ type })]);
      expect(response.error).toBe('Malformed response data: unusable choices[0].message');
      expect(response.output).toBeUndefined();
    },
  );

  it.each([
    null,
    { id: 'call_bad', function: null },
    { id: 'call_bad', function: { name: '', arguments: '{}' } },
    { id: 'call_bad', function: { name: 'get_weather', arguments: {} } },
    { function: { name: 'get_weather', arguments: '{}' } },
    { id: 'call_bad', custom: { name: 'shell', input: 'PRIVATE_ARGUMENT' } },
  ])('rejects malformed untyped calls without dropping array entries: %j', async (call) => {
    const { response } = await callWithTools([createCall({ type: 'function' }), call], {
      content: 'Do not use text to hide a malformed call.',
    });
    expect(response.error).toBe('Malformed response data: unusable choices[0].message');
    expect(response.error).not.toContain('PRIVATE_ARGUMENT');
    expect(response.output).toBeUndefined();
  });

  it.each([
    createCall({ function: { name: 'get_weather', arguments: '{"location":42}' } }),
    createCall({ type: 'custom', custom: { name: 'shell', input: 'PRIVATE_ARGUMENT' } }),
  ])('validates every call and preserves explicit custom calls: %j', async (second) => {
    const { provider, response } = await callWithTools([createCall(), second]);
    expect(response.error).toBeUndefined();
    expect(response.output).toEqual([
      { ...createCall(), type: 'function' },
      { ...second, type: second.type === undefined ? 'function' : second.type },
    ]);
    await expectValidity(provider, response, false);
  });

  it('keeps legacy function-call precedence', async () => {
    const legacy = { name: 'get_weather', arguments: '{ "location": "Rome" }' };
    const { response } = await callWithTools([createCall()], { function_call: legacy });
    expect(response.error).toBeUndefined();
    expect(response.output).toEqual(legacy);
  });

  it.each([
    { selected: '{"location":42}', alias: '{"location":"Paris"}', valid: true },
    { selected: '{"location":"Paris"}', alias: '{"location":42}', valid: false },
  ])('preserves existing direct-output legacy alias semantics: %j', async (testCase) => {
    for (const type of [undefined, 'function']) {
      const call = createCall({
        ...(type === undefined ? {} : { type }),
        function: {
          name: 'get_weather',
          arguments: testCase.selected,
          function_call: { name: 'get_weather', arguments: testCase.alias },
        },
      });
      const { provider, response } = await callWithTools([call]);
      expect(response.output).toEqual([{ ...call, type: 'function' }]);
      await expectValidity(provider, response, testCase.valid);
    }
  });
});
