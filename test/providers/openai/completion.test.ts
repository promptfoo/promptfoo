import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { OpenAiCompletionProvider } from '../../../src/providers/openai/completion';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { getOpenAiMissingApiKeyMessage, withCompletedCache, withoutCache } from './shared';
import { installTracerSpy } from './tracing';

import type { OpenAiCompletionOptions } from '../../../src/providers/openai/types';

const http = mockHttp('OPENAI_');
const sent = () => http.mock.lastCall![0];
const response = {
  choices: [{ text: 'Completed' }],
  usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
};
const gateway = 'https://gateway.example.test/v1';

function provider(config: OpenAiCompletionOptions = {}, model = 'ft:babbage-002:company::model') {
  return new OpenAiCompletionProvider(model, { config });
}

function reply(data: unknown = response, status = 200) {
  http.mockResolvedValueOnce(Response.json(data, { status }));
}

aroundEach(withoutCache);
beforeEach(() => mockProcessEnv({ OPENAI_API_KEY: 'completion-key' }));
afterEach(() => vi.restoreAllMocks());

describe('legacy Completions', () => {
  it('sends the prompt to the legacy endpoint and records the result and defaults in its span', async () => {
    const spans = installTracerSpy();
    reply();
    const result = await provider({ headers: { 'X-Trace': 'lookup' } }).callApi('Hello', {
      vars: {},
      prompt: { raw: 'Hello', label: 'hello' },
      testIdx: 7,
    });
    const { url, method, headers } = sent();
    expect(method).toBe('POST');
    expect(url).toBe('https://api.openai.com/v1/completions');
    expect(await sent().json()).toMatchObject({
      model: 'ft:babbage-002:company::model',
      prompt: 'Hello',
    });
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-openai-originator')).toBe('promptfoo');
    expect(headers.get('authorization')).toBe('Bearer completion-key');
    expect(headers.get('x-trace')).toBe('lookup');
    expect(result.output).toBe('Completed');
    expect(result.tokenUsage).toEqual({
      total: 1100,
      prompt: 1000,
      completion: 100,
      numRequests: 1,
    });
    expect(spans[0]).toMatchObject({
      name: 'text_completion ft:babbage-002:company::model',
      attributes: {
        'gen_ai.operation.name': 'text_completion',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'ft:babbage-002:company::model',
        'gen_ai.request.max_tokens': 1024,
        'gen_ai.request.temperature': 0,
        'gen_ai.request.top_p': 1,
        'gen_ai.request.stop_sequences': ['<|im_end|>', '<|endoftext|>'],
        'gen_ai.request.presence_penalty': 0,
        'gen_ai.request.frequency_penalty': 0,
        'gen_ai.usage.input_tokens': 1000,
        'gen_ai.usage.output_tokens': 100,
        'promptfoo.test.index': 7,
        'promptfoo.usage.total_tokens': 1100,
      },
    });
  });

  it('requests numeric logprobs when enabled', async () => {
    reply();
    await provider().callApi('Hello', undefined, { includeLogProbs: true });
    expect(await sent().json()).toHaveProperty('logprobs', 0);
  });

  it.each([undefined, false])(
    'omits logprobs when includeLogProbs is %s',
    async (includeLogProbs) => {
      reply();
      await provider().callApi('Hello', undefined, { includeLogProbs });
      expect(await sent().json()).not.toHaveProperty('logprobs');
    },
  );

  it('replays token log probabilities from the first choice', async () => {
    await withCompletedCache(async () => {
      reply({
        ...response,
        choices: [
          { text: 'Completed', logprobs: { token_logprobs: [-0.2, -0.3] } },
          { text: 'Other output', logprobs: { token_logprobs: [-5] } },
        ],
      });
      const target = provider();
      for (const cached of [false, true]) {
        expect(await target.callApi('Hello')).toMatchObject({
          output: 'Completed',
          logProbs: [-0.2, -0.3],
          cached,
        });
      }
      expect(http).toHaveBeenCalledOnce();
    });
  });

  it.each([undefined, null, {}, { token_logprobs: '-0.5' }])(
    'ignores missing or malformed token log probabilities: %j',
    async (logprobs) => {
      reply({ choices: [{ text: 'Completed', logprobs }] });
      const result = await provider().callApi('Hello');
      expect(result.output).toBe('Completed');
      expect(result.logProbs).toBeUndefined();
      expect(result.error).toBeUndefined();
    },
  );

  it.each([
    { mode: 'disabled', run: withoutCache, hits: [false] },
    { mode: 'enabled', run: withCompletedCache, hits: [false, true] },
  ])('rejects a nonfinite token probability with caching $mode', async ({ run, hits }) => {
    await run(async () => {
      // Response.json would already have converted the overflowing exponent to null.
      http.mockResolvedValueOnce(
        new Response(
          '{"choices":[{"text":"Completed","logprobs":{"token_logprobs":[-0.2,1e999]}}]}',
          { headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const target = provider();
      for (const cached of hits) {
        const result = await target.callApi('Hello');
        expect(result).toMatchObject({ output: 'Completed', cached });
        expect(result.logProbs).toBeUndefined();
        expect(result.error).toBeUndefined();
      }
      expect(http).toHaveBeenCalledOnce();
    });
  });

  it('skips the null probability of the first echoed token', async () => {
    reply({
      choices: [{ text: 'Hello Completed', logprobs: { token_logprobs: [null, -0.2, -0.3] } }],
    });
    const target = provider({ passthrough: { echo: true, logprobs: 0 } });
    expect((await target.callApi('Hello')).logProbs).toEqual([-0.2, -0.3]);
  });

  it('traces the effective passthrough settings, converting a string stop to a list for telemetry', async () => {
    const spans = installTracerSpy();
    const passthrough = {
      max_tokens: 120,
      temperature: 0.8,
      top_p: 0.6,
      stop: 'passthrough',
      presence_penalty: 0.7,
      frequency_penalty: 0.9,
      logprobs: 3,
    };
    reply();
    await provider({
      max_tokens: 50,
      temperature: 0.2,
      stop: ['configured'],
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      passthrough,
    }).callApi('Hello', undefined, { includeLogProbs: true });
    expect(await sent().json()).toMatchObject(passthrough);
    expect(spans[0].attributes).toMatchObject({
      'gen_ai.request.max_tokens': 120,
      'gen_ai.request.temperature': 0.8,
      'gen_ai.request.top_p': 0.6,
      'gen_ai.request.stop_sequences': ['passthrough'],
      'gen_ai.request.presence_penalty': 0.7,
      'gen_ai.request.frequency_penalty': 0.9,
    });
  });

  it('traces the stop and penalty settings resolved from the environment', async () => {
    mockProcessEnv({
      OPENAI_STOP: '["environment"]',
      OPENAI_PRESENCE_PENALTY: '0.35',
      OPENAI_FREQUENCY_PENALTY: '0.65',
    });
    const spans = installTracerSpy();
    reply();
    await provider({ stop: ['configured'] }).callApi('Hello');
    expect(await sent().json()).toMatchObject({
      stop: ['environment'],
      presence_penalty: 0.35,
      frequency_penalty: 0.65,
    });
    expect(spans[0].attributes).toMatchObject({
      'gen_ai.request.stop_sequences': ['environment'],
      'gen_ai.request.presence_penalty': 0.35,
      'gen_ai.request.frequency_penalty': 0.65,
    });
  });

  it('omits a mixed-type stop sequence from telemetry', async () => {
    const spans = installTracerSpy();
    const stop = ['valid', 123];
    reply();
    await provider({ passthrough: { stop } }).callApi('Hello');
    expect((await sent().json()).stop).toEqual(stop);
    expect(spans[0].attributes).not.toHaveProperty('gen_ai.request.stop_sequences');
  });

  it('replays a cached completion without charging or counting a new request', async () => {
    await withCompletedCache(async () => {
      reply();
      const target = provider();
      expect((await target.callApi('Hello')).cost).toBeCloseTo(0.00176, 10);
      const hit = await target.callApi('Hello');
      expect(hit).toMatchObject({ output: 'Completed', cached: true, cost: 0 });
      expect(hit.tokenUsage).toEqual({ total: 1100, cached: 1100 });
      expect(http).toHaveBeenCalledOnce();
    });
  });

  it('returns text without usage when the server omits the ledger', async () => {
    reply({ choices: [{ text: 'Completed' }] });
    const result = await provider().callApi('Hello');
    expect(result.output).toBe('Completed');
    expect(result.tokenUsage).toEqual({});
    expect(result.cost).toBeUndefined();
  });

  it.each([
    ['davinci-002', 'default', 0.006],
    ['gpt-3.5-turbo-instruct', 'default', 0.005],
    ['gpt-3.5-turbo-instruct-0914', 'default', 0.005],
    ['ft:babbage-002:company::model', 'default', 0.0048],
    ['ft:davinci-002:company::model', 'default', 0.036],
    ['ft:babbage-002:company::model', 'batch', 0.0025],
  ] as const)('bills %s at served %s rates', async (model, service_tier, cost) => {
    reply({
      ...response,
      service_tier,
      usage: {
        prompt_tokens: 2000,
        completion_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 500 },
      },
    });
    const apiBaseUrl = model.startsWith('ft:') ? 'https://api.openai.com/v1' : gateway;
    const result = await provider({ apiBaseUrl }, model).callApi('Hello');
    expect(sent().url).toBe(apiBaseUrl + '/completions');
    expect((await sent().json()).model).toBe(model);
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it.each([
    ['openai/babbage-002', 0.00044],
    ['vendor/babbage-002', undefined],
  ] as const)('uses the overridden model namespace when billing %s', async (model, cost) => {
    reply();
    const result = await provider(
      { apiBaseUrl: gateway, passthrough: { model } },
      'davinci-002',
    ).callApi('Hello');
    expect((await sent().json()).model).toBe(model);
    expect(result.output).toBe('Completed');
    if (cost === undefined) {
      expect(result.cost).toBeUndefined();
    } else {
      expect(result.cost).toBeCloseTo(cost, 10);
    }
  });

  const tiers = { service_tier: 'flex', passthrough: { service_tier: 'priority' } } as const;
  it('omits tiers for regional first-party requests and bills the fine-tuned model', async () => {
    const model = 'ft:davinci-002:company::model';
    reply();
    const result = await provider(
      { apiBaseUrl: 'https://eu.api.openai.com/v1', ...tiers },
      model,
    ).callApi('Hello', {
      vars: {},
      prompt: { raw: 'Hello', label: 'hello', config: { service_tier: 'fast' } },
    });
    expect(sent().url).toBe('https://eu.api.openai.com/v1/completions');
    const body = await sent().json();
    expect(body.model).toBe(model);
    expect(body).not.toHaveProperty('service_tier');
    expect(result.cost).toBeCloseTo(0.0132, 10);
  });

  it.each([
    [{ service_tier: 'fast' }, {}, 'fast', 0.00081],
    [tiers, {}, 'priority', 0.00081],
    [{ passthrough: { service_tier: 'priority' } }, { passthrough: {} }, undefined, 0.00045],
    [{ ...tiers, service_tier: 'default' }, { service_tier: 'flex' }, 'flex', 0.000225],
  ] as const)(
    'sends and bills the gateway tier from %j with prompt %j',
    async (config, override, tier, cost) => {
      reply();
      const result = await provider({ apiBaseUrl: gateway, ...config }, 'gpt-5-mini').callApi(
        'Hello',
        {
          vars: {},
          prompt: { raw: 'Hello', label: 'hello', config: override },
        },
      );
      expect((await sent().json()).service_tier).toBe(tier);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );
});

describe('Completion errors', () => {
  it('warns about an unknown model only at the default endpoint', () => {
    const warn = vi.spyOn(logger, 'warn');
    provider({ apiBaseUrl: gateway }, 'local-model');
    expect(warn).not.toHaveBeenCalled();
    provider({}, 'unknown-model');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown-model'));
  });

  it('rejects a Codex-only override before dispatch', async () => {
    const target = provider({ passthrough: { model: 'gpt-5.3-codex-spark' } });
    await expect(target.callApi('Hello')).rejects.toThrow(
      'only available through openai:codex-sdk',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it.each([undefined, 'CUSTOM_COMPLETION_KEY'])(
    'identifies the missing credential (%s)',
    async (apiKeyEnvar) => {
      const key = apiKeyEnvar ?? 'OPENAI_API_KEY';
      mockProcessEnv({ [key]: undefined });
      await expect(provider({ apiKeyEnvar }).callApi('Hello')).rejects.toThrow(
        getOpenAiMissingApiKeyMessage(key),
      );
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed OPENAI_STOP before dispatch', async () => {
    mockProcessEnv({ OPENAI_STOP: '{invalid' });
    await expect(provider().callApi('Hello')).rejects.toThrow(
      'OPENAI_STOP is not a valid JSON string',
    );
    expect(http).not.toHaveBeenCalled();
  });

  it('preserves the upstream diagnostic on an error response', async () => {
    reply({ error: { message: 'Context exhausted' } }, 400);
    const result = await provider().callApi('Hello');
    expect(result.error).toContain('Context exhausted');
    expect(result.error).not.toMatch(/Type:|Code:|undefined/);
    expect(result.output).toBeUndefined();
  });

  it('returns a failed fetch as a provider error', async () => {
    http.mockRejectedValueOnce(new Error('Offline'));
    expect((await provider({ maxRetries: 0 }).callApi('Hello')).error).toContain('Offline');
  });

  it.each([null, {}, { choices: [] }])('reports a missing choice cleanly (%j)', async (data) => {
    reply(data);
    const result = await provider().callApi('Hello');
    expect(result.error).toContain('Malformed response data');
    expect(result.error).not.toContain('TypeError');
  });
});

it.each(['before', 'during', 'late'])('cancels a legacy completion %s transport', async (stage) => {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('stop completion'));
  http.mockImplementationOnce(async (request) => {
    stop();
    expect(request.signal.aborted).toBe(true);
    if (stage === 'during') {
      throw controller.signal.reason;
    }
    return Response.json(response);
  });
  if (stage === 'before') {
    stop();
  }
  await expect(
    provider().callApi('prompt', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError', message: 'stop completion' });
  expect(http).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
});

it.each([
  ['length', 'length'],
  ['end_turn', 'stop'],
  ['stop', 'stop'],
  ['constructor', 'constructor'],
])('surfaces completion reason %s as %s', async (raw, expected) => {
  reply({ ...response, choices: [{ text: 'Completed', finish_reason: raw }] });
  expect(await provider().callApi('Hello')).toMatchObject({
    output: 'Completed',
    finishReason: expected,
  });
});
it('omits absent completion reasons', async () => {
  reply();
  expect(await provider().callApi('Hello')).not.toHaveProperty('finishReason');
});

it.each([
  { name: 'array', choices: [{ text: 'Completed', finish_reason: 'stop' }], expected: 'stop' },
  {
    name: 'object',
    choices: { 0: { text: 'Completed', finish_reason: 'stop' } },
    expected: undefined,
  },
  { name: 'non-string', choices: [{ text: 'Completed', finish_reason: 42 }], expected: undefined },
])('only reads completion metadata from a choices array ($name)', async ({ choices, expected }) => {
  await withCompletedCache(async () => {
    const client = provider({ apiBaseUrl: gateway });
    reply({ ...response, choices });
    for (const cached of [false, true]) {
      const result = await client.callApi('Hello');
      expect(result).toMatchObject({ output: 'Completed', cached, tokenUsage: { total: 1100 } });
      expect(result.finishReason).toBe(expected);
    }
    expect(http).toHaveBeenCalledOnce();
  });
});
