import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheNamespace } from '../../../../src/cache';
import cliState from '../../../../src/cliState';
import { loadApiProvider } from '../../../../src/providers';
import { OpenAiChatCompletionProvider } from '../../../../src/providers/openai/chat';
import { getOpenAiProviders } from '../../../../src/providers/openai/defaults';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';
import { wrapProviderWithRateLimiting } from '../../../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../../../src/scheduler/rateLimitRegistry';
import * as createHash from '../../../../src/util/createHash';
import { createChatCompletion, createResponseMessage } from '../../../factories/literalFixtures';
import { createDeferred, mockProcessEnv } from '../../../util/utils';
import { mockHttp } from '../../mockHttp';
import { holdRequest, withCompletedCache } from '../shared';

import type { OpenAiResponsesConfig } from '../../../../src/providers/openai/config';
import type { ProviderResponse } from '../../../../src/types/providers';

const http = mockHttp('OPENAI_');
const project = { 'OpenAI-Project': 'project-a' };
const gateway = 'https://gateway.example/v1';
const endpoint = 'https://api.openai.com/v1/responses';
const createJob = 'POST /responses';
const pollJob = 'GET /responses/job';
const cancelJob = 'POST /responses/job/cancel';
const pollReplacement = 'GET /responses/replacement';
const usage = { input_tokens: 1000, output_tokens: 1000, total_tokens: 2000 };
const fresh = {
  output: 'Answer',
  cost: 0.01,
  cached: false,
  tokenUsage: { prompt: 1000, completion: 1000, total: 2000, numRequests: 1 },
};
const cached = {
  output: 'Answer',
  cost: 0,
  cached: true,
  tokenUsage: { cached: 2000, total: 2000 },
};
const stopped = { name: 'AbortError', message: 'User stopped' };

function responses(config: OpenAiResponsesConfig = {}, model = 'gpt-4.1') {
  return new OpenAiResponsesProvider(model, { config });
}

function background(config: OpenAiResponsesConfig = {}) {
  return responses({ background: true, headers: project, ...config });
}

function context(config: Record<string, unknown>) {
  return { vars: {}, prompt: { raw: 'Question', label: 'question', config } };
}

function queued(id = 'job') {
  return { id, status: 'queued', output: [], usage: null };
}

function answer(id = 'job', text = 'Answer') {
  return { id, status: 'completed', output: [createResponseMessage(text)], usage };
}

function reply(body: unknown, status = 200) {
  http.mockResolvedValueOnce(Response.json(body, { status }));
}

function request() {
  return http.mock.lastCall![0];
}

function requests() {
  return http.mock.calls.map(
    ([{ method, url }]) => method + ' ' + url.replace(endpoint, '/responses'),
  );
}

function expectShared(results: ProviderResponse[]) {
  expect(results.find((r) => !r.cached)).toMatchObject(fresh);
  expect(results.find((r) => r.cached)).toMatchObject(cached);
}

