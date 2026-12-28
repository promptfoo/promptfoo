import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions/index';
import { runEval } from '../../../src/evaluator';
import logger from '../../../src/logger';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { MCPClient } from '../../../src/providers/mcp/client';
import { createProviderRateLimitOptions } from '../../../src/scheduler/providerWrapper';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

import type { AzureChatResponsesOptions } from '../../../src/providers/azure/types';
import type { Assertion, CallApiContextParams, ProviderResponse } from '../../../src/types/index';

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

  it('includes the transport failure in the provider error', async () => {
    http.mockRejectedValueOnce(new Error('connection refused'));
    const result = await withFetchRetryContext(0, () => chat().callApi('hello'));
    expect(result.error).toContain('connection refused');
  });

  it('reports an invalid JSON response with its status and content', async () => {
    respond('invalid json');
    expect((await chat().callApi('hello')).error).toContain(
      'invalid JSON response (status 200): invalid json',
    );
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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('content_filter_error unavailable'));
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
  ['gpt-6.3-astra', undefined, '/openai/v1/chat/completions'],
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

describe('tool-call container validation with callbacks', () => {
  const modernArgs = '{ "value": 1 }\n';
  const legacyArgs = '{ "value": 2 }\n';
  const modernCall = {
    id: 'modern-call',
    type: 'function',
    function: { name: 'modern', arguments: modernArgs },
  };
  const legacyCall = { name: 'legacy', arguments: legacyArgs };

  const expectToolsVerdicts = async (
    target: AzureChatCompletionProvider,
    response: ProviderResponse,
    valid: boolean,
    assertionTransform?: string,
  ) => {
    for (const providerResponse of [response, JSON.parse(JSON.stringify(response))]) {
      for (const inverse of [false, true]) {
        const result = await runAssertion({
          prompt: 'Use the requested tools',
          provider: target,
          providerResponse,
          test: { vars: {} },
          assertion: {
            type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
            ...(assertionTransform ? { transform: assertionTransform } : {}),
          },
        });
        const pass = valid !== inverse;
        expect(result, result.reason).toMatchObject({ pass, score: pass ? 1 : 0 });
      }
    }
  };

  it.each([
    {
      name: 'singleton modern call',
      message: { tool_calls: modernCall },
      output: 'modern result',
      modernCount: 1,
      legacyCount: 0,
      valid: false,
    },
    {
      name: 'singleton modern call beside legacy',
      message: { tool_calls: modernCall, function_call: legacyCall },
      output: 'modern result\nlegacy result',
      modernCount: 1,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'malformed object beside legacy',
      message: { tool_calls: {}, function_call: legacyCall },
      output: '{}\nlegacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'string beside legacy',
      message: { tool_calls: 'malformed-modern', function_call: legacyCall },
      output: 'malformed-modern\nlegacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'zero beside legacy',
      message: { tool_calls: 0, function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'false beside legacy',
      message: { tool_calls: false, function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'empty string beside legacy',
      message: { tool_calls: '', function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: false,
    },
    {
      name: 'valid modern array',
      message: { tool_calls: [modernCall] },
      output: 'modern result',
      modernCount: 1,
      legacyCount: 0,
      valid: true,
    },
    {
      name: 'valid modern array beside legacy',
      message: { tool_calls: [modernCall], function_call: legacyCall },
      output: 'modern result\nlegacy result',
      modernCount: 1,
      legacyCount: 1,
      valid: true,
    },
    {
      name: 'legacy without a modern field',
      message: { function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: true,
    },
    {
      name: 'null modern field beside legacy',
      message: { tool_calls: null, function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: true,
    },
    {
      name: 'empty modern array beside legacy',
      message: { tool_calls: [], function_call: legacyCall },
      output: 'legacy result',
      modernCount: 0,
      legacyCount: 1,
      valid: true,
    },
    {
      name: 'empty modern array without calls',
      message: { tool_calls: [] },
      output: [],
      modernCount: 0,
      legacyCount: 0,
      valid: false,
    },
  ])('validates $name without changing execution', async (testCase) => {
    const modern = vi.fn().mockResolvedValue('modern result');
    const legacy = vi.fn().mockResolvedValue('legacy result');
    const target = new AzureChatCompletionProvider('test-deployment', {
      config: {
        apiKey: 'test-key',
        apiHost: 'test.azure.com',
        tools: ['modern', 'legacy'].map((name) => ({
          type: 'function',
          function: {
            name,
            parameters: {
              type: 'object',
              properties: { value: { type: 'number' } },
              required: ['value'],
              additionalProperties: false,
            },
          },
        })),
        functionToolCallbacks: { modern, legacy },
      },
    });
    reply(testCase.message);

    try {
      const response = await target.callApi('Use the requested tools');

      expect(response.error).toBeUndefined();
      expect(response.output).toEqual(testCase.output);
      expect(modern).toHaveBeenCalledTimes(testCase.modernCount);
      expect(legacy).toHaveBeenCalledTimes(testCase.legacyCount);
      expect(response.metadata?.toolCalls).toBeUndefined();
      if (testCase.modernCount) {
        expect(modern).toHaveBeenCalledWith(modernArgs, undefined);
        expect(response.metadata?.functionToolCalls?.[0]).toEqual(modernCall);
      }
      if (testCase.legacyCount) {
        expect(legacy).toHaveBeenCalledWith(legacyArgs, undefined);
        expect(response.metadata?.functionToolCalls).toContainEqual({
          type: 'function',
          function: legacyCall,
        });
      }
      await expectToolsVerdicts(target, response, testCase.valid);
    } finally {
      await target.cleanup();
    }
  });

  it.each([
    { name: 'valid assertion transform', site: 'assertion', valid: true, content: null },
    { name: 'invalid assertion transform', site: 'assertion', valid: false, content: null },
    { name: 'no transform', site: 'none', valid: false, content: null },
    { name: 'non-null text', site: 'none', valid: false, content: 'unchanged model text' },
  ])('preserves empty-call behavior with $name', async (testCase) => {
    const callback = vi.fn().mockResolvedValue('callback result');
    const target = new AzureChatCompletionProvider('test-deployment', {
      config: {
        apiKey: 'test-key',
        apiHost: 'test.azure.com',
        tools: [
          {
            type: 'function',
            function: {
              name: 'modern',
              parameters: {
                type: 'object',
                properties: { value: { type: 'number' } },
                required: ['value'],
              },
            },
          },
        ],
        functionToolCallbacks: { modern: callback },
      },
    });
    const transformedCalls = [
      {
        ...modernCall,
        function: {
          name: 'modern',
          arguments: testCase.valid ? modernArgs : '{"value":"invalid"}',
        },
      },
    ];
    const transform = JSON.stringify(transformedCalls);
    const assertionTransform = testCase.site === 'assertion' ? transform : undefined;
    reply({ content: testCase.content, tool_calls: [] });

    try {
      const response = await target.callApi('Use the requested tools');

      expect(response.error).toBeUndefined();
      expect(response.output).toEqual(testCase.content ?? []);
      expect(response.metadata).toBeUndefined();
      expect(callback).not.toHaveBeenCalled();
      await expectToolsVerdicts(target, response, testCase.valid, assertionTransform);
    } finally {
      await target.cleanup();
    }
  });

  it.each([
    { name: 'singleton modern MCP', modern: 'singleton', legacy: false, valid: false },
    { name: 'false modern field beside legacy MCP', modern: 'false', legacy: true, valid: false },
    { name: 'valid modern MCP array', modern: 'array', legacy: false, valid: true },
    { name: 'legacy MCP without a modern field', modern: 'absent', legacy: true, valid: true },
    { name: 'null modern field beside legacy MCP', modern: 'null', legacy: true, valid: true },
  ])('preserves compact execution evidence for $name', async (testCase) => {
    vi.spyOn(MCPClient.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(MCPClient.prototype, 'cleanup').mockResolvedValue(undefined);
    vi.spyOn(MCPClient.prototype, 'getAllTools').mockReturnValue([
      {
        name: 'list_resources',
        description: 'List available resources',
        inputSchema: { type: 'object' },
      },
    ]);
    const callTool = vi.spyOn(MCPClient.prototype, 'callTool').mockResolvedValue({
      content: 'private-mcp-output',
    });
    const callback = vi.fn().mockResolvedValue('ordinary callback result');
    const target = new AzureChatCompletionProvider('test-deployment', {
      config: {
        apiKey: 'test-key',
        apiHost: 'test.azure.com',
        mcp: { enabled: true, server: { command: 'mocked-mcp-command', args: [] } },
        functionToolCallbacks: { list_resources: callback },
      },
    });
    const call = {
      id: 'private-mcp-id',
      type: 'function',
      function: {
        name: 'list_resources',
        arguments: '{ "query": "private-mcp-input" }',
      },
    };
    const message: Record<string, unknown> = {};
    if (testCase.modern === 'singleton') {
      message.tool_calls = call;
    } else if (testCase.modern === 'array') {
      message.tool_calls = [call];
    } else if (testCase.modern === 'false') {
      message.tool_calls = false;
    } else if (testCase.modern === 'null') {
      message.tool_calls = null;
    }
    if (testCase.legacy) {
      message.function_call = call.function;
    }
    reply(message);

    try {
      const response = await target.callApi('Use the requested tools');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('MCP Tool Result (list_resources): private-mcp-output');
      expect(callTool).toHaveBeenCalledExactlyOnceWith('list_resources', {
        query: 'private-mcp-input',
      });
      expect(callback).not.toHaveBeenCalled();
      expect(response.metadata?.toolCalls).toEqual([
        { name: 'list_resources', is_error: false, output: null },
      ]);
      expect(response.metadata?.functionToolCalls).toEqual(testCase.valid ? [] : [null]);
      for (const privateValue of ['private-mcp-input', 'private-mcp-id', 'private-mcp-output']) {
        expect(JSON.stringify(response.metadata)).not.toContain(privateValue);
      }
      await expectToolsVerdicts(target, response, testCase.valid);
    } finally {
      await target.cleanup();
    }
  });
});
