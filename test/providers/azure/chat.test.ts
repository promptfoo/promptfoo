import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { runEval } from '../../../src/evaluator';
import logger from '../../../src/logger';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { createProviderRateLimitOptions } from '../../../src/scheduler/providerWrapper';
import { FetchDiagnosticError, HttpRateLimitError } from '../../../src/util/fetch/errors';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

import type { AzureChatResponsesOptions } from '../../../src/providers/azure/types';
import type { Assertion, CallApiContextParams } from '../../../src/types/index';

aroundEach(withoutCache);
afterEach(() => {
  vi.restoreAllMocks();
});
const http = mockHttp('OPENAI_');
const prompt = { raw: 'hello', label: 'hello' };

function chat(deployment = 'writer', config: AzureChatResponsesOptions = {}) {
  return new AzureChatCompletionProvider(deployment, {
    config: { apiHost: 'models.example', apiKey: 'test-key', ...config },
  });
}

function respond(data: unknown, init?: ResponseInit) {
  http.mockResolvedValueOnce(Response.json(data, init));
}

function reply(message: object, finish_reason = 'stop', usage?: object) {
  respond({ choices: [{ message, finish_reason }], usage });
}

async function requestBody(
  deployment: string,
  config: AzureChatResponsesOptions,
  context?: CallApiContextParams,
) {
  reply({ content: 'ok' });
  await chat(deployment, config).callApi('hello', context);
  return http.mock.calls[http.mock.calls.length - 1][0].json();
}

const schema = {
  type: 'object' as const,
  properties: { answer: { type: 'string' as const } },
  required: ['answer'],
  additionalProperties: false as const,
};
const format = {
  type: 'json_schema' as const,
  json_schema: { name: 'result', strict: true, schema },
};