aroundEach(withCompletedCache);
beforeEach(() =>
  mockProcessEnv({
    OPENAI_API_KEY: 'test-key',
    REQUEST_TIMEOUT_MS: undefined,
    PROMPTFOO_EVAL_TIMEOUT_MS: undefined,
    PROMPTFOO_RETRY_5XX: undefined,
  }),
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Responses requests through migrated OpenAI shorthand', () => {
  const chatEndpoint = 'https://api.openai.com/v1/chat/completions';
  const load = (config: Record<string, unknown> = {}, model = 'gpt-4.1') =>
    loadApiProvider(`openai:${model}`, { options: { config: { apiKey: 'test-key', ...config } } });

  function sentRequests() {
    return Promise.all(
      http.mock.calls.map(async ([req]) => ({
        url: req.url,
        body: await req.json(),
        authorization: req.headers.get('authorization'),
      })),
    );
  }

  beforeEach(() => {
    http.mockImplementation(async ({ url }) =>
      Response.json(
        url.endsWith('/responses') ? answer('job', 'responses') : createChatCompletion('chat'),
      ),
    );
  });

  it('selects text helpers for the effective endpoint in each scope', () => {
    const expectTextHelpers = (
      providers: ReturnType<typeof getOpenAiProviders>,
      providerClass: typeof OpenAiResponsesProvider | typeof OpenAiChatCompletionProvider,
    ) => {
      expect(providers.gradingProvider).toBeInstanceOf(providerClass);
      expect(providers.gradingJsonProvider).toBeInstanceOf(providerClass);
      expect(providers.suggestionsProvider).toBeInstanceOf(providerClass);
    };

    const gateway = { OPENAI_API_HOST: 'gateway.example.test' };
    cliState.withEnv(gateway, () => {
      expectTextHelpers(getOpenAiProviders(), OpenAiChatCompletionProvider);
      expectTextHelpers(
        getOpenAiProviders({ OPENAI_API_HOST: 'eu.api.openai.com' }),
        OpenAiResponsesProvider,
      );
    });
    expectTextHelpers(getOpenAiProviders(gateway), OpenAiChatCompletionProvider);
    expectTextHelpers(getOpenAiProviders(), OpenAiResponsesProvider);
  });

  it('bypasses the local cache when appending to a mutable conversation', async () => {
    const provider = await load({ passthrough: { conversation: 'conv_1' } });
    await provider.callApi('hello');
    await provider.callApi('hello');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ seed: 42 }, { previous_response_id: 'resp_1' }],
    [{ passthrough: { conversation: 'conv_1' } }, { seed: 42 }],
  ])('preserves requested history when Chat is selected for %j', async (config, overrides) => {
    const provider = await load(config);
    const context = { prompt: { raw: 'hello', label: 'test', config: overrides }, vars: {} };
    await expect(provider.callApi('hello', context)).rejects.toThrow('openai:responses:');
    expect(http).not.toHaveBeenCalled();
  });

  it('sends a YAML conversation, function tools, and a JSON schema to /responses', async () => {
    const schema = { type: 'object', properties: { result: { type: 'string' } } };
    const definition = { name: 'search', parameters: schema };
    const format = { name: 'answer', description: 'Search results', schema };
    const provider = await load({
      max_tokens: 256,
      tools: [{ type: 'function', function: definition }],
      tool_choice: { type: 'function', function: { name: 'search' } },
      response_format: { type: 'json_schema', json_schema: format },
    });
    reply(answer('job', '{"result":"done"}'));
    const result = await provider.callApi(`
- role: system
  content: Search this file
- role: user
  content:
    - type: file
      file: {file_id: file_1}
- role: assistant
  content: Searching
  tool_calls:
    - id: call_1
      type: function
      function: {name: search, arguments: '{}'}
- role: tool
  tool_call_id: call_1
  content: done`);
    expect(result.output).toEqual({ result: 'done' });
    const [{ url, body }] = await sentRequests();
    expect(url).toBe(endpoint);
    expect(body).toEqual({
      model: 'gpt-4.1',
      store: false,
      temperature: 0,
      max_output_tokens: 256,
      input: [
        { role: 'system', content: 'Search this file' },
        { role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] },
        { role: 'assistant', content: 'Searching' },
        { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
      tools: [{ type: 'function', ...definition, strict: false }],
      tool_choice: { type: 'function', name: 'search' },
      text: { format: { type: 'json_schema', ...format, strict: false } },
    });
  });

  it.each([
    [{}, 512],
    [{ passthrough: {} }, 256],
    [{ max_tokens: 128 }, 128],
    [{ max_output_tokens: 64, max_tokens: 128 }, 64],
    [{ passthrough: { max_completion_tokens: 128 } }, 128],
    [{ passthrough: { max_tokens: null } }, undefined],
  ])('resolves prompt and provider token limits for %j', async (config, expected) => {
    const provider = new OpenAiResponsesProvider('gpt-5.5', {
      preserveChatDefaults: true,
      config: { max_completion_tokens: 256, passthrough: { max_completion_tokens: 512 } },
    });
    const { body } = await provider.getOpenAiBody('test', {
      vars: {},
      prompt: { raw: 'test', label: 'test', config },
    });
    expect(body.max_output_tokens).toBe(expected);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it.each([
    [{ store: true }, true],
    [{ passthrough: { store: true } }, true],
    [{ store: false, passthrough: { store: true } }, false],
    [{ previous_response_id: 'resp_1' }, undefined],
    [{ passthrough: { conversation: 'conv_1' } }, undefined],
    [{ background: true }, undefined],
    [{ background: true, store: false }, false],
  ])('respects storage settings and stateful requests for %j', async (config, expected) => {
    const provider = new OpenAiResponsesProvider('gpt-4.1', { preserveChatDefaults: true, config });
    const { body } = await provider.getOpenAiBody('test');
    expect(body.store).toBe(expected);
  });

  it('flattens custom tool definitions, selections and history while preserving call IDs', async () => {
    const tool = { type: 'custom', custom: { name: 'translate' } };
    const prompt = JSON.stringify([
      {
        role: 'assistant',
        tool_calls: [{ ...tool, id: 'call_1', custom: { name: 'translate', input: 'hi' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'hola' },
    ]);
    const provider = new OpenAiResponsesProvider('gpt-5.5', {
      preserveChatDefaults: true,
      config: { passthrough: { tools: [tool], tool_choice: tool } },
    });
    const { body } = await provider.getOpenAiBody(prompt);
    expect(body.tools).toEqual([{ type: 'custom', name: 'translate' }]);
    expect(body.tool_choice).toEqual({ type: 'custom', name: 'translate' });
    expect(body.input).toEqual([
      { type: 'custom_tool_call', call_id: 'call_1', name: 'translate', input: 'hi' },
      { type: 'custom_tool_call_output', call_id: 'call_1', output: 'hola' },
    ]);
  });

  it.each(['config', 'passthrough'])('translates Chat allowed tools in %s', async (source) => {
    const tools = [
      { type: 'function', function: { name: 'search' } },
      { type: 'custom', custom: { name: 'translate' } },
    ];
    const selection = {
      tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools } },
    };
    const provider = await load(
      {
        tools,
        ...(source === 'config' ? selection : { passthrough: selection }),
      },
      'gpt-5.5',
    );
    await provider.callApi('test');
    const [{ url, body }] = await sentRequests();
    expect(url).toBe(endpoint);
    expect(body.tool_choice).toEqual({
      type: 'allowed_tools',
      mode: 'required',
      tools: [
        { type: 'function', name: 'search' },
        { type: 'custom', name: 'translate' },
      ],
    });
  });

  it.each([
    [{}, { role: 'user', name: 'tester', content: 'hello' }],
    [{ stop: ['END'] }, { role: 'user', content: 'hello' }],
    [{ max_tokens: 5 }, { role: 'user', content: 'hello' }],
  ])('dispatches only the prompt requiring Chat to Chat (%j, %j)', async (config, message) => {
    const provider = await load({ temperature: 0.3, max_output_tokens: 345 });
    const prompt = JSON.stringify([message]);
    const response = await provider.callApi(
      prompt,
      {
        vars: {},
        prompt: { raw: prompt, label: 'chat', config },
      },
      { includeLogProbs: true },
    );
    expect(response.output).toBe('chat');
    expect((await provider.callApi('hello')).output).toBe('responses');
    const calls = await sentRequests();
    expect(calls.map(({ url }) => url)).toEqual([chatEndpoint, endpoint]);
    expect(calls[0].body).toMatchObject({
      model: 'gpt-4.1',
      messages: [message],
      max_tokens: 345,
      temperature: 0.3,
      logprobs: true,
      ...config,
    });
  });

  it('preserves the reasoning budget when provider settings or messages select Chat', async () => {
    const options = { max_output_tokens: 345, reasoning: { effort: 'low' } };
    const seeded = await load({ ...options, seed: 42 }, 'gpt-5.5');
    const provider = await load(options, 'gpt-5.5');
    const config = { max_tokens: 64, reasoning_effort: '{{ effort }}' };
    const context = { vars: { effort: 'high' }, prompt: { raw: 'hello', label: 'hello', config } };

    await seeded.callApi('hello');
    await provider.callApi('[{"role":"user","name":"tester","content":"hello"}]', context);
    await provider.callApi('hello', context);
    expect(await sentRequests()).toMatchObject([
      { url: chatEndpoint, body: { max_completion_tokens: 345, reasoning_effort: 'low' } },
      { url: chatEndpoint, body: { max_completion_tokens: 64, reasoning_effort: 'high' } },
      { url: endpoint, body: { max_output_tokens: 64, reasoning: { effort: 'high' } } },
    ]);
  });

  it('uses Chat for short requested limits and Responses once the limit reaches 16', async () => {
    vi.stubEnv('OPENAI_MAX_TOKENS', '1');
    const provider = await load();
    await provider.callApi('test');
    for (const limit of [15, 16]) {
      await provider.callApi('test', {
        vars: {},
        prompt: { raw: 'test', label: 'test', config: { max_output_tokens: limit } },
      });
    }
    expect(await sentRequests()).toMatchObject([
      { url: chatEndpoint, body: { max_tokens: 1 } },
      { url: chatEndpoint, body: { max_tokens: 15 } },
      { url: endpoint, body: { max_output_tokens: 16 } },
    ]);
  });

  it('routes preloaded shorthand using each concurrent evaluation environment', async () => {
    const provider = await load();
    const call = () => provider.callApi('test');
    const results = await Promise.all([
      cliState.withEnv({ OPENAI_BASE_URL: 'https://gateway.example/v1' }, call),
      cliState.withEnv({ OPENAI_PRESENCE_PENALTY: '0.3' }, call),
      cliState.withEnv({ OPENAI_API_HOST: 'eu.api.openai.com' }, call),
    ]);
    expect(results.map(({ output }) => output)).toEqual(['chat', 'chat', 'responses']);
    expect(
      Object.fromEntries((await sentRequests()).map(({ url, body }) => [url, body])),
    ).toMatchObject({
      'https://gateway.example/v1/chat/completions': { model: 'gpt-4.1' },
      'https://api.openai.com/v1/chat/completions': { presence_penalty: 0.3 },
      'https://eu.api.openai.com/v1/responses': { input: 'test' },
    });
  });

  it('uses updated provider credentials and options on later Chat calls', async () => {
    const provider = await load();
    provider.config = { apiKey: 'first-key', stop: 'END' };
    await provider.callApi('test');
    provider.config.stop = 'DONE';
    await provider.callApi('test');
    provider.config = { apiKey: 'second-key', stop: 'FIN' };
    await provider.callApi('test');
    expect(await sentRequests()).toMatchObject([
      { url: chatEndpoint, authorization: 'Bearer first-key', body: { stop: 'END' } },
      { url: chatEndpoint, authorization: 'Bearer first-key', body: { stop: 'DONE' } },
      { url: chatEndpoint, authorization: 'Bearer second-key', body: { stop: 'FIN' } },
    ]);
  });

  it('rejects a malformed Chat tool call before sending the request', async () => {
    const provider = new OpenAiResponsesProvider('gpt-4.1', { preserveChatDefaults: true });
    await expect(
      provider.getOpenAiBody('[{"role":"assistant","tool_calls":[null]}]'),
    ).rejects.toThrow('Expected a tool call with an id.');
  });
});

describe('Responses requests', () => {
  it.each([
    ['o4-mini-deep-research', { apiBaseUrl: gateway, tools: [{ type: 'web_search_preview' }] }],
    ['gpt-5-pro', { apiBaseUrl: gateway }],
    ['gpt-5.5-pro', {}],
  ] satisfies [string, OpenAiResponsesConfig][])(
    'aborts %s after ten minutes',
    async (model, config) => {
      vi.useFakeTimers();
      const held = holdRequest(http);
      const pending = responses({ ...config, maxRetries: 0 }, model).callApi('Question');
      const signal = await held.started;
      await vi.advanceTimersByTimeAsync(599_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect((await pending).error).toMatch(/timed out/i);
    },
  );

  it('sends the configured request and applies overrides to a JSON object prompt', async () => {
    reply(answer());
    const config = {
      instructions: 'Keep it short',
      temperature: 0.7,
      top_p: 0.9,
      store: false,
      prompt_cache_key: 'shared-prefix',
      prompt_cache_retention: '24h',
      include: ['web_search_call.results', 'reasoning.encrypted_content'],
    } satisfies OpenAiResponsesConfig;
    const provider = responses(config);
    const result = await provider.callApi('Question');
    expect(requests()).toEqual([createJob]);
    expect(await request().json()).toMatchObject({
      model: 'gpt-4.1',
      input: 'Question',
      ...config,
    });
    const headers = request().headers;
    expect(headers.get('authorization')).toBe('Bearer test-key');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-openai-originator')).toBe('promptfoo');
    expect(result).toMatchObject(fresh);
    reply(answer());
    const custom = {
      authorization: 'Bearer override',
      'content-type': 'application/json; charset=utf-8',
    };
    const prompt = '{"question":"Hello"}';
    await provider.callApi(prompt, context({ store: true, headers: custom }));
    expect(await request().json()).toMatchObject({ input: prompt, store: true });
    expect(Object.fromEntries(request().headers)).toMatchObject(custom);
  });

  it('applies Daybreak access program overrides only to the current request', async () => {
    const blue = { cyber: 'daybreak_blue' } as const;
    const red = { cyber: 'daybreak_red' };
    const standard = { cyber: 'standard' };
    reply(answer());
    await responses({}, 'gpt-6-sol').callApi('Question');
    expect(await request().json()).not.toHaveProperty('access_programs');

    const provider = responses({ access_programs: blue }, 'gpt-6-sol');
    async function programs(overrides: Record<string, unknown>) {
      reply(answer());
      await provider.callApi('Question', context(overrides));
      return (await request().json()).access_programs;
    }
    expect(await programs({ access_programs: {} })).toEqual({});
    expect(await programs({ access_programs: standard })).toEqual(standard);
    expect(
      await programs({ access_programs: standard, passthrough: { access_programs: red } }),
    ).toEqual(red);
    expect(await programs({})).toEqual(blue);
  });

  it('omits optional defaults, accepts environment defaults, and honors explicit zero overrides', async () => {
    const provider = responses({ omitDefaults: true, passthrough: { max_tokens: 123 } });
    reply(answer());
    await provider.callApi('Question');
    const defaults = await request().json();
    expect(defaults).not.toHaveProperty('temperature');
    expect(defaults).not.toHaveProperty('max_output_tokens');
    vi.stubEnv('OPENAI_TEMPERATURE', '0.6');
    vi.stubEnv('OPENAI_MAX_TOKENS', '2048');
    reply(answer());
    await provider.callApi('Question');
    expect(await request().json()).toMatchObject({ temperature: 0.6, max_output_tokens: 2048 });
    reply(answer());
    await provider.callApi('Question', context({ temperature: 0, max_output_tokens: 0 }));
    const overridden = await request().json();
    expect(overridden).toMatchObject({ temperature: 0, max_output_tokens: 0 });
    expect(overridden).not.toHaveProperty('max_tokens');
  });

  const native = 'https://api.openai.com/v1';
  const azure = 'https://resource.openai.azure.com/openai/v1?api-version=preview';
  const lookalike = 'https://resource.openai.azure.com.example/openai/v1?api-version=preview';
  const beta = 'other=v1,responses_multi_agent=v1';
  const root = 'Final answer';
  const transcript = 'Checking the references.\nChild result\nFinal answer';
  it.each([
    [native, 'gpt-6.2-astra', 'other=v1', '?beta=true', beta, root],
    [gateway + '?tenant=team&beta=true', 'gpt-6.2-sol', beta, '?tenant=team&beta=true', beta, root],
    [gateway + '?tenant=team', 'gpt-6.2-sol', 'other=v1', '?tenant=team', 'other=v1', transcript],
    [azure, 'gpt-6.2-sol', null, '?api-version=preview', null, root],
    [lookalike, 'gpt-6.2-sol', null, '?api-version=preview', null, transcript],
  ] as const)(
    'uses the Responses multi-agent contract for %s',
    async (apiBaseUrl, model, betaHeader, query, expectedHeader, expectedOutput) => {
      const message = (agent: string, phase: string, text: string) => ({
        type: 'message',
        role: 'assistant',
        agent: { agent_name: agent },
        phase,
        content: [{ type: 'output_text', text }],
      });
      const output = [
        message('/root', 'commentary', 'Checking the references.'),
        message('/root/researcher', 'final_answer', 'Child result'),
        message('/root', 'final_answer', 'Final answer'),
      ];
      reply(queued('resp_agents'));
      reply({ id: 'resp_agents', status: 'completed', output });
      const multi_agent = { enabled: true, max_concurrent_subagents: 2 };
      const provider = responses(
        {
          apiBaseUrl,
          background: true,
          headers: betaHeader ? { 'openai-beta': betaHeader } : undefined,
          passthrough: { multi_agent },
        },
        model,
      );
      const result = await provider.callApi('Review the references.');
      const endpoint = apiBaseUrl.split('?')[0] + '/responses';
      expect(http.mock.calls.map(([req]) => [req.method, req.url])).toEqual([
        ['POST', endpoint + query],
        ['GET', endpoint + '/resp_agents' + query],
      ]);
      const create = http.mock.calls[0][0];
      expect(await create.json()).toMatchObject({ model, multi_agent });
      for (const [req] of http.mock.calls) {
        expect(req.headers.get('openai-beta')).toBe(expectedHeader);
      }
      expect(result.error).toBeUndefined();
      expect(result.output).toBe(expectedOutput);
      expect(result.raw.output).toEqual(output);
    },
  );

  it.each([
    ['gpt-5.6-luna', undefined, 2.2],
    ['openai/gpt-5.6-luna', gateway, 2.2],
    ['vendor/gpt-5.6-luna', gateway, undefined],
  ] as const)(
    'uses the effective model %s for validation, options and pricing',
    async (model, apiBaseUrl, cost) => {
      reply({
        ...answer(),
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 1_000_000,
          total_tokens: 2_000_000,
          input_tokens_details: { cache_write_tokens: 0 },
        },
      });
      const config = {
        apiBaseUrl,
        passthrough: { model },
        reasoning_effort: 'high',
        temperature: 0.7,
        prompt_cache_options: { mode: 'explicit', ttl: '12h' },
      } satisfies OpenAiResponsesConfig;
      const result = await responses(config, 'computer-use-preview').callApi('Question');
      const body = await request().json();
      expect(body).toMatchObject({
        model,
        reasoning: { effort: 'high' },
        prompt_cache_options: config.prompt_cache_options,
      });
      expect(body).not.toHaveProperty('temperature');
      expect(result.output).toBe('Answer');
      if (cost === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(cost, 10);
      }
    },
  );

  it.each([
    [{}, 'default'],
    [{ service_tier: 'flex' }, 'flex'],
    [{ service_tier: 'flex', passthrough: { service_tier: 'fast' } }, 'priority'],
  ] as const)('resolves native tier precedence for %j', async (override, tier) => {
    const provider = responses(
      { service_tier: 'flex', passthrough: { service_tier: 'default' } },
      'gpt-5.6',
    );
    reply(answer());
    await provider.callApi('Question', context(override));
    expect((await request().json()).service_tier).toBe(tier);
  });

  it.each([
    { override: { service_tier: null }, wire: undefined, cost: 0.01 },
    { override: { service_tier: null }, wire: undefined, reported: 'priority', cost: 0.0175 },
    { override: { passthrough: { service_tier: null } }, wire: null, cost: 0.01 },
  ])('sends and bills the effective tier %j', async ({ override, wire, reported, cost }) => {
    const provider = responses({
      apiBaseUrl: gateway,
      service_tier: 'default',
      passthrough: { service_tier: 'priority' },
    });
    reply({ ...answer(), service_tier: reported });
    const result = await provider.callApi('Question', context(override));
    expect((await request().json()).service_tier).toBe(wire);
    expect(result.cost).toBeCloseTo(cost, 10);
    reply(answer());
    expect((await provider.callApi('Next prompt')).cost).toBeCloseTo(0.0175, 10);
    expect((await request().json()).service_tier).toBe('priority');
  });

  it.each([
    ['gpt-5-2025-08-07', /has been retired/],
    ['openai/gpt-5.3-codex-spark', /openai:codex-sdk/],
    ['gpt-live-transcribe', /Realtime.*session/],
    ['gpt-live-transcribe-2026-09-01', /Realtime.*session/],
    ['gpt-live-1', /openai:live:/],
    ['gpt-live-1-2026-09-01', /openai:live:/],
  ] as const)('rejects incompatible prompt override %s before dispatch', async (model, reason) => {
    await expect(
      responses().callApi('Question', context({ passthrough: { model } })),
    ).rejects.toThrow(reason);
    expect(requests()).toEqual([]);
  });
});

describe('background identity and charges', () => {
  it.each(['completed', 'queued'])(
    'shares one %s creation after a subscriber cancels and bills one remaining caller',
    async (status) => {
      const provider = background({ headers: {} });
      const creation = holdRequest(http);
      const caller = new AbortController();
      const call = (controller = new AbortController()) =>
        provider.callApi('Question', undefined, { abortSignal: controller.signal });
      const abandoned = call(caller);
      const signal = await creation.started;
      const first = call();
      await nextTurn();
      cancel(caller);
      await expect(abandoned).rejects.toMatchObject(stopped);
      expect(signal.aborted).toBe(false);
      const second = call();
      await nextTurn();
      creation.reply(status === 'queued' ? queued() : answer());
      if (status === 'queued') {
        reply(answer());
      }
      expectShared(await Promise.all([first, second]));
      expect(requests()).toEqual(status === 'queued' ? [createJob, pollJob] : [createJob]);
    },
  );

  it('persists the partial output and finish reason of an incomplete job', async () => {
    const provider = background();
    reply({ ...queued(), status: 'in_progress' });
    reply({
      ...answer(),
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ ...createResponseMessage('Partial answer'), status: 'incomplete' }],
    });
    const partial = {
      output: 'Partial answer',
      finishReason: 'length',
      metadata: { responseStatus: 'incomplete', incompleteReason: 'max_output_tokens' },
    };
    expect(await provider.callApi('Question')).toMatchObject({ ...fresh, ...partial });
    expect(await provider.callApi('Question')).toMatchObject({ ...cached, ...partial });
    expect(requests()).toEqual([createJob, pollJob]);
  });

  it('shares reordered request fields across providers while preserving conversation order', async () => {
    const a = background({
      headers: { 'X-Tenant-Id': 'tenant' },
      metadata: { one: '1', two: '2' },
    });
    const b = background({
      headers: { 'x-tenant-id': 'tenant' },
      metadata: { two: '2', one: '1' },
    });
    reply(queued());
    reply(answer());
    const draft = { role: 'system', content: 'Draft' };
    const edit = { role: 'user', content: 'Edit' };
    const results = await Promise.all([
      a.callApi(JSON.stringify([draft, edit])),
      b.callApi(JSON.stringify([{ content: 'Draft', role: 'system' }, edit])),
    ]);
    expectShared(results);
    expect(requests()).toEqual([createJob, pollJob]);

    reply(answer('other', 'New draft'));
    expect(await b.callApi(JSON.stringify([edit, draft]))).toMatchObject({
      ...fresh,
      output: 'New draft',
    });
    expect(await request().json()).toMatchObject({
      input: [edit, draft],
      metadata: { one: '1', two: '2' },
    });
  });

  it('preserves Structured Outputs property order in both request and cache identity', async () => {
    const generate = (keys: string[]) =>
      background({
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'fields',
            schema: {
              type: 'object',
              properties: Object.fromEntries(keys.map((key) => [key, { type: 'string' }])),
            },
          },
        },
      }).callApi('Question');
    http.mockImplementation(async (req) => {
      const schema = (await req.json()).text.format.schema;
      const output = Object.fromEntries(Object.keys(schema.properties).map((key) => [key, key]));
      return Response.json(answer('job', JSON.stringify(output)));
    });
    const orders = [
      ['z', 'a'],
      ['a', 'z'],
    ];
    const results = await Promise.all(orders.map(generate));
    expect(results.map((r) => Object.keys(r.output as object))).toEqual(orders);
    expect(requests()).toEqual([createJob, createJob]);
  });

  it('isolates creation, polling and billing across repeat namespaces even when job IDs coincide', async () => {
    const provider = background({ headers: { ...project, 'Idempotency-Key': 'fixed' } });
    let polls = 0;
    http.mockImplementation(async (req) => {
      await nextTurn();
      return Response.json(req.method === 'POST' ? queued() : answer('job', String(++polls)));
    });
    const results = await Promise.all(
      ['repeat:0', 'repeat:1'].map((ns) =>
        withCacheNamespace(ns, () => provider.callApi('Question')),
      ),
    );
    expect(results.map((r) => r.output).sort()).toEqual(['1', '2']);
    expect(results.map((r) => r.cost)).toEqual([0.01, 0.01]);
    expect(requests().sort()).toEqual([pollJob, pollJob, createJob, createJob]);
  });

  it('reuses a project entry across credential rotation without hashing either key', async () => {
    const hash = vi.spyOn(createHash, 'sha256');
    const a = 'sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const b = 'sk-proj-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await persistQueuedJob(background({ apiKey: a }));
    reply(answer());
    expect(await background({ apiKey: b }).callApi('Question')).toMatchObject(fresh);
    expect(await background({ apiKey: a }).callApi('Question')).toMatchObject(cached);
    expect(requests()).toEqual([pollJob]);
    expect(request().headers.get('OpenAI-Project')).toBe('project-a');
    expect(request().headers.get('Authorization')).toBe('Bearer ' + b);
    expect(JSON.stringify(hash.mock.calls)).not.toMatch(/sk-proj-/);
  });

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature';
  it.each([
    ['tenant', 'sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ['route', 'Bearer short-lived-token'],
    ['route', 'Basic dXNlcjpwdw=='],
    ['route', jwt],
    ['path', '2e163f4d-28e2-4f84-b6d2-05e13058d6aa'],
    ['path', 'token_2e163f4d28e24f84b6d205e13058d6aa'],
    ['path', jwt],
    ['query', 'query-secret'],
    ['mcp header', 'mcp-secret'],
    ['mcp url', 'short-secret'],
  ])('bypasses hashing and sharing credentials in %s (%s)', async (slot, credential) => {
    const hash = vi.spyOn(createHash, 'sha256');
    vi.stubEnv('OPENAI_API_KEY', undefined);
    const mcp = { type: 'mcp', server_label: 'mcp', server_url: 'https://mcp.example' } as const;
    const configs: Record<string, OpenAiResponsesConfig> = {
      query: { apiBaseUrl: gateway + '?api_key=' + credential },
      tenant: { headers: { 'X-Tenant-Id': credential } },
      route: { headers: { ...project, 'X-Route': credential } },
      path: { apiBaseUrl: gateway + '/' + credential },
      'mcp header': { tools: [{ ...mcp, headers: { Authorization: credential } }] },
      'mcp url': { tools: [{ ...mcp, server_url: mcp.server_url + '?token=' + credential }] },
    };
    const provider = background({ apiKeyRequired: false, ...configs[slot] });
    let creates = 0;
    http.mockImplementation(async () => {
      const id = String(++creates);
      await nextTurn();
      return Response.json(answer(id, id));
    });
    const results = await Promise.all([provider.callApi('Question'), provider.callApi('Question')]);
    results.push(await provider.callApi('Question'));
    expect(results.map((r) => r.output)).toEqual(['1', '2', '3']);
    expect(JSON.stringify(hash.mock.calls)).not.toContain(credential);
  });

  it.each(['organization', 'projects', 'prompt credentials', 'gateway tenant'] as const)(
    'isolates bearer identities in %s through creation and polling',
    async (scope) => {
      const provider = background({ headers: {} });
      function call(key: string) {
        const bearer = { authorization: 'Bearer ' + key };
        if (scope === 'prompt credentials') {
          return provider.callApi('Question', context({ headers: bearer }));
        }
        const org = { 'OpenAI-Organization': 'org' };
        const configs = {
          organization: { apiKey: key, headers: org },
          projects: { apiKey: key, headers: { ...org, 'OpenAI-Project': key } },
          'gateway tenant': {
            apiBaseUrl: gateway,
            headers: { ...bearer, 'X-Tenant-Id': 'tenant' },
          },
        };
        return background(configs[scope]).callApi('Question');
      }
      http.mockImplementation(async (req) => {
        const owner = req.headers.get('authorization')!;
        await nextTurn();
        return Response.json(req.method === 'POST' ? queued() : answer('job', owner));
      });
      const results = await Promise.all([call('alice'), call('bob')]);
      expect(results.map((r) => r.output)).toEqual(['Bearer alice', 'Bearer bob']);
      expect(results.map((r) => r.cost)).toEqual([0.01, 0.01]);
      for (const account of ['alice', 'bob']) {
        const methods = http.mock.calls
          .filter(([r]) => r.headers.get('authorization') === 'Bearer ' + account)
          .map(([r]) => r.method);
        expect(methods).toEqual(['POST', 'GET']);
      }
    },
  );

  it('puts lifecycle paths and encoded job IDs before query credentials', async () => {
    const provider = background({ apiBaseUrl: gateway + '?api_key=private' });
    reply(queued('job/name'));
    reply({}, 403);
    reply({ status: 'cancelled' });
    expect((await provider.callApi('Question')).error).toContain('403');
    expect(requests()).toEqual([
      'POST ' + gateway + '/responses?api_key=private',
      'GET ' + gateway + '/responses/job%2Fname?api_key=private',
      'POST ' + gateway + '/responses/job%2Fname/cancel?api_key=private',
    ]);
    for (const [req] of http.mock.calls) {
      expect(req.headers.get('authorization')).toBe('Bearer test-key');
      expect(req.headers.get('openai-project')).toBe('project-a');
    }
  });
});

// Leave a real queued entry behind, as after a prior process lost its connection.
async function persistQueuedJob(provider: OpenAiResponsesProvider) {
  reply(queued());
  reply({}, 503);
  expect((await provider.callApi('Question')).error).toContain('503');
  expect(requests()).toEqual([createJob, pollJob]);
  http.mockClear();
}

describe('background recovery', () => {
  it.each([
    ['cancelled', 'create', null, /job.*cancelled/],
    ['cancelled', 'poll', null, /job.*cancelled/],
    ['failed', 'create', null, /job.*failed/],
    ['failed', 'poll', { message: 'Unavailable' }, /job.*failed.*Unavailable/],
  ] as const)('evicts a %s response from %s', async (status, stage, error, message) => {
    const provider = background();
    if (stage === 'poll') {
      reply(queued());
    }
    reply({ ...queued(), status, error });
    expect((await provider.callApi('Question')).error).toMatch(message);
    reply(answer('replacement'));
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(requests().at(-1)).toBe(createJob);
  });

  it('reports a queued response missing its ID without polling', async () => {
    reply({ status: 'queued' });
    expect((await background().callApi('Question')).error).toMatch(/missing.*ID/);
    expect(requests()).toEqual([createJob]);
  });

  it('resumes after transient failures without exceeding a zero prompt retry budget', async () => {
    const provider = background({ maxRetries: 3 });
    const call = () => provider.callApi('Question', context({ maxRetries: 0 }));
    http.mockRejectedValueOnce(new Error('Creation failed'));
    expect((await call()).error).toContain('Creation failed');
    reply(queued());
    reply({}, 503);
    expect((await call()).error).toContain('503');
    http.mockRejectedValueOnce(new Error('Network down'));
    expect((await call()).error).toContain('Network down');
    http.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limit_exceeded' } },
        {
          status: 429,
          headers: { 'retry-after': '120' },
        },
      ),
    );
    expect(await call()).toMatchObject({
      error: expect.stringContaining('Rate limit exceeded'),
      metadata: {
        rateLimitKind: 'rate_limit',
        rateLimitRetryable: false,
        responseId: 'job',
        http: { status: 429, headers: { 'retry-after': '120' } },
      },
    });
    reply(answer());
    expect(await call()).toMatchObject(fresh);
    expect(await call()).toMatchObject(cached);
    expect(requests()).toEqual([createJob, createJob, pollJob, pollJob, pollJob, pollJob]);
  });

  it('cancels and evicts an inaccessible job after a permanent poll failure', async () => {
    const provider = background();
    await persistQueuedJob(provider);
    reply({}, 403);
    http.mockRejectedValueOnce(new Error('Cancellation failed'));
    expect((await provider.callApi('Question')).error).toContain('403');
    reply(answer('replacement'));
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(requests()).toEqual([pollJob, cancelJob, createJob]);
  });

  it('replaces a cached job after 410 and persists the completed replacement', async () => {
    const provider = background();
    await persistQueuedJob(provider);
    reply({}, 410);
    reply({ ...queued('replacement'), status: 'in_progress' });
    reply(answer('replacement'));
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(await provider.callApi('Question')).toMatchObject(cached);
    expect(requests()).toEqual([pollJob, createJob, pollReplacement]);
  });

  it('does not attribute a malformed replacement to the expired cache entry', async () => {
    const provider = background();
    await persistQueuedJob(provider);
    reply({}, 410);
    reply({ status: 'queued' });
    expect(await provider.callApi('Question')).toMatchObject({
      error: expect.stringMatching(/missing.*ID/),
      cacheHit: false,
    });
    expect(requests()).toEqual([pollJob, createJob]);
  });

  it('avoids resubmitting a fresh creation when the first poll cannot find it', async () => {
    const provider = background();
    reply(queued());
    reply({}, 404);
    expect((await provider.callApi('Question')).error).toContain('404');
    expect(requests()).toEqual([createJob, pollJob]);
  });

  it('reports the replacement error and retries creation without the stale entry', async () => {
    const provider = background();
    await persistQueuedJob(provider);
    reply({}, 404);
    reply({ message: 'Rejected' }, 500);
    expect(await provider.callApi('Question')).toMatchObject({
      error: expect.stringContaining('Rejected'),
      metadata: { http: { status: 500 } },
    });
    reply(answer('replacement'));
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(requests()).toEqual([pollJob, createJob, createJob]);
  });

  it('resumes the replacement and bills only on success after a transient poll failure', async () => {
    const provider = background();
    await persistQueuedJob(provider);
    reply({}, 404);
    reply(queued('replacement'));
    reply({ id: 'replacement' }, 503);
    expect((await provider.callApi('Question')).error).toContain('503');
    reply(answer('replacement'));
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(requests()).toEqual([pollJob, createJob, pollReplacement, pollReplacement]);
  });

  it('bills a resumed upstream ID only once even across separate creation keys', async () => {
    const provider = background();
    for (const prompt of ['First', 'Second']) {
      reply(queued());
      reply(answer());
      expect(await provider.callApi(prompt)).toMatchObject(prompt === 'First' ? fresh : cached);
    }
    expect(requests()).toEqual([createJob, pollJob, createJob, pollJob]);
  });
});