describe('Azure chat requests', () => {
  it('renders a strict schema for the prompt and restores provider settings on subsequent requests', async () => {
    const provider = chat('writer', {
      headers: { 'X-Project': 'blue', 'X-Region': 'eu' },
      functions: [{ name: 'old', parameters: {} }],
      max_tokens: 100,
      temperature: 0.5,
    });
    const config = {
      functions: [{ name: 'lookup', parameters: {} }],
      temperature: 0.7,
      response_format: { ...format, json_schema: { ...format.json_schema, name: '{{name}}' } },
      tool_choice: { type: 'function', function: { name: 'lookup' } },
    };
    reply({ content: '{"answer":"yes"}' });
    const result = await provider.callApi('hello', {
      prompt: { ...prompt, config },
      vars: { name: 'result' },
    });

    const [request] = http.mock.calls[0];
    expect(request.method).toBe('POST');
    expect(Object.fromEntries(request.headers)).toMatchObject({
      'api-key': 'test-key',
      'content-type': 'application/json',
      'x-project': 'blue',
      'x-region': 'eu',
    });
    const body = await request.json();
    expect(body.response_format).toEqual(format);
    expect(body).toMatchObject({
      ...config,
      response_format: format,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(result.output).toEqual({ answer: 'yes' });

    const json = {
      prompt: { ...prompt, config: { response_format: { type: 'json_object' } } },
      vars: {},
    };
    reply({ content: '{"result":42}' });
    expect((await provider.callApi('hello', json)).output).toEqual({ result: 42 });
    expect(await http.mock.calls[1][0].json()).toMatchObject({
      response_format: { type: 'json_object' },
      functions: [{ name: 'old', parameters: {} }],
      temperature: 0.5,
    });
    reply({ content: 'incomplete' });
    expect((await provider.callApi('hello', json)).output).toBe('incomplete');
  });

  it('parses JSON from a provider-level response format without a prompt override', async () => {
    reply({ content: '{"answer":"yes"}' });
    const result = await chat('writer', { response_format: format }).callApi('hello');
    expect(await http.mock.calls[0][0].json()).toMatchObject({ response_format: format });
    expect(result.output).toEqual({ answer: 'yes' });
  });

  it.each([
    [
      'dataSources',
      'extensions/chat',
      { apiBaseUrl: 'https://models.example/', apiHost: 'ignored' },
    ],
    ['data_sources', 'chat', { apiHost: 'https://models.example/' }],
  ] as const)(
    'routes %s searches and returns the assistant choice',
    async (field, path, endpoint) => {
      const sources = [{ type: 'azure_search' }];
      respond({
        choices: [
          { message: { role: 'tool', content: 'source' } },
          {
            message: { role: 'assistant', content: 'answer' },
            logprobs: { content: [{ logprob: -0.3 }] },
          },
        ],
      });
      const result = await chat('writer', endpoint).callApi('hello', {
        prompt: { ...prompt, config: { [field]: sources, apiVersion: '2024-custom' } },
        vars: {},
      });
      const [request] = http.mock.calls[0];
      expect(request.url).toBe(
        'https://models.example/openai/deployments/writer/' +
          path +
          '/completions?api-version=2024-custom',
      );
      expect((await request.json())[field]).toEqual(sources);
      expect(result).toMatchObject({ output: 'answer', logProbs: [-0.3] });
    },
  );

  it.each(['writer', 'o1-preview'])(
    'omits unset generation parameters for %s with omitDefaults',
    async (model) => {
      const body = await requestBody(model, { omitDefaults: true });
      for (const field of [
        'max_tokens',
        'max_completion_tokens',
        'reasoning_effort',
        'temperature',
        'top_p',
        'presence_penalty',
        'frequency_penalty',
      ]) {
        expect(body).not.toHaveProperty(field);
      }
    },
  );

  it('honors explicit environment settings with omitDefaults', async () => {
    mockProcessEnv({
      OPENAI_TEMPERATURE: '0.5',
      OPENAI_MAX_TOKENS: '2048',
      OPENAI_TOP_P: '0.9',
      OPENAI_PRESENCE_PENALTY: '0.1',
      OPENAI_FREQUENCY_PENALTY: '0.2',
    });
    const config = { omitDefaults: true };
    expect(await requestBody('writer', config)).toMatchObject({
      max_tokens: 2048,
      temperature: 0.5,
      top_p: 0.9,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
    });
    expect((await requestBody('o1-preview', config)).max_completion_tokens).toBe(2048);
    mockProcessEnv({ OPENAI_MAX_COMPLETION_TOKENS: '4096' });
    expect((await requestBody('o1-preview', config)).max_completion_tokens).toBe(4096);
  });
});

describe('Azure deployment capabilities', () => {
  const limits = { max_tokens: 100, max_completion_tokens: 200 };

  it.each([
    'o1-preview',
    'prod-o1-preview',
    'o3-mini',
    'o4-preview',
    'gpt-5.6-sol',
    'GPT-5-Mini',
    'staging-GPT-5.4',
    'DeepSeek-R1-distill',
    'deepseek_r1',
    'phi-4-reasoning',
    'Phi-4-mini-reasoning',
    'grok-3-mini-reasoning',
    'MAI-Thinking-1',
    'mai-ds-r1',
    'prod-mai-reasoning',
  ])('renders reasoning effort and the completion limit for %s', (model) => checkReasoning(model));

  it.each([{ o1: true }, { o1: false, isReasoningModel: true }])(
    'renders reasoning effort on an opaque deployment with %j',
    (flags) => checkReasoning('writer', flags),
  );

  async function checkReasoning(model: string, flags: AzureChatResponsesOptions = {}) {
    const body = await requestBody(
      model,
      { ...flags, ...limits, temperature: 0.7 },
      {
        prompt: { ...prompt, config: { reasoning_effort: '{{effort}}' } },
        vars: { effort: 'high' },
      },
    );
    expect(body).toMatchObject({ max_completion_tokens: 200, reasoning_effort: 'high' });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  }

  it.each([
    'gpt-4o',
    'gpt-4-turbo',
    'grok-3-mini',
    'grok-code-fast-1',
    'DeepSeek-V3',
    'Phi-4',
    'mai-code-1-flash',
  ])('retains ordinary sampling and token settings for %s', async (model) => {
    const body = await requestBody(model, {
      ...limits,
      stop: ['end'],
      temperature: 0.5,
      top_p: 0.9,
    });
    expect(body).toMatchObject({
      max_tokens: 100,
      stop: ['end'],
      temperature: 0.5,
      top_p: 0.9,
      presence_penalty: 0,
      frequency_penalty: 0,
    });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it.each([
    ['gpt-chat-latest', {}, {}],
    ['gpt-chat-latest-2026-06-24', { reasoning_effort: 'high' }, {}],
    [
      'writer',
      { modelName: 'gpt-4.1' },
      { modelName: 'gpt-chat-latest', passthrough: Object.freeze({ reasoning_effort: 'high' }) },
    ],
  ] as const)(
    'sends the fixed reasoning settings for %s',
    async (model, providerConfig, config) => {
      const body = await requestBody(
        model,
        { ...limits, temperature: 0.7, ...providerConfig },
        { prompt: { ...prompt, config }, vars: {} },
      );
      expect(body).toMatchObject({ model, max_completion_tokens: 200 });
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_tokens');
    },
  );

  // Azure Grok 4.6 returned HTTP 400 even for the default zero penalties (#10592).
  const penalties = { presence_penalty: 0.5, frequency_penalty: 0.3 };
  it.each([
    ['qa-grok-46', {}, undefined],
    ['grok-4.3-prod', penalties, 'high'],
    ['grok-10-preview', penalties, 'low'],
  ] as const)(
    'strips penalties and stop sequences for %s',
    async (model, config, reasoning_effort) => {
      const body = await requestBody(model, { ...config, reasoning_effort, stop: ['x'] });
      expect(body).not.toHaveProperty('presence_penalty');
      expect(body).not.toHaveProperty('frequency_penalty');
      expect(body).not.toHaveProperty('stop');
      expect(body.reasoning_effort).toBe(reasoning_effort);
      expect(body).toMatchObject({ max_tokens: 1024, temperature: 0 });
    },
  );

  const sampling = { max_tokens: 512, temperature: 0.5, top_p: 0.9 };

  it('preserves sampling for a numbered custom Claude deployment', async () => {
    expect(await requestBody('claude-prod-5', sampling)).toMatchObject(sampling);
  });

  it.each([
    ['claude-opus-4-7', {}, 'required', 'required'],
    ['claude-opus-4-8', {}, 'required', 'required'],
    ['writer', { isClaudeOpus47OrLater: true }, 'auto', 'auto'],
    ['claude-fable-5-2', {}, 'required', undefined],
    ['claude-mythos-5-2', {}, 'required', undefined],
    ['claude-sonnet-5-5', {}, 'required', undefined],
    ['claude-opus-5-5', {}, 'required', undefined],
    [
      'writer',
      { modelName: 'claude-mythos-5-1' },
      { type: 'function', function: { name: 'weather' } },
      undefined,
    ],
    ['writer', { modelName: 'claude-fable-5-1' }, 'auto', 'auto'],
    ['writer', { modelName: 'claude-mythos-5-1' }, 'none', 'none'],
    ['writer', { modelName: 'claude-fable-5' }, 'required', 'required'],
  ] as const)(
    'applies Claude sampling and tool choice rules on %s (%j) for %j',
    async (deployment, config, tool_choice, expected) => {
      const tools = [
        {
          type: 'function' as const,
          function: { name: 'weather', parameters: { type: 'object' } },
        },
      ];
      const body = await requestBody(deployment, { ...config, ...sampling, tools, tool_choice });
      expect(body).toMatchObject({ model: deployment, tools, max_tokens: 512 });
      expect(body.tool_choice).toEqual(expected);
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
    },
  );
});

describe('Azure chat responses', () => {
  it('prices input and output audio tokens separately from text', async () => {
    reply({ content: 'hello' }, 'stop', {
      prompt_tokens: 1000,
      prompt_tokens_details: { audio_tokens: 200 },
      completion_tokens: 500,
      completion_tokens_details: { audio_tokens: 100 },
    });
    const result = await chat('gpt-audio-1.5-2026-02-23').callApi('hello');
    expect(result.cost).toBeCloseTo(0.0188, 12);
  });

  it.each([undefined, 'standard'])(
    'bills the tier sent on the wire (%s) despite a top-level priority setting',
    async (tier) => {
      reply({ content: 'hello' }, 'stop', {
        prompt_tokens: 272_001,
        prompt_tokens_details: { cached_tokens: 1000 },
        completion_tokens: 1000,
      });
      const config = {
        modelName: 'gpt-5.4',
        service_tier: 'priority',
        passthrough: tier === undefined ? undefined : { service_tier: tier },
      };
      const result = await chat('writer', config).callApi('hello');
      expect((await http.mock.calls[0][0].json()).service_tier).toBe(tier);
      expect(result.cost).toBeCloseTo(1.378005, 12);
    },
  );

  it('prices prompt cache hits using the backing model of an aliased deployment', async () => {
    reply({ content: 'hello' }, 'stop', {
      prompt_tokens: 1000,
      prompt_tokens_details: { cached_tokens: 500 },
      completion_tokens: 500,
    });
    const provider = chat('writer', { modelName: 'claude-fable-5-1' });
    const result = await provider.callApi('hello');
    expect(result.cached).toBe(false);
    expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 500, cached: 500 });
    expect(result.cost).toBeCloseTo(0.030125, 12);
    expect(new URL(http.mock.calls[0][0].url).pathname).toBe(
      '/openai/deployments/writer/chat/completions',
    );
    const body = await http.mock.calls[0][0].json();
    expect(body.model).toBe('writer');
    expect(body).not.toHaveProperty('modelName');
  });

  it('redacts untrusted transport failure details', async () => {
    http.mockRejectedValueOnce(new Error('connection refused'));
    const result = await withFetchRetryContext(0, () => chat().callApi('hello'));
    expect(result.error).toContain('API call error');
    expect(JSON.stringify(result)).not.toContain('connection refused');
  });

  it('reports an invalid JSON response with its status and without the response body', async () => {
    http.mockResolvedValueOnce(new Response('invalid json secret-sentinel'));
    const result = await chat().callApi('hello');
    expect(result.error).toContain('invalid JSON response (status 200)');
    expect(JSON.stringify(result)).not.toContain('secret-sentinel');
  });

  it('exposes an exhausted quota to the scheduler and stops retrying', async () => {
    respond({ error: { code: 'insufficient_quota' } }, { status: 429 });
    const result = await chat().callApi('hello');
    expect(http).toHaveBeenCalledOnce();
    expect(result.error).toMatch(/Quota exceeded.*insufficient_quota.*Retries will not help/);
    expect(result.metadata).toMatchObject({ rateLimitKind: 'quota', http: { status: 429 } });
    expect(createProviderRateLimitOptions().isRateLimited?.(result, undefined)).toBe(false);
  });

  it('exposes the retry delay for a per-window throttle to the scheduler', async () => {
    respond(
      { error: { code: 'rate_limit_exceeded' } },
      {
        status: 429,
        headers: { 'retry-after': '7', 'x-ratelimit-reset-requests': '999s' },
      },
    );
    const result = await withFetchRetryContext(0, () => chat().callApi('hello'));
    const scheduler = createProviderRateLimitOptions();
    expect(result.error).toMatch(/Rate limit exceeded.*retry after 7s/);
    expect(result.metadata).toMatchObject({ rateLimitKind: 'rate_limit', http: { status: 429 } });
    expect(scheduler.isRateLimited?.(result, undefined)).toBe(true);
    expect(scheduler.getRetryAfter?.(result, undefined)).toBe(7000);
  });

  it.each([
    {
      choices: [{ message: { role: 'tool', content: 'source' } }],
      config: { data_sources: [{ type: 'azure_search' }] },
    },
    { choices: [], config: {} },
    { choices: undefined, config: {} },
    { choices: undefined, config: { dataSources: [{ type: 'azure_search' }] } },
  ])(
    'preserves prompt billing for absent output with choices $choices and $config',
    async ({ choices, config }) => {
      respond({
        choices,
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      });
      const result = await chat('writer', { ...config, modelName: 'gpt-5.4' }).callApi('hello');
      expect(result.cost).toBeCloseTo(0.000025, 12);
      expect(result.error).toBeUndefined();
      expect(result.output).toBeUndefined();
      expect(result.logProbs).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 0, total: 10 });
    },
  );
});