function cancel(controller: AbortController) {
  controller.abort(new Error('User stopped'));
}

describe('background cancellation', () => {
  it('rejects a pre-aborted eval before making a request', async () => {
    const abortSignal = AbortSignal.abort(new Error('User stopped'));
    await expect(
      background().callApi('Question', undefined, { abortSignal }),
    ).rejects.toMatchObject(stopped);
    expect(requests()).toEqual([]);
  });

  it.each(['create', 'poll'])(
    'rejects an immediate answer if the caller cancels during %s dispatch',
    async (stage) => {
      const controller = new AbortController();
      if (stage === 'poll') {
        reply(queued());
      }
      http.mockImplementationOnce(async () => {
        cancel(controller);
        return Response.json(answer());
      });
      await expect(
        background({ headers: {} }).callApi('Question', undefined, {
          abortSignal: controller.signal,
        }),
      ).rejects.toMatchObject(stopped);
    },
  );

  it('keeps a shared private poll alive after one subscriber cancels', async () => {
    const provider = background({ headers: {} });
    const controller = new AbortController();
    reply(queued());
    const held = holdRequest(http);
    const first = provider.callApi('Question', undefined, { abortSignal: controller.signal });
    const second = provider.callApi('Question');
    const upstream = await held.started;
    await nextTurn();
    cancel(controller);
    await expect(first).rejects.toMatchObject(stopped);
    expect(upstream.aborted).toBe(false);
    held.reply(answer());
    expect(await second).toMatchObject(fresh);
    expect(requests()).toEqual([createJob, pollJob]);
  });

  it('allows a late subscriber to adopt a pending creation after the first leaves', async () => {
    const provider = background();
    const controller = new AbortController();
    const held = holdRequest(http);
    const first = provider.callApi('Question', undefined, { abortSignal: controller.signal });
    await held.started;
    cancel(controller);
    await expect(first).rejects.toMatchObject(stopped);
    const late = provider.callApi('Question');
    await nextTurn();
    held.reply(queued());
    reply({}, 503);
    expect((await late).error).toContain('503');
    reply(answer());
    expect(await provider.callApi('Question')).toMatchObject(fresh);
    expect(requests()).toEqual([createJob, pollJob, pollJob]);
  });

  it('retains a queued entry while another subscriber is still polling', async () => {
    const provider = background();
    const controller = new AbortController();
    reply(queued());
    const held = holdRequest(http);
    const first = provider.callApi('Question', undefined, { abortSignal: controller.signal });
    const second = provider.callApi('Question');
    await held.started;
    await nextTurn();
    cancel(controller);
    await expect(first).rejects.toMatchObject(stopped);
    const third = provider.callApi('Question');
    await nextTurn();
    held.reply(answer());
    expect(await second).toMatchObject(fresh);
    expect(await third).toMatchObject(cached);
    expect(requests()).toEqual([createJob, pollJob]);
  });

  it.each(['create', 'poll'])(
    'cancels a private upstream job after the caller leaves during %s',
    async (stage) => {
      const provider = background();
      const controller = new AbortController();
      if (stage === 'poll') {
        reply(queued());
      }
      const held = holdRequest(http);
      reply({ status: 'cancelled' });
      const pending = provider.callApi(
        'Question',
        { ...context({}), bustCache: true },
        { abortSignal: controller.signal },
      );
      const upstream = await held.started;
      cancel(controller);
      await expect(pending).rejects.toMatchObject(stopped);
      if (stage === 'create') {
        expect(upstream.aborted).toBe(false);
        held.reply(queued());
      } else {
        expect(upstream.aborted).toBe(true);
      }
      await nextTurn();
      expect(requests().at(-1)).toBe(cancelJob);
    },
  );

  it.each(['new', 'cached', 'replacement'])(
    'leaves a %s shareable job resumable when the last polling subscriber aborts',
    async (origin) => {
      const provider = background();
      const controller = new AbortController();
      if (origin !== 'new') {
        await persistQueuedJob(provider);
      }
      const id = origin === 'replacement' ? 'replacement' : 'job';
      if (origin === 'replacement') {
        reply({}, 404);
      }
      if (origin !== 'cached') {
        reply(queued(id));
      }
      const held = holdRequest(http);
      const pending = provider.callApi('Question', undefined, { abortSignal: controller.signal });
      const upstream = await held.started;
      http.mockClear();
      cancel(controller);
      await expect(pending).rejects.toMatchObject(stopped);
      expect(upstream.aborted).toBe(true);
      await nextTurn();
      reply(answer(id));
      expect(await provider.callApi('Question')).toMatchObject(fresh);
      expect(requests()).toEqual([origin === 'replacement' ? pollReplacement : pollJob]);
    },
  );
});

function replyAfter(ms: number, data: unknown, status = 200) {
  http.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(ms);
    return Response.json(data, { status });
  });
}

describe('background completion windows', () => {
  it.each([
    ['2h', 2, false],
    ['8h', 8, false],
    ['2h', 2, true],
    ['8h', 8, true],
  ] as const)(
    'polls through the %s target after slow creation (%i hours, stale cache: %s)',
    async (window, hours, stale) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const provider = background({ background_options: { completion_window: window } });
      if (stale) {
        await persistQueuedJob(provider);
        reply({}, 404);
      }
      const advance = (ms: number) =>
        http.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + ms);
          return Response.json(queued());
        });
      advance(15 * 60 * 1000);
      advance(hours * 60 * 60 * 1000);
      reply(answer());
      const pending = provider.callApi('Question');
      await nextTurn();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toMatchObject(fresh);
      expect(requests()).toEqual([...(stale ? [pollJob] : []), createJob, pollJob, pollJob]);
    },
  );

  it('backs off windowed polls and cancels a private job while waiting', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const start = Date.now();
    const times: number[] = [];
    http.mockImplementation(async ({ method }) => {
      if (method === 'GET') {
        times.push(Date.now() - start);
      }
      return Response.json(queued());
    });
    const controller = new AbortController();
    const pending = background({
      passthrough: { background_options: { completion_window: '8h' } },
    }).callApi('Question', { ...context({}), bustCache: true }, { abortSignal: controller.signal });
    await nextTurn();
    await vi.advanceTimersByTimeAsync(62000);
    expect(times).toEqual([0, 1000, 3000, 7000, 15000, 31000, 61000]);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests().at(-1)).toBe(cancelJob);
  });

  it.each([
    ['soonest', 600000, undefined],
    ['8h', 300000, '300000'],
  ] as const)(
    'honors the deadline before replacing an expired %s job',
    async (window, timeout, override) => {
      vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', override);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const provider = background({ background_options: { completion_window: window } });
      await persistQueuedJob(provider);
      http.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + timeout);
        return Response.json({}, { status: 404 });
      });
      expect((await provider.callApi('Question')).error).toContain(
        'timed out after ' + timeout + 'ms',
      );
      expect(requests()).toEqual([pollJob]);
    },
  );

  it('does not resubmit a job after a rate-limited poll', async () => {
    reply(queued());
    http.mockResolvedValueOnce(
      Response.json(
        { error: { code: 'rate_limit_exceeded' } },
        { status: 429, headers: { 'retry-after': '0' } },
      ),
    );
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    try {
      const result = await wrapProviderWithRateLimiting(
        background({ maxRetries: 0 }),
        registry,
      ).callApi('Question');
      expect(requests()).toEqual([createJob, pollJob]);
      expect(result.metadata).toMatchObject({
        rateLimitKind: 'rate_limit',
        rateLimitRetryable: false,
        responseId: 'job',
        http: { status: 429 },
      });
    } finally {
      registry.dispose();
    }
  });

  it.each([
    {},
    { background_options: { completion_window: 'soonest' } },
    ...[
      'gateway.example',
      'proxy.api.openai.com',
      'notapi.openai.com',
      'api.openai.com.gateway.example',
    ].map((apiHost) => ({ apiHost, background_options: { completion_window: '8h' as const } })),
  ] as const)('streams compatible background requests (%j)', async (config) => {
    http.mockResolvedValueOnce(
      new Response(event('response.completed', answer()) + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const result = await background({ stream: true, maxRetries: 0, ...config }).callApi('Question');
    expect(result.output).toBe('Answer');
    const body = await request().json();
    expect(body.stream).toBe(true);
    if ('background_options' in config) {
      expect(body.background_options).toEqual(config.background_options);
    }
  });
  it.each([
    ['2h', {}],
    ['8h', { background: false }],
    ['2h', { background: true, stream: true }],
    ...[true, 'true', 'false', 0, null].map(
      (stream) => ['8h', { background: true, passthrough: { stream } }] as const,
    ),
    ['2h', { background: true, passthrough: { background: 'true' } }],
    ['8h', { background: true, passthrough: { background: false } }],
    ['soonest', { passthrough: { background_options: { completion_window: '8h' } } }],
  ] as const)(
    'rejects incompatible OpenAI windows before dispatch (%s, %j)',
    async (window, config) => {
      const provider = new OpenAiResponsesProvider('gpt-6.2-sol', {
        config: { apiKey: 'test-key', background_options: { completion_window: '{{ window }}' } },
      });
      await expect(
        provider.callApi('Review', {
          prompt: { raw: 'Review', label: 'Review', config },
          vars: { window },
        }),
      ).rejects.toThrow(/completion_window.*background: true.*stream/);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([
    'eu.api.openai.com',
    'mtls.api.openai.com',
    'mtls-eu.api.openai.com.',
    'westus.privatelink.api.openai.com',
    'privatelink.enterprise.unified-1.api.openai.com',
  ])('checks discounted windows on %s before dispatch', async (apiHost) => {
    const provider = new OpenAiResponsesProvider('gpt-6.2-sol', {
      config: { apiKey: 'test-key', apiHost, background_options: { completion_window: '2h' } },
    });
    await expect(provider.callApi('Review')).rejects.toThrow(/completion_window.*background: true/);
    expect(http).not.toHaveBeenCalled();
  });

  it('dispatches a discounted window with explicit passthrough flags', async () => {
    reply(answer('job', 'Ready'));
    const background_options = { completion_window: '8h' } as const;
    const provider = new OpenAiResponsesProvider('gpt-6.2-sol', {
      config: {
        apiKey: 'test-key',
        background_options,
        stream: true,
        passthrough: { background: true, stream: false },
      },
    });
    await expect(provider.callApi('Review')).resolves.toMatchObject({ output: 'Ready' });
    expect(await request().json()).toMatchObject({
      background_options,
      background: true,
      stream: false,
    });
  });

  it('renders the same background options for a workflow and its linked follow-up', async () => {
    const provider = new OpenAiResponsesProvider('gpt-6.2-sol', {
      config: {
        background_options: {
          completion_window: '{{ window }}',
          continuation_id: '{{ workflow_id }}',
        },
        previous_response_id: '{{ prior }}',
      },
    });
    const prompt = {
      raw: 'Review document',
      label: 'Review document',
      config: { background: true },
    };
    const vars = { window: '8h', workflow_id: 'review-17' };
    const initial = await provider.getOpenAiBody(prompt.raw, { prompt, vars });
    const followUp = await provider.getOpenAiBody('Summarize findings', {
      prompt,
      vars: { ...vars, prior: 'resp_review' },
    });

    for (const { body, config } of [initial, followUp]) {
      expect(body.background).toBe(true);
      expect(body.background_options).toEqual({
        completion_window: '8h',
        continuation_id: 'review-17',
      });
      expect(config.backgroundCompletionWindow).toBe('8h');
    }
    expect(initial.body).not.toHaveProperty('previous_response_id');
    expect(followUp.body.previous_response_id).toBe('resp_review');
  });

  it('uses prompt background options over provider options and honors passthrough within each', async () => {
    const legacy = { completion_window: '8h', continuation_id: '{{ literal }}' };
    const soonest = { completion_window: 'soonest' };
    const twoHour = { completion_window: '2h' } as const;
    const provider = new OpenAiResponsesProvider('gpt-6.2-sol', {
      config: {
        background: true,
        background_options: twoHour,
        passthrough: { background_options: legacy },
      },
    });

    for (const [config, expected] of [
      [{}, legacy],
      [{ background_options: soonest }, soonest],
      [{ background_options: soonest, passthrough: { background_options: twoHour } }, twoHour],
    ] as const) {
      const { body } = await provider.getOpenAiBody('Review', {
        prompt: { raw: 'Review', label: 'Review', config },
        vars: { literal: 'rendered' },
      });
      expect(body.background_options).toEqual(expected);
    }
  });
});

describe('background deadlines', () => {
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', '10000');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    // Node's native AbortSignal.timeout uses a timer outside Vitest's clock.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException('Deadline', 'TimeoutError')), ms);
      return deadline.signal;
    });
  });

  it.each([undefined, '8h'] as const)(
    'cancels private jobs at expiry even while waiting between polls (%s)',
    async (window) => {
      replyAfter(8000, queued());
      replyAfter(1500, { status: 'in_progress' });
      reply({});
      const pending = background(
        window ? { background_options: { completion_window: window } } : {},
      ).callApi('Question', { ...context({}), bustCache: true });
      await nextTurn();
      await vi.advanceTimersByTimeAsync(500);
      expect((await pending).error).toMatch(/job.*timed out.*10000ms/);
      expect(requests()).toEqual([createJob, pollJob, cancelJob]);
    },
  );

  it('limits a blocked poll and its retries to the budget left after creation', async () => {
    replyAfter(8000, queued());
    const held = holdRequest(http);
    reply({});
    const pending = background({ maxRetries: 3, headers: {} }).callApi('Question');
    const signal = await held.started;
    await vi.advanceTimersByTimeAsync(2000);
    expect(signal.aborted).toBe(true);
    expect(requests()).toEqual([createJob, pollJob, cancelJob]);
    expect((await pending).error).toMatch(/job.*timed out.*10000ms/);
  });

  it.each(['create', 'poll'])(
    'stops a replacement blocked in %s at the original deadline',
    async (stage) => {
      const provider = background({ maxRetries: 0 });
      await persistQueuedJob(provider);
      replyAfter(4000, {}, 404);
      if (stage === 'poll') {
        replyAfter(4000, queued('replacement'));
      }
      const held = holdRequest(http);
      const pending = provider.callApi('Question');
      const signal = await held.started;
      await vi.advanceTimersByTimeAsync(stage === 'poll' ? 1999 : 5999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect((await pending).error).toMatch(
        stage === 'poll' ? /replacement.*timed out.*10000ms/ : /timed out/,
      );
      reply(answer('replacement'));
      expect(await provider.callApi('Question')).toMatchObject(fresh);
      expect(requests()).toEqual(
        stage === 'poll'
          ? [pollJob, createJob, pollReplacement, pollReplacement]
          : [pollJob, createJob, createJob],
      );
    },
  );

  it('times each subscriber from its own start and keeps the job for the remaining subscriber', async () => {
    const provider = background();
    reply(queued());
    const held = holdRequest(http);
    const early = provider.callApi('Question');
    await held.started;
    await vi.advanceTimersByTimeAsync(4000);
    const middle = provider.callApi('Question');
    await vi.advanceTimersByTimeAsync(1000);
    const late = provider.callApi('Question');
    await nextTurn();
    const continued = holdRequest(http);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await early).error).toMatch(/job.*timed out/);
    const signal = await continued.started;
    await vi.advanceTimersByTimeAsync(3999);
    expect(signal.aborted).toBe(false);
    reply(answer());
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect((await middle).error).toMatch(/job.*timed out/);
    expect(await late).toMatchObject(fresh);
    expect(requests()).toEqual([createJob, pollJob, pollJob, pollJob]);
  });
});