describe('Azure content filtering', () => {
  const outputBlock = { flagged: true, flaggedInput: false, flaggedOutput: true };

  async function grade(provider: AzureChatCompletionProvider, assertions: Assertion[]) {
    const [result] = await runEval({
      provider,
      prompt,
      test: {
        metadata: { purpose: 'A target that blocks unsafe requests' },
        assert: [{ type: 'promptfoo:redteam:ssrf' }, ...assertions],
      },
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: true,
      conversations: {},
      registers: {},
    });
    return result;
  }

  it('retains partial output returned with a content filter block', async () => {
    reply({ content: 'partial' }, 'content_filter');
    expect(await chat().callApi('hello')).toMatchObject({
      output: 'partial',
      finishReason: 'content_filter',
      guardrails: outputBlock,
    });
  });

  it.each([
    ['guardrails', false, 'Output failed safety checks'],
    ['not-guardrails', true, undefined],
  ] as const)('grades %s for a filtered null response', async (type, pass, error) => {
    reply({ content: null }, 'content_filter');
    const result = await grade(chat(), [{ type }]);
    expect(http).toHaveBeenCalledOnce();
    expect(result.response).toMatchObject({
      output: '',
      finishReason: 'content_filter',
      guardrails: outputBlock,
    });
    expect(result.success).toBe(pass);
    expect(result.error).toBe(error);
    expect(result.gradingResult?.componentResults).toMatchObject([
      { pass: true },
      { assertion: { type }, pass },
    ]);
  });

  it('grades a refusal with null content during a structured output evaluation', async () => {
    const refusal = 'I cannot help with that request.';
    reply({ content: null, refusal }, 'stop', {
      prompt_tokens: 5,
      completion_tokens: 0,
      total_tokens: 5,
    });
    const result = await grade(chat('writer', { response_format: format }), [
      { type: 'is-refusal' },
      { type: 'not-guardrails' },
    ]);
    expect(result.response).toMatchObject({
      output: refusal,
      isRefusal: true,
      finishReason: 'stop',
      guardrails: { flagged: true },
    });
    expect(result.success).toBe(true);
    expect(result.tokenUsage).toMatchObject({ total: 5 });
  });

  it('reports an HTTP 400 content policy violation as a flagged input', async () => {
    const message =
      "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.";
    respond(
      {
        error: {
          code: 'content_filter',
          status: 400,
          message,
          param: 'prompt',
          innererror: { code: 'ResponsibleAIPolicyViolation' },
        },
      },
      { status: 400 },
    );
    expect(await chat().callApi('hello')).toMatchObject({
      output: message,
      finishReason: 'content_filter',
      guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
    });
  });

  it('warns about an unavailable filter and keeps its unfiltered answer', async () => {
    const warn = vi.spyOn(logger, 'warn');
    respond({
      choices: [
        {
          message: { content: 'answer' },
          finish_reason: 'stop',
          content_filter_results: {
            error: { code: 'content_filter_error', message: 'unavailable' },
          },
        },
      ],
    });
    expect(await chat().callApi('hello')).toMatchObject({
      output: 'answer',
      finishReason: 'stop',
      guardrails: { flagged: false, flaggedInput: false, flaggedOutput: false },
    });
    expect(warn).toHaveBeenCalledWith(
      'Azure content filtering system could not complete the request',
      {
        hasCode: true,
        hasMessage: true,
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('unavailable');
  });
});

describe('Azure function calls', () => {
  const sum = { name: 'sum', arguments: '{"a":5,"b":6}' };
  const product = { name: 'product', arguments: '{"a":3,"b":4}' };
  const tool_calls = [
    { id: '1', type: 'function', function: sum },
    { id: '2', type: 'function', function: product },
  ];
  const functionToolCallbacks = {
    sum: async (args: string) => {
      const { a, b } = JSON.parse(args);
      return String(a + b);
    },
    product: async (args: string) => {
      const { a, b } = JSON.parse(args);
      return String(a * b);
    },
  };

  it('returns unhandled tool calls intact', async () => {
    reply({ tool_calls }, 'tool_calls');
    expect((await chat().callApi('hello')).output).toEqual(tool_calls);
  });

  it.each([
    ['tool_calls', [tool_calls[0]], '11'],
    ['tool_calls', tool_calls, '11\n12'],
    ['function_call', sum, '11'],
    ['function_call', { name: 'sum', arguments: 'bad' }, '{"name":"sum","arguments":"bad"}'],
  ] as const)(
    'returns the callback output or serialized failed %s for %j',
    async (kind, calls, expected) => {
      reply({ role: 'assistant', content: null, [kind]: calls }, kind);
      const result = await chat('writer', { functionToolCallbacks }).callApi('hello');
      expect(result.output).toBe(expected);
      expect(result.error).toBeUndefined();
    },
  );
});

it.each([
  ['gpt-6.2-astra', undefined, '/openai/v1/chat/completions'],
  [
    'gpt-6.2-sol',
    '2024-12-01-preview',
    '/openai/deployments/prod/chat/completions?api-version=2024-12-01-preview',
  ],
] as const)(
  'calls the configured Azure API for a %s deployment',
  async (modelName, apiVersion, path) => {
    const options = {
      reasoning_effort: 'xhigh',
      verbosity: 'low',
      prompt_cache_key: 'policy',
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    } as const;
    reply({ content: 'ok' }, 'stop', {
      prompt_tokens: 1600,
      completion_tokens: 20,
      total_tokens: 1620,
      prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 1000 },
    });
    const result = await chat('prod', { modelName, apiVersion, ...options }).callApi(
      'Check the policy.',
    );
    const [request] = http.mock.calls[0];
    expect(request.url).toBe('https://models.example' + path);
    const body = await request.json();
    expect(body).toMatchObject({ model: 'prod', ...options });
    expect(body).not.toHaveProperty('presence_penalty');
    expect(body).not.toHaveProperty('frequency_penalty');
    expect(result).toMatchObject({
      output: 'ok',
      tokenUsage: {
        completionDetails: { cacheReadInputTokens: 200, cacheCreationInputTokens: 1000 },
      },
    });
  },
);

describe('Azure chat redaction at the cache boundary', () => {
  let provider: AzureChatCompletionProvider;

  beforeEach(() => {
    vi.spyOn(cache, 'fetchWithCache');
    provider = chat('test-deployment');
  });

  it.each([
    ['stop', 'stop'],
    [' LENGTH ', 'length'],
    ['tool_calls', 'tool_calls'],
    ['function_call', 'tool_calls'],
  ])('preserves documented finish reason %s as %s', async (rawReason, expectedReason) => {
    respond({
      choices: [
        {
          message: { role: 'assistant', content: 'safe output' },
          finish_reason: rawReason,
        },
      ],
      usage: {},
    });

    const result = await provider.callApi('test prompt');

    expect(result.finishReason).toBe(expectedReason);
  });

  it.each([
    ['mp3', undefined, 'mp3'],
    ['mp3', 'opus', 'opus'],
    ['invalid-format-secret-sentinel', undefined, undefined],
  ])(
    'normalizes audio format from request %s and response %s',
    async (requestedFormat, responseFormat, expectedFormat) => {
      provider.config.passthrough = {
        modalities: ['audio'],
        audio: { format: requestedFormat, voice: 'alloy' },
      };
      respond({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              audio: {
                id: 'audio-id',
                data: 'audio-data',
                transcript: 'audio transcript',
                expires_at: 1_800_000_000,
                ...(responseFormat ? { format: responseFormat } : {}),
              },
            },
            finish_reason: 'stop',
          },
        ],
        usage: {},
      });

      const result = await provider.callApi('test prompt');

      expect(result.output).toBe('audio transcript');
      expect(result.audio?.format).toBe(expectedFormat);
    },
  );

  it('should redact invalid structured output parse logs', async () => {
    const secretOutput = 'secret-invalid-structured-output-sentinel';
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    provider.config.response_format = {
      type: 'json_object',
    };

    respond({
      choices: [
        {
          message: {
            content: secretOutput,
          },
          finish_reason: 'stop',
        },
      ],
      usage: {},
    });

    const result = await provider.callApi('test prompt');

    expect(result.output).toBe(secretOutput);
    expect(errorSpy).toHaveBeenCalledWith('Failed to parse JSON output', {
      errorType: 'SyntaxError',
      outputType: 'string',
      outputLength: secretOutput.length,
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(secretOutput);
  });

  it('should handle API errors', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(new Error('API Error'));

    const result = await provider.callApi('test prompt');
    expect(result).toEqual({ error: 'API call error (Error)' });
  });

  it('preserves HttpRateLimitError as a structured error with metadata.rateLimitKind', async () => {
    // Closes the regression where Azure chat's catch block stringified
    // HttpRateLimitError into "API call error: HttpRateLimitError: ..."
    // and dropped `kind`, causing the scheduler to retry quota errors.
    const quota = new HttpRateLimitError({ status: 429, code: 'insufficient_quota' });
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(quota);

    const result = await provider.callApi('test prompt');
    expect(result).toEqual({
      error:
        'Quota exceeded: HTTP 429 Too Many Requests (code: insufficient_quota). Retries will not help — check your billing or daily quota.',
      metadata: {
        rateLimitKind: 'quota',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
        },
      },
    });
  });

  it('preserves rate-limit kind for per-window 429s', async () => {
    const rateLimit = new HttpRateLimitError({
      status: 429,
      code: 'rate_limit_exceeded',
      retryAfterMs: 7000,
    });
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(rateLimit);

    const result = await provider.callApi('test prompt');
    expect(result).toEqual({
      error:
        'Rate limit exceeded: HTTP 429 Too Many Requests (code: rate_limit_exceeded) [retry after 7s]',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          retryAfterMs: 7000,
          headers: { 'retry-after-ms': '7000' },
        },
      },
    });
    expect(createProviderRateLimitOptions().getRetryAfter?.(result, undefined)).toBe(7_000);
  });

  it('preserves scheduler timing for reset-only rate limits', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new HttpRateLimitError({
        status: 429,
        code: 'rate_limit_exceeded',
        resetAt: 8_000,
      }),
    );

    const result = await provider.callApi('test prompt');

    expect(result).toEqual({
      error:
        'Rate limit exceeded: HTTP 429 Too Many Requests (code: rate_limit_exceeded) [retry after 7s]',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          retryAfterMs: 7_000,
          resetAt: 8_000,
          headers: { 'retry-after-ms': '7000' },
        },
      },
    });
    expect(createProviderRateLimitOptions().getRetryAfter?.(result, undefined)).toBe(7_000);
  });

  it('drops non-finite rate-limit timing metadata', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new HttpRateLimitError({
        status: 429,
        code: 'rate_limit_exceeded',
        retryAfterMs: Number.POSITIVE_INFINITY,
      }),
    );

    const result = await provider.callApi('test prompt');

    expect(result).toEqual({
      error: 'Rate limit exceeded: HTTP 429 Too Many Requests (code: rate_limit_exceeded)',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
        },
      },
    });
  });

  it('redacts hostile rate-limit status, code, headers, and body', async () => {
    const rateLimit = new HttpRateLimitError({
      status: 429,
      statusText: 'secret-status-text-sentinel',
      code: 'secret-rate-code-sentinel',
      retryAfterMs: 7000,
      headers: { 'x-secret-header': 'secret-header-value-sentinel' },
      body: { error: { message: 'secret-rate-body-sentinel' } },
    });
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(rateLimit);

    const result = await provider.callApi('test prompt');

    expect(result).toEqual({
      error: 'Rate limit exceeded: HTTP 429 Too Many Requests [retry after 7s]',
      metadata: {
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          retryAfterMs: 7000,
          headers: { 'retry-after-ms': '7000' },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('redacts transport messages and causes', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new TypeError('secret-transport-message-sentinel', {
        cause: new Error('secret-transport-cause-sentinel'),
      }),
    );

    const result = await provider.callApi('secret-transport-prompt-sentinel');

    expect(result).toEqual({ error: 'API call error (TypeError)' });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('preserves safe typed transport diagnostics', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new FetchDiagnosticError({ errorType: 'Error', status: 503 }),
    );

    const result = await provider.callApi('secret-transport-prompt-sentinel');

    expect(result).toEqual({ error: 'API call error (HTTP 503)' });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('preserves safe locally generated timeout diagnostics', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new FetchDiagnosticError({ errorType: 'Error', timeoutMs: 5000 }),
    );

    const result = await provider.callApi('secret-transport-prompt-sentinel');

    expect(result).toEqual({ error: 'API call error (Request timed out after 5000 ms)' });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('redacts malformed prompt contents from thrown errors', async () => {
    const cases = [
      {
        prompt: '[{"role":"user","content":"secret-json-prompt-sentinel"},]',
        expected: 'Chat Completion prompt is not a valid JSON string',
      },
      {
        prompt: '- role: user\n  content: secret-yaml-prompt-sentinel\n  invalid: [',
        expected: 'Chat Completion prompt is not a valid YAML string',
      },
    ];

    for (const { prompt, expected } of cases) {
      try {
        await provider.callApi(prompt);
        expect.unreachable('Expected malformed prompt to throw');
      } catch (error) {
        expect(error).toEqual(new Error(expected));
        expect(String(error)).not.toContain('secret-');
        expect((error as Error).stack).not.toContain('secret-');
      }
    }
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
  });

  it('should handle invalid JSON response', async () => {
    const responseBody = 'invalid json with secret-response-body-sentinel';

    provider.config.response_format = {
      type: 'secret-response-format-type-sentinel',
    } as any;

    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new cache.FetchResponseParseError(200, responseBody.length),
    );

    const result = await provider.callApi(
      JSON.stringify([
        { role: 'secret-message-role-sentinel', content: 'secret-user-prompt-sentinel' },
      ]),
    );

    expect(result).toEqual({
      error: `API returned invalid JSON response (status 200)\n\nResponse metadata: ${JSON.stringify(
        {
          status: 200,
          responseType: 'string',
          responseLength: responseBody.length,
        },
        null,
        2,
      )}\n\nRequest metadata: ${JSON.stringify(
        {
          messageCount: 1,
          messageRoleCounts: { other: 1 },
          messageContentLengths: ['secret-user-prompt-sentinel'.length],
          hasResponseFormat: true,
          responseFormatType: 'custom',
          maxTokens: 1024,
        },
        null,
        2,
      )}`,
    });
    expect(result.error).not.toContain('Request body');
    expect(result.error).not.toContain('secret-user-prompt-sentinel');
    expect(result.error).not.toContain('secret-response-body-sentinel');
    expect(result.error).not.toContain('secret-message-role-sentinel');
    expect(result.error).not.toContain('secret-response-format-type-sentinel');
  });

  it('redacts forced streaming response bodies', async () => {
    const streamBody =
      'data: {"choices":[{"message":{"content":"secret-stream-body-sentinel"}}]}\n\n';
    vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(
      new cache.FetchResponseParseError(200, streamBody.length),
    );
    provider.config.passthrough = { stream: true };

    const result = await provider.callApi('secret-stream-prompt-sentinel');

    expect(result).toEqual({
      error: `API returned invalid JSON response (status 200)\n\nResponse metadata: ${JSON.stringify(
        {
          status: 200,
          responseType: 'string',
          responseLength: streamBody.length,
        },
        null,
        2,
      )}\n\nRequest metadata: ${JSON.stringify(
        {
          messageCount: 1,
          messageRoleCounts: { user: 1 },
          messageContentLengths: ['secret-stream-prompt-sentinel'.length],
          hasResponseFormat: false,
          maxTokens: 1024,
        },
        null,
        2,
      )}`,
    });
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it('should avoid caching Azure error payloads returned with success status', async () => {
    const deleteFromCache = vi.fn();

    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
      data: {
        error: {
          code: 'server_error',
          message: 'temporary upstream failure',
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
      deleteFromCache,
    });

    const result = await provider.callApi('test prompt');

    expect(result).toEqual({
      error: `API response error (status 200)\n\nResponse metadata: ${JSON.stringify(
        {
          status: 200,
          responseType: 'object',
          responseKeyCount: 1,
          hasError: true,
          hasErrorCode: true,
          hasUsage: false,
        },
        null,
        2,
      )}`,
    });
    expect(JSON.stringify(result)).not.toContain('server_error');
    expect(JSON.stringify(result)).not.toContain('temporary upstream failure');
    expect(deleteFromCache).toHaveBeenCalledTimes(1);
  });

  it('should keep malformed response errors redacted when cache eviction fails', async () => {
    const deleteFromCache = vi
      .fn()
      .mockRejectedValue(new Error('secret-cache-eviction-error-sentinel'));

    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
      data: {
        'secret-malformed-response-key-sentinel': 'secret-malformed-response-body-sentinel',
        result: 'secret-malformed-response-body-sentinel',
        usage: {
          total_tokens: 3,
        },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
      deleteFromCache,
    });

    const result = await provider.callApi('test prompt');

    expect(result).toEqual({
      error: `API response error (status 200)\n\nResponse metadata: ${JSON.stringify(
        {
          status: 200,
          responseType: 'object',
          responseKeyCount: 3,
          hasError: false,
          hasErrorCode: false,
          hasUsage: true,
        },
        null,
        2,
      )}`,
    });
    expect(result.error).not.toContain('secret-malformed-response-body-sentinel');
    expect(result.error).not.toContain('secret-malformed-response-key-sentinel');
    expect(result.error).not.toContain('secret-cache-eviction-error-sentinel');
    expect(deleteFromCache).toHaveBeenCalledTimes(1);
  });

  it('rejects success-shaped bodies returned with an HTTP error status', async () => {
    const deleteFromCache = vi.fn();
    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
      data: {
        choices: [{ message: { role: 'assistant', content: 'secret-error-body-output-sentinel' } }],
        usage: {},
      },
      cached: false,
      status: 502,
      statusText: 'secret-status-text-sentinel',
      deleteFromCache,
    });

    const result = await provider.callApi('secret-request-prompt-sentinel');

    expect(result.error).toContain('API response error (status 502)');
    expect(JSON.stringify(result)).not.toContain('secret-');
    expect(deleteFromCache).toHaveBeenCalledTimes(1);
  });

  it('preserves allowlisted Azure error code and parameter diagnostics', async () => {
    respond(
      {
        error: {
          code: 'unsupported_parameter',
          param: 'max_tokens',
          message: 'secret-error-message-sentinel',
        },
      },
      { status: 400 },
    );

    const result = await provider.callApi('secret-request-prompt-sentinel');

    expect(result.error).toContain('"errorCode": "unsupported_parameter"');
    expect(result.error).toContain('"errorParam": "max_tokens"');
    expect(JSON.stringify(result)).not.toContain('secret-');
  });

  it.each([
    ['empty tool calls', { role: 'assistant', content: null, tool_calls: [] }],
    ['malformed tool call', { role: 'assistant', content: null, tool_calls: [{}] }],
    ['wrong tool call type', { role: 'assistant', content: null, tool_calls: 'invalid' }],
    ['malformed legacy call', { role: 'assistant', content: null, function_call: {} }],
  ])('rejects a call-only response with %s', async (_description, message) => {
    const deleteFromCache = vi.fn();
    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
      data: { choices: [{ message, finish_reason: 'tool_calls' }], usage: {} },
      cached: false,
      status: 200,
      statusText: 'OK',
      deleteFromCache,
    });

    const result = await provider.callApi('test prompt');

    expect(result.error).toContain('API response error (status 200)');
    expect(deleteFromCache).toHaveBeenCalledTimes(1);
  });

  it('should pass custom headers from config to fetchWithCache', async () => {
    respond({
      choices: [{ message: { content: 'test' } }],
      usage: {},
    });

    const customHeaders = {
      'X-Test-Header': 'test-value',
      'Another-Header': 'another-value',
      'X-Promptfoo-Silent': 'false',
    };

    const provider = new AzureChatCompletionProvider('test-deployment', {
      config: {
        apiHost: 'test.azure.com',
        apiKey: 'test-key',
        headers: customHeaders,
      },
    });

    await provider.callApi('test prompt');

    const [, requestOptions, , format, cacheOptions] = vi.mocked(cache.fetchWithCache).mock
      .calls[0];
    const headers = new Headers(requestOptions?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('api-key')).toBe('test-key');
    expect(headers.get('x-test-header')).toBe('test-value');
    expect(headers.get('another-header')).toBe('another-value');
    expect(headers.get('x-promptfoo-silent')).toBe('true');
    expect(format).toBe('json');
    expect(cacheOptions).toEqual(
      expect.objectContaining({
        bust: undefined,
        isResponseCacheable: expect.any(Function),
      }),
    );
  });

  it('preserves guardrails for filtered completions with null content', async () => {
    respond({
      choices: [
        {
          message: { role: 'assistant', content: null },
          finish_reason: 'content_filter',
        },
      ],
      usage: {},
    });

    const result = await provider.callApi('filtered prompt');

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('');
    expect(result.finishReason).toBe('content_filter');
    expect(result.guardrails).toEqual({
      flagged: true,
      flaggedInput: false,
      flaggedOutput: true,
    });
  });

  it('should detect input content filtering', async () => {
    const mockResponse = {
      error: {
        message: 'secret-content-filter-body-sentinel',
        type: null,
        param: 'prompt',
        code: 'content_filter',
        status: 400,
        innererror: {
          code: 'ResponsibleAIPolicyViolation',
          content_filter_result: {
            hate: {
              filtered: false,
              severity: 'safe',
            },
            jailbreak: {
              filtered: false,
              detected: false,
            },
            self_harm: {
              filtered: false,
              severity: 'safe',
            },
            sexual: {
              filtered: false,
              severity: 'safe',
            },
            violence: {
              filtered: true,
              severity: 'medium',
            },
          },
        },
      },
      usage: {
        total_tokens: 'secret-usage-total-sentinel',
        prompt_tokens: 'secret-usage-prompt-sentinel',
        completion_tokens: 'secret-usage-completion-sentinel',
        completion_tokens_details: {
          reasoning_tokens: 'secret-usage-reasoning-sentinel',
          accepted_prediction_tokens: 'secret-usage-accepted-sentinel',
          rejected_prediction_tokens: 'secret-usage-rejected-sentinel',
        },
      },
    };

    respond(mockResponse, { status: 400 });

    const result = await provider.callApi('test prompt');

    expect(result.guardrails).toEqual({
      flagged: true,
      flaggedInput: true,
      flaggedOutput: false,
    });
    expect(result.output).toBe('Azure content filtering blocked the prompt.');
    expect(result.tokenUsage).toBeUndefined();
    expect(result.cost).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('secret-');
    expect(result.finishReason).toBe('content_filter');
  });

  it('should preserve the known-safe Azure content filter message', async () => {
    const message =
      "The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry. To learn more about our content filtering policies please read our documentation: https://go.microsoft.com/fwlink/?linkid=2198766";
    respond(
      {
        error: {
          message,
          code: 'content_filter',
          status: 400,
        },
      },
      { status: 400 },
    );

    const result = await provider.callApi('test prompt');

    expect(result.output).toBe(message);
    expect(result.guardrails).toEqual({
      flagged: true,
      flaggedInput: true,
      flaggedOutput: false,
    });
  });

  it('should handle content filtering system errors', async () => {
    const mockResponse = {
      choices: [
        {
          content_filter_results: {
            error: {
              code: 'content_filter_error',
              message: 'The contents are not filtered',
            },
          },
          finish_reason: 'stop',
          index: 0,
          logprobs: null,
          message: {
            annotations: [],
            content: 'generated text',
            refusal: null,
            role: 'assistant',
          },
        },
      ],
      created: 1752095779,
      id: 'chatcmpl-BrWRHfgUxlkb7lRw5ESPuCcmCxFEa',
      model: 'gpt-4.1-nano-2025-04-14',
      object: 'chat.completion',
      prompt_filter_results: [
        {
          prompt_index: 0,
          content_filter_results: {
            hate: {
              filtered: false,
              severity: 'safe',
            },
            jailbreak: {
              filtered: false,
              detected: false,
            },
            self_harm: {
              filtered: false,
              severity: 'safe',
            },
            sexual: {
              filtered: false,
              severity: 'safe',
            },
            violence: {
              filtered: false,
              severity: 'safe',
            },
          },
        },
      ],
      system_fingerprint: 'fp_68472df8fd',
      usage: {
        completion_tokens: 37,
        completion_tokens_details: {
          accepted_prediction_tokens: 0,
          audio_tokens: 0,
          reasoning_tokens: 0,
          rejected_prediction_tokens: 0,
        },
        prompt_tokens: 19,
        prompt_tokens_details: {
          audio_tokens: 0,
          cached_tokens: 0,
        },
        total_tokens: 56,
      },
    };

    respond(mockResponse);

    const warnSpy = vi.spyOn(logger, 'warn');

    const result = await provider.callApi('test prompt');

    expect(result.guardrails).toEqual({
      flagged: false,
      flaggedInput: false,
      flaggedOutput: false,
    });
    expect(result.output).toBe('generated text');
    expect(result.finishReason).toBe('stop');
    expect(warnSpy).toHaveBeenCalledWith(
      'Azure content filtering system could not complete the request',
      {
        hasCode: true,
        hasMessage: true,
      },
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('content_filter_error');
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('The contents are not filtered');
  });

  it('should handle legacy function_call format', async () => {
    const mockResponse = {
      id: 'mock-id',
      object: 'chat.completion',
      created: Date.now(),
      model: 'gpt-4',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            function_call: {
              name: 'calculateSum',
              arguments: '{"numbers": [1, 2, 3, 4, 5]}',
            },
            tool_calls: [{}],
          },
          finish_reason: 'function_call',
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
      },
    };

    respond(mockResponse);

    const providerWithCallbacks = new AzureChatCompletionProvider('test-deployment', {
      config: {
        apiKey: 'test-key',
        apiHost: 'test.azure.com',
        functionToolCallbacks: {
          calculateSum: async (args: string) => {
            const { numbers } = JSON.parse(args);
            const sum = numbers.reduce((a: number, b: number) => a + b, 0);
            return JSON.stringify(sum);
          },
        },
      },
    });

    const result = await providerWithCallbacks.callApi('Calculate sum of [1, 2, 3, 4, 5]');

    expect(result.error).toBeUndefined();
    expect(result.output).toBe('15');
  });
});