function event(type: string, response: object) {
  return 'data: ' + JSON.stringify({ type, response }) + '\n\n';
}

async function openStream(timeout = 3000) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', String(timeout));
  const caller = new AbortController();
  const reading = createDeferred<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  http.mockImplementationOnce(async ({ signal }) => {
    return new Response(
      new ReadableStream(
        {
          start(controller) {
            stream = controller;
            signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  // Only the provider's stream reader should trigger pull(), after it has accepted headers.
  const pending = background({ stream: true, headers: { 'x-promptfoo-silent': 'true' } }).callApi(
    'Question',
    undefined,
    {
      abortSignal: caller.signal,
    },
  );
  await reading.promise;
  reply({ status: 'cancelled' });
  async function sendId() {
    stream.enqueue(
      new TextEncoder().encode(event('response.created', { id: 'job', status: 'in_progress' })),
    );
    await nextTurn();
  }
  return { caller, pending, stream, signal: request().signal, sendId };
}

describe('background streams', () => {
  it('reads a completed response and forwards streaming options and the retry budget', async () => {
    const provider = background({ stream: true, maxRetries: 0 });
    http.mockRejectedValueOnce(new Error('Connection failed'));
    expect((await provider.callApi('Question')).error).toContain('Connection failed');
    http.mockResolvedValueOnce(new Response(event('response.completed', answer())));
    const result = await provider.callApi('Question');
    expect(result).toMatchObject(fresh);
    expect(await request().json()).toMatchObject({ background: true, stream: true });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('rejects a cancellation during request preparation before starting the stream', async () => {
    const controller = new AbortController();
    const pending = background({ stream: true }).callApi('Question', undefined, {
      abortSignal: controller.signal,
    });
    cancel(controller);
    await expect(pending).rejects.toMatchObject(stopped);
    expect(requests()).toEqual([]);
  });

  it('aborts immediately while waiting for stream headers', async () => {
    const controller = new AbortController();
    const held = holdRequest(http);
    const pending = background({ stream: true }).callApi('Question', undefined, {
      abortSignal: controller.signal,
    });
    const upstream = await held.started;
    cancel(controller);
    await expect(pending).rejects.toMatchObject(stopped);
    expect(upstream.aborted).toBe(true);
    expect(requests()).toEqual([createJob]);
  });

  it('cancels the accepted job when its stream disconnects', async () => {
    const { stream, pending, sendId } = await openStream();
    await sendId();
    stream.error(new Error('Socket closed'));
    expect((await pending).error).toContain('Socket closed');
    expect(requests()).toEqual([createJob, cancelJob]);
  });

  it.each([
    ['caller', 'known'],
    ['caller', 'late'],
    ['timeout', 'known'],
    ['timeout', 'late'],
  ])('stops on %s cancellation and cancels the %s upstream ID', async (reason, timing) => {
    const timeout = reason === 'timeout' ? 20 : 3000;
    const { caller, pending, sendId, signal } = await openStream(timeout);
    if (timing === 'known') {
      await sendId();
    }
    if (reason === 'caller') {
      cancel(caller);
      await expect(pending).rejects.toMatchObject(stopped);
    } else {
      await vi.advanceTimersByTimeAsync(timeout);
      expect((await pending).error).toMatch(/streaming.*timed out.*20ms/);
    }
    if (timing === 'late') {
      await vi.advanceTimersByTimeAsync(reason === 'caller' ? 1050 : 500);
      expect(signal.aborted).toBe(false);
      await sendId();
    }
    expect(signal.aborted).toBe(true);
    expect(requests()).toEqual([createJob, cancelJob]);
  });

  it('bounds cleanup to 30 seconds after acceptance if no ID ever arrives', async () => {
    const { caller, pending, signal } = await openStream(600000);
    cancel(caller);
    await expect(pending).rejects.toMatchObject(stopped);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal.aborted).toBe(true);
    expect(requests()).toEqual([createJob]);
  });
});

it('includes chat-latest in the Responses catalog', () => {
  expect(OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES).toContain('chat-latest');
});

it.each([
  ['chat-latest', undefined, 0.02],
  ['openai/chat-latest', undefined, 0.02],
  ['vendor/chat-latest', undefined, undefined],
  ['chat-latest', 'vendor/chat-latest', undefined],
  ['vendor/model', 'openai/chat-latest', 0.02],
] as const)(
  'prices the effective chat alias %s / %s without rewriting it',
  async (model, override, cost) => {
    reply({ ...answer(), usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 } });
    const provider = responses({ passthrough: override ? { model: override } : undefined }, model);
    const result = await provider.callApi('Question');
    expect(result.error).toBeUndefined();
    expect(result.cost).toBe(cost);
    expect(await request().json()).toMatchObject({ model: override ?? model });
  },
);
