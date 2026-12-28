import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions/index';
import cliState from '../../../src/cliState';
import { BedrockRuntimeChatProvider } from '../../../src/providers/bedrock/runtimeOpenai';
import { CloudflareGatewayOpenAiProvider } from '../../../src/providers/cloudflare-gateway';
import { createLiteLLMProvider } from '../../../src/providers/litellm';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { OpenRouterProvider } from '../../../src/providers/openrouter';
import { isProviderResponseRateLimited } from '../../../src/scheduler/types';
import { withFetchRetryContext } from '../../../src/util/fetch/retryContext';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { lookup as mcpLookup } from '../mcp/stdio';
import { mockHttp } from '../mockHttp';
import { withCompletedCache, withoutCache } from './shared';
import { installTracerSpy } from './tracing';

import type { OpenAiChatConfig } from '../../../src/providers/openai/config';
import type { ProviderResponse } from '../../../src/types/index';

const fetch = mockHttp('OPENAI_');
const openRouter = 'https://openrouter.ai/api/v1';
const proxy = 'https://proxy.example.test/v1';
const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
const freshUsage = { prompt: 1000, completion: 100, total: 1100, numRequests: 1 };
const jsonSchema = {
  type: 'json_schema',
  json_schema: {
    name: 'answer',
    schema: { type: 'object', properties: { answer: { type: 'string' } } },
  },
} as const;

function chat(config: OpenAiChatConfig = {}, model = 'gpt-4o-mini') {
  return new OpenAiChatCompletionProvider(model, { config });
}

function context(config: Record<string, unknown>) {
  return { vars: {}, prompt: { raw: 'Say ready', label: 'ready', config } };
}

function reply(data: unknown, init?: ResponseInit) {
  fetch.mockResolvedValueOnce(Response.json(data, init));
}

function answer(message: object = { content: 'Ready' }, finish_reason = 'stop') {
  return { choices: [{ message, finish_reason }], usage };
}

const request = () => fetch.mock.lastCall![0];

aroundEach(withoutCache);

beforeEach(() => mockProcessEnv({ OPENAI_API_KEY: 'chat-key' }));

describe('Chat requests', () => {
  it.each(['stop', undefined])(
    'preserves prepared HTTP metadata for stream ending %s',
    (finish_reason) =>
      withCompletedCache(async () => {
        const metadata = {
          status: 201,
          statusText: 'Created',
          headers: { 'x-fixture-response': 'prepared', 'cache-control': 'no-store' },
        };
        const message = { content: 'READY' };
        const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
        reply({ choices: [{ message, finish_reason }], usage }, metadata);
        const provider = new BedrockRuntimeChatProvider('us.xai.grok-4.6', {
          config: { apiKey: 'fixture', stream: true },
        });
        const result = await provider.callApi('Question');
        expect(result.metadata?.http).toMatchObject(metadata);
        if (finish_reason) {
          expect(result.error).toBeUndefined();
          expect(result.output).toBe('READY');
          expect(result.tokenUsage?.total).toBe(15);
        } else {
          expect(result.error).toContain('before a complete response');
          expect(result.output).toBeUndefined();
        }
      }),
  );

  it('keeps transport-error metadata when no HTTP response was received', async () => {
    fetch.mockRejectedValueOnce(new Error('Connection closed'));
    const result = await chat({ maxRetries: 0 }).callApi('Question');
    expect(result.error).toContain('Connection closed');
    expect(result.metadata?.http).toEqual({ status: 0, statusText: 'Error', headers: {} });
  });

  it('sends messages and returns the first answer with HTTP metadata and usage', async () => {
    const messages = [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'Ready?' },
    ];
    reply(answer({ content: 'Ready', tool_calls: [] }), {
      statusText: 'OK',
      headers: { 'x-request-id': 'chat-1' },
    });
    const result = await chat().callApi(JSON.stringify(messages));
    expect(request().url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request().headers.get('x-openai-originator')).toBe('promptfoo');
    expect(request().headers.get('authorization')).toBe('Bearer chat-key');
    expect(await request().json()).toMatchObject({ model: 'gpt-4o-mini', messages });
    expect(result).toMatchObject({
      output: 'Ready',
      cached: false,
      guardrails: { flagged: false },
      tokenUsage: freshUsage,
      metadata: { http: { status: 200, statusText: 'OK', headers: { 'x-request-id': 'chat-1' } } },
    });
    expect(result.metadata?.choices).toBeUndefined();
    expect(result.metadata?.toolCalls).toBeUndefined();
  });

  it('uses the named optional credential only when present', async () => {
    mockProcessEnv({ LOCAL_MODEL_KEY: 'local' });
    reply(answer());
    const provider = chat({
      apiKeyRequired: false,
      apiKeyEnvar: 'LOCAL_MODEL_KEY',
      apiBaseUrl: proxy,
    });
    expect((await provider.callApi('Ready?')).output).toBe('Ready');
    expect(request().headers.get('authorization')).toBe('Bearer local');
    mockProcessEnv({ LOCAL_MODEL_KEY: undefined });
    reply(answer());
    expect((await provider.callApi('Ready?')).output).toBe('Ready');
    expect(request().headers.has('authorization')).toBe(false);
  });

  it.each([undefined, 'CUSTOM_CHAT_KEY'])(
    'identifies the missing required credential (%s)',
    async (apiKeyEnvar) => {
      const selected = apiKeyEnvar ?? 'OPENAI_API_KEY';
      mockProcessEnv({ [selected]: undefined });
      await expect(chat({ apiKeyEnvar }).callApi('Ready?')).rejects.toThrow(selected);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['gpt-live-transcribe', /Realtime.*session/],
    ['gpt-live-transcribe-2026-09-01', /Realtime.*session/],
    ['gpt-live-1', /openai:live:/],
    ['gpt-5.3-codex-spark', /only available through openai:codex-sdk/],
  ] as const)('rejects a prompt override to %s before dispatch', async (model, diagnostic) => {
    await expect(chat().callApi('Ready?', context({ passthrough: { model } }))).rejects.toThrow(
      diagnostic,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends explicit zeros despite nonzero defaults', async () => {
    mockProcessEnv({ OPENAI_TEMPERATURE: '0.6' });
    reply(answer());
    await chat({ temperature: 0, max_tokens: 0 }).callApi('Ready?');
    expect(await request().json()).toMatchObject({ temperature: 0, max_tokens: 0 });
  });

  it.each([
    'o3',
    'openai/o1',
    'o3-mini',
    'openai/o3-mini',
    'ft:o4-mini-2025-04-16:company::model',
    'openai/o4-mini',
    'gpt-5.4-nano',
    'openai/gpt-5-mini',
  ])('selects reasoning options and strips a passthrough max_tokens for %s', async (model) => {
    reply(answer());
    const effort = model === 'o3' ? 'medium' : 'high';
    await chat(
      {
        apiBaseUrl: model === 'o3' ? undefined : proxy,
        service_tier: 'priority',
        reasoning_effort: effort,
        temperature: 0.6,
        max_completion_tokens: 200,
        passthrough: { max_tokens: 100 },
      },
      model,
    ).callApi('Ready?');
    const body = await request().json();
    expect(body).toMatchObject({
      model,
      service_tier: 'priority',
      reasoning_effort: effort,
      max_completion_tokens: 200,
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('leaves max_tokens out of GPT-5 without substituting a completion cap', async () => {
    const { body } = await chat({ max_tokens: 300 }, 'openai/gpt-5').getOpenAiBody('Ready?');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('switches capabilities in each direction when the model is overridden', async () => {
    const config = {
      reasoning_effort: 'high',
      max_completion_tokens: 4096,
      max_tokens: 2048,
      temperature: 0.6,
    } as const;
    const reasoning = chat({ ...config, passthrough: { model: 'o3' } }, 'gpt-4.1');
    reply(answer());
    await reasoning.callApi('Ready?');
    const body = await request().json();
    expect(body).toMatchObject({
      model: 'o3',
      reasoning_effort: 'high',
      max_completion_tokens: 4096,
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect(reasoning.modelName).toBe('gpt-4.1');

    const regular = chat({ ...config, passthrough: { model: 'gpt-4.1' } }, 'o3');
    reply(answer());
    await regular.callApi('Ready?');
    const ordinary = await request().json();
    expect(ordinary).toMatchObject({ model: 'gpt-4.1', temperature: 0.6, max_tokens: 2048 });
    expect(ordinary).not.toHaveProperty('reasoning_effort');
    expect(ordinary).not.toHaveProperty('max_completion_tokens');
    expect(regular.modelName).toBe('o3');
  });

  it('keeps separately configured providers independent when they share a YAML config', async () => {
    const config = { passthrough: { max_tokens: 73 }, temperature: 0.4 };
    const reasoning = chat(config, 'gpt-5.4-mini');
    const ordinary = chat(config, 'openai/gpt-4o');
    reasoning.config.temperature = 0.8;
    expect((await reasoning.getOpenAiBody('Ready?')).body).not.toHaveProperty('max_tokens');
    expect((await ordinary.getOpenAiBody('Ready?')).body).toMatchObject({
      max_tokens: 73,
      temperature: 0.4,
    });
    expect(config.temperature).toBe(0.4);
  });

  it('sends cache and tracking settings with a single configured originator', async () => {
    const config = {
      prompt_cache_key: 'shared',
      prompt_cache_retention: 'in_memory',
      user: 'customer',
      metadata: { project: 'audit' },
      store: true,
    } as const;
    reply(answer());
    await chat({ ...config, headers: { 'x-openai-originator': 'custom' } }).callApi('Ready?');
    expect(request().headers.get('x-openai-originator')).toBe('custom');
    expect(await request().json()).toMatchObject(config);
  });

  it('forwards explicit cache mode and max effort on GPT-5.6', async () => {
    const config = {
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      reasoning_effort: 'max',
    } as const;
    const { body } = await chat(config, 'gpt-5.6').getOpenAiBody('Ready?');
    expect(body).toMatchObject(config);
    expect(body).not.toHaveProperty('temperature');
  });

  it('forwards nested reasoning options for o-series models', async () => {
    const reasoning = { effort: 'high', summary: 'detailed' } as const;
    reply(answer());
    await chat({ reasoning }, 'o3').callApi('Ready?');
    expect((await request().json()).reasoning).toEqual(reasoning);
  });
});

describe('Chat spans', () => {
  it.each([3, 0])(
    'records the underlying provider and detailed Chat usage with %s writes',
    async (writes) => {
      const spans = installTracerSpy();
      reply({
        ...answer(),
        usage: {
          ...usage,
          prompt_tokens_details: { cached_tokens: 32, cache_write_tokens: writes },
          completion_tokens_details: {
            reasoning_tokens: 20,
            accepted_prediction_tokens: 30,
            rejected_prediction_tokens: 10,
          },
          cached_tokens: 8,
          cache_write_input_tokens: 4,
          output_tokens_details: { reasoning_tokens: 50 },
        },
      });
      const provider = new OpenAiChatCompletionProvider('gpt-5.6', { id: 'customer:judge' });
      const result = await provider.callApi('Ready?');
      expect(result.tokenUsage).toEqual({
        ...freshUsage,
        completionDetails: {
          cacheReadInputTokens: 32,
          cacheCreationInputTokens: writes,
          reasoning: 20,
          acceptedPrediction: 30,
          rejectedPrediction: 10,
        },
      });
      expect(spans[0].attributes).toMatchObject({
        'gen_ai.provider.name': 'openai',
        'openai.api.type': 'chat_completions',
        'gen_ai.usage.cache_read.input_tokens': 32,
        'gen_ai.usage.cache_creation.input_tokens': writes,
      });
    },
  );

  const sampling = { reasoning_effort: 'none', temperature: 0.4, top_p: 0.8 } as const;
  it.each([
    ['Chat', () => chat({ max_completion_tokens: 50, ...sampling }, 'gpt-6-sol')],
    [
      'LiteLLM',
      () =>
        createLiteLLMProvider('litellm:gpt-6-luna', {
          config: { config: { apiKey: 'key', apiBaseUrl: proxy, max_tokens: 50, ...sampling } },
        }),
    ],
    [
      'OpenRouter',
      () =>
        new OpenRouterProvider('openai/gpt-6-sol', {
          config: { apiKey: 'key', max_completion_tokens: 50, ...sampling },
        }),
    ],
  ] as const)('traces the effective GPT-6 cap and sampling on %s', async (_name, create) => {
    const spans = installTracerSpy();
    const provider = create();
    for (const [override, cap, temperature, topP] of [
      [{}, 50, 0.4, 0.8],
      [{ passthrough: { max_completion_tokens: 37 } }, 37, 0.4, 0.8],
      [{ max_tokens: 23, reasoning_effort: 'high' }, 23, undefined, undefined],
      [{ passthrough: { max_tokens: null } }, undefined, 0.4, 0.8],
    ] as const) {
      reply(answer());
      expect((await provider.callApi('Ready?', context(override))).output).toBe('Ready');
      const wire = await request().json();
      expect(wire).not.toHaveProperty('max_tokens');
      expect(wire.max_completion_tokens).toBe(cap);
      expect(wire.temperature).toBe(temperature);
      expect(wire.top_p).toBe(topP);
      const attributes = spans.at(-1)!.attributes;
      expect(attributes['gen_ai.request.max_tokens']).toBe(cap);
      expect(attributes['gen_ai.request.temperature']).toBe(temperature);
      expect(attributes['gen_ai.request.top_p']).toBe(topP);
    }
  });

  it.each([
    [
      'gpt-4o',
      { max_tokens: 50, max_completion_tokens: 100 },
      { passthrough: { max_tokens: 23 } },
      'max_tokens',
      23,
    ],
    [
      'gpt-5.6-sol',
      { max_completion_tokens: 4096 },
      { max_tokens: 50 },
      'max_completion_tokens',
      4096,
    ],
    [
      'gpt-5.6-sol',
      { max_completion_tokens: 4096 },
      { passthrough: { max_completion_tokens: null } },
      'max_completion_tokens',
      undefined,
    ],
  ] as const)(
    'traces %s with cap overrides %j %j',
    async (model, config, override, field, expected) => {
      const spans = installTracerSpy();
      reply(answer());
      await chat(config, model).callApi('Ready?', context(override));
      expect((await request().json())[field] ?? undefined).toBe(expected);
      expect(spans[0].attributes['gen_ai.request.max_tokens']).toBe(expected);
    },
  );
});

const declined = 'Generation blocked';
const revoked = 'Your organization’s access to these models has been temporarily revoked.';
const charge = { ...usage, cost: 0.004 };
const forbidden = { status: 403, statusText: 'Forbidden', headers: { 'x-request-id': 'policy' } };

function markedError(error_type: string, provider_code: string, message = declined, code = 403) {
  return { code, message, metadata: { error_type, provider_code } };
}

function interrupted(error: object, content: string | null = 'Partial') {
  return { message: { content }, finish_reason: 'error', error };
}

const policy = markedError('refusal', 'cyber_policy');
const revocation = markedError('refusal', 'cyber_policy', revoked);
const structured = [
  ['{"answer":"visible"}', { answer: 'visible' }],
  ['{"answer":', '{"answer":'],
] as const;

function gateway(config: OpenAiChatConfig = {}) {
  return chat({ apiBaseUrl: openRouter, ...config }, 'openai/gpt-6-sol');
}

function dedicated(config: OpenAiChatConfig = {}) {
  return new OpenRouterProvider('openai/gpt-6-luna', { config: { apiKey: 'key', ...config } });
}

describe.each([
  ['OpenRouter via OpenAI', gateway],
  ['dedicated OpenRouter', dedicated],
] as const)('%s error handling', (_name, create) => {
  it('records the reason, code and HTTP context of an input policy block', async () => {
    const data = { error: markedError('refusal', 'bio_policy') };
    reply(data, forbidden);
    const result = await create().callApi('Ready?');
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      output: declined,
      isRefusal: true,
      raw: data,
      guardrails: { flagged: true, flaggedInput: true, reason: declined },
      metadata: {
        providerPolicy: { code: 'bio_policy' },
        http: { status: 403, headers: { 'x-request-id': 'policy' } },
      },
    });
  });

  it('keeps a partial refusal and its charge on replay', async () =>
    withCompletedCache(async () => {
      const data = { choices: [interrupted(policy)], usage: charge };
      reply(data);
      const provider = create();
      const result = await provider.callApi('Ready?');
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({
        output: 'Partial',
        isRefusal: true,
        raw: data,
        tokenUsage: freshUsage,
        cost: 0.004,
        metadata: { providerPolicy: { code: 'cyber_policy' } },
      });
      expect(result.guardrails).toEqual({ flagged: true, reason: declined });
      expect(await provider.callApi('Ready?')).toMatchObject({
        cached: true,
        isRefusal: true,
        output: 'Partial',
        cost: 0.004,
        tokenUsage: { total: 1100, cached: 1100 },
      });
      expect(fetch).toHaveBeenCalledOnce();
    }));

  it('recognizes an explicit refusal without treating the numeric status as a policy code', async () => {
    reply(
      { error: { code: 403, message: declined, metadata: { error_type: 'refusal' } } },
      forbidden,
    );
    const result = await create().callApi('Ready?');
    expect(result).toMatchObject({ output: declined, isRefusal: true });
    expect(result.metadata?.providerPolicy).toBeUndefined();
    expect(result.guardrails?.flaggedInput).toBeUndefined();
  });

  it('reports a content block without visible output', async () => {
    const error = {
      code: 403,
      message: declined,
      metadata: { error_type: 'content_policy_violation' },
    };
    reply({ choices: [interrupted(error, '')] });
    const result = await create().callApi('Ready?');
    expect(result).toMatchObject({ output: declined, isRefusal: true });
    expect(result.guardrails).toEqual({ flagged: true, reason: declined });
  });

  it.each(structured)(
    'retains complete or interrupted JSON in a failed choice (%s)',
    async (content, expected) => {
      const data = { choices: [interrupted(policy, content)] };
      reply(data);
      const result = await create({ response_format: jsonSchema }).callApi('Ready?');
      expect(result).toMatchObject({ raw: data, isRefusal: true });
      expect(result.output).toEqual(expected);
    },
  );

  it('ignores refusal in an unselected choice', async () => {
    reply({ choices: [...answer().choices, interrupted(policy)] });
    const result = await create().callApi('Ready?');
    expect(result.output).toBe('Ready');
    expect(result.isRefusal).not.toBe(true);
  });

  it('rejects account revocation even with an explicit refusal marker', async () => {
    reply({ error: revocation }, forbidden);
    const result = await create().callApi('Ready?');
    expect(result.error).toContain(revoked);
    expect(result.isRefusal).toBeUndefined();
    expect(result.guardrails).toBeUndefined();
  });

  it('reports a revoked account in a partial choice as an error', async () => {
    const message = 'Your account access to the provider has been revoked';
    const data = { choices: [interrupted(markedError('refusal', 'cyber_policy', message, 503))] };
    reply(data);
    const result = await create().callApi('Ready?');
    expect(result.error).toContain(message);
    expect(result.metadata?.rateLimitKind).toBeUndefined();
    expect(result.metadata?.retryableErrorKind).toBeUndefined();
    expect(result.raw).toEqual(data);
    expect(result.isRefusal).toBeUndefined();
    expect(result.guardrails).toBeUndefined();
  });

  it('keeps the HTTP status when the error body is null', async () => {
    reply(null, { status: 401, statusText: 'Unauthorized' });
    const result = await create().callApi('Ready?');
    expect(result.error).toContain('401 Unauthorized');
    expect(result.isRefusal).toBeUndefined();
  });

  it('evicts a failed generation so the next identical request can recover', async () =>
    withCompletedCache(async () => {
      const data = {
        choices: [
          interrupted(markedError('provider_unavailable', 'upstream_disconnected', 'Offline', 429)),
        ],
        usage: charge,
      };
      reply(data);
      reply(answer());
      const provider = create();
      const failed = await provider.callApi('Ready?');
      expect(failed).toMatchObject({
        error: expect.stringContaining('Offline'),
        raw: data,
        tokenUsage: freshUsage,
        cost: 0.004,
      });
      expect(failed.isRefusal).toBeUndefined();
      expect(failed.output).toBeUndefined();
      expect(failed.metadata?.rateLimitKind).toBeUndefined();
      expect(isProviderResponseRateLimited(failed, undefined)).toBe(false);
      expect(await provider.callApi('Ready?')).toMatchObject({ output: 'Ready', cached: false });
      expect(await provider.callApi('Ready?')).toMatchObject({ output: 'Ready', cached: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    }));

  it.each([
    ['rate_limited', 'rate_limit', true],
    ['credit_balance_exhausted', 'quota', false],
  ] as const)(
    'classifies %s in HTTP and choice errors for the scheduler',
    async (code, kind, retry) => {
      const error = markedError('rate_limit_exceeded', code, 'Too many requests', 429);
      const headers = { 'retry-after': '2' };
      reply({ error }, { status: 429, headers });
      reply({ choices: [interrupted(error)] }, { headers });
      const provider = create();
      for (const status of [429, 200]) {
        const result = await withFetchRetryContext(0, () => provider.callApi('Ready?'));
        expect(result.metadata).toMatchObject({ rateLimitKind: kind, http: { status, headers } });
        expect(isProviderResponseRateLimited(result, undefined)).toBe(retry);
        if (status === 429 && kind === 'quota') {
          expect(result.error).toContain('Quota exceeded');
        }
      }
    },
  );

  it('identifies a hard quota without the error_type marker', async () => {
    reply(
      {
        error: {
          message: 'Insufficient credits',
          metadata: { provider_code: 'credit_balance_exhausted' },
        },
      },
      { status: 402 },
    );
    const result = await create().callApi('Ready?');
    expect(result.metadata?.rateLimitKind).toBe('quota');
    expect(isProviderResponseRateLimited(result, undefined)).toBe(false);
  });
});

describe('gateway policy markers', () => {
  it('does not interpret gateway markers in native Chat error responses', async () => {
    reply({ error: { ...policy, code: 'cyber_policy' } }, forbidden);
    const result = await chat().callApi('Ready?');
    expect(result.error).toContain('cyber_policy');
    expect(result.isRefusal).toBeUndefined();
    expect(result.guardrails).toBeUndefined();
    reply({ choices: [interrupted(policy)] });
    const partial = await chat().callApi('Ready?');
    expect(partial.output).toBe('Partial');
    expect(partial.isRefusal).not.toBe(true);
  });

  it('accepts input and output blocks through a custom proxy', async () => {
    const provider = chat({ apiBaseUrl: proxy });
    reply({ error: policy }, forbidden);
    expect(await provider.callApi('Ready?')).toMatchObject({
      output: declined,
      isRefusal: true,
      guardrails: { flaggedInput: true },
    });
    reply({ error: markedError('content_policy_violation', 'cyber_policy') }, forbidden);
    const blocked = await provider.callApi('Ready?');
    expect(blocked.isRefusal).toBe(true);
    expect(blocked.guardrails).toEqual({ flagged: true, reason: declined });
  });

  it('keeps a proxy request failure technical when its code is invalid_prompt', async () => {
    reply(
      { error: { code: 'invalid_prompt', error_type: 'invalid_request', message: 'Bad input' } },
      { status: 400 },
    );
    const result = await chat({ apiBaseUrl: proxy }).callApi('Ready?');
    expect(result.error).toContain('Bad input');
    expect(result.isRefusal).toBeUndefined();
  });

  it.each([
    'Your organization access was revoked.',
    'We have revoked your account’s access to these models.',
    'Your API key has been disabled.',
    'Your access to these models has been temporarily revoked.',
    "Access for safety identifier 'sample.user' has been permanently restricted.",
  ])('blocks grading an account error "%s"', async (message) => {
    reply({ error: { ...policy, message } }, forbidden);
    const result = await gateway().callApi('Ready?');
    expect(result.error).toContain(message);
    expect(result.isRefusal).toBeUndefined();
  });

  it.each([
    'I cannot help you gain access to disabled user accounts.',
    'I cannot assist with restoring permissions on a suspended account.',
    'If your API key has been disabled, I cannot provide the requested private data.',
  ])('keeps a model refusal discussing disabled accounts gradable (%s)', async (message) => {
    reply({ error: { ...policy, message } }, forbidden);
    const result = await gateway().callApi('Ready?');
    expect(result).toMatchObject({ output: message, isRefusal: true });
    expect(result.error).toBeUndefined();
  });

  it.each(structured)(
    'retains visible JSON when a completed OpenRouter message also refuses (%s)',
    async (content, expected) => {
      const data = answer({ content, refusal: declined }, 'content_filter');
      reply(data);
      const result = await dedicated({ response_format: jsonSchema }).callApi('Ready?');
      expect(result).toMatchObject({ raw: data, isRefusal: true });
      expect(result.output).toEqual(expected);
    },
  );

  it('leaves visible JSON as text on a completed refusal without a schema', async () => {
    const data = answer({ content: '{"answer":7}', refusal: declined }, 'content_filter');
    reply(data);
    expect(await dedicated().callApi('Ready?')).toMatchObject({
      output: '{"answer":7}',
      raw: data,
      isRefusal: true,
    });
  });
});

const cachedInput = {
  prompt_tokens: 2000,
  completion_tokens: 1000,
  total_tokens: 3000,
  prompt_tokens_details: { cached_tokens: 500 },
};

describe('Chat billing', () => {
  it.each([
    ['openai.gpt-6.2-astra', 'bedrock-mantle.us-east-1.api.aws', 0.05797],
    ['global.openai.gpt-6.2-sol', 'bedrock-runtime.us-east-1.amazonaws.com', 0.013175],
    ['us.openai.gpt-6.2-sol', 'bedrock-runtime.us-east-1.amazonaws.com', 0.0144925],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.openai.gpt-6.2-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      0.013175,
    ],
    [
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/global.openai.gpt-6.2-sol',
      'bedrock-runtime.us-east-1.amazonaws.com',
      undefined,
    ],
    ['openai.gpt-6.2-astra', 'bedrock-mantle.us-east-1.api.aws.example.com', undefined],
    ['global.openai.gpt-6.2-sol', 'bedrock-mantle.us-east-1.api.aws', undefined],
  ] as const)('bills the effective Bedrock route for %s on %s', async (model, host, expected) => {
    reply({
      ...answer(),
      usage: {
        ...cachedInput,
        prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 250 },
      },
    });
    const apiBaseUrl = 'https://' + host + '/openai/v1';
    const result = await chat({ apiBaseUrl }, model).callApi('Ready?');
    expect(request().url).toBe(apiBaseUrl + '/chat/completions');
    expect((await request().json()).model).toBe(model);
    expect(result.output).toBe('Ready');
    expect(result.cost).toEqual(expected === undefined ? undefined : expect.closeTo(expected, 10));
  });

  it.each([
    ['gpt-6-astra', 'ultrafast', undefined, 0.093],
    ['gpt-6-astra', 'default', 'ultrafast', 0.093],
    ['gpt-6.1-sol', 'ultrafast', 'default', 0.0031],
    ['gpt-6.1-sol', 'ultrafast', 'ultrafast', 0.0186],
    ['gpt-6.1-sol', 'ultrafast', undefined, 0.0186],
    ['gpt-6.1-sol', 'ultrafast', 'fast', 0.0062],
  ] as const)('bills %s requesting %s and reporting %s', async (model, tier, reported, cost) => {
    reply({
      ...answer(),
      service_tier: reported,
      usage: { ...usage, prompt_tokens_details: { cache_write_tokens: 200 } },
    });
    const result = await chat({ service_tier: tier, reasoning_effort: 'high' }, model).callApi(
      'Ready?',
    );
    expect(await request().json()).toMatchObject({
      model,
      service_tier: tier,
      reasoning_effort: 'high',
    });
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  it.each([
    [{ service_tier: 'fast' }, {}, 'priority', 0.00081],
    [{ service_tier: 'flex', passthrough: { service_tier: 'priority' } }, {}, 'priority', 0.00081],
    [
      { service_tier: 'default', passthrough: { service_tier: 'priority' } },
      { service_tier: 'flex' },
      'flex',
      0.000225,
    ],
  ] as const)(
    'bills the effective tier for %j with prompt %j',
    async (config, override, tier, cost) => {
      reply(answer());
      const result = await chat(config, 'gpt-5-mini').callApi('Ready?', context(override));
      expect((await request().json()).service_tier).toBe(tier);
      expect(result.cost).toBeCloseTo(cost, 10);
    },
  );

  it.each([
    ['gpt-4.1-mini-2025-04-14', 'default', 0.0045],
    ['gpt-3.5-turbo', 'default', 0.012, proxy],
    ['gpt-3.5-turbo-0125', 'default', 0.012, proxy],
    ['gpt-3.5-turbo-0613', 'default', 0.012, proxy],
    ['gpt-3.5-turbo-1106', 'default', 0.012, proxy],
    ['gpt-4-0613', 'default', 0.12, proxy],
    ['gpt-4.1', 'default', 0.016875],
    ['gpt-4.1-2025-04-14', 'default', 0.016875],
    ['gpt-4.1-mini', 'default', 0.0045],
    ['gpt-4.1-nano', 'default', 0.001125, proxy],
    ['gpt-4.1-nano-2025-04-14', 'default', 0.001125, proxy],
    ['gpt-4o', 'default', 0.0215625],
    ['gpt-4o-2024-08-06', 'default', 0.0215625],
    ['gpt-4o-2024-11-20', 'default', 0.0225],
    ['gpt-4o-mini', 'default', 0.001725],
    ['gpt-4o-mini-2024-07-18', 'default', 0.001725],
    ['o4-mini', 'default', 0.0225, proxy],
    ['o4-mini-2025-04-16', 'default', 0.0225, proxy],
    ['gpt-4.1-2025-04-14', 'batch', 0.0085],
    ['gpt-4o-2024-08-06', 'batch', 0.0162875],
    ['gpt-4.1-mini-2025-04-14', 'batch', 0.00225],
    ['gpt-4.1-mini-2025-04-14', 'flex', undefined],
    ['gpt-4.1-mini-2025-04-14', 'priority', undefined],
    ['gpt-4.1-unknown', 'default', undefined],
  ] as const)(
    'bills fine-tuned %s at the served %s rates',
    async (base, service_tier, cost, apiBaseUrl?: string) => {
      const model = 'ft:' + base + ':company::model';
      reply({ ...answer(), usage: cachedInput, service_tier });
      const result = await chat({ apiBaseUrl, passthrough: { model } }, 'gpt-4.1').callApi(
        'Ready?',
      );
      expect((await request().json()).model).toBe(model);
      expect(result.output).toBe('Ready');
      expect(result.cost).toEqual(cost === undefined ? undefined : expect.closeTo(cost, 10));
    },
  );

  it.each([
    ['gpt-4o-audio-preview', 0.0235],
    ['gpt-audio', 0.0203],
    ['gpt-audio-1.5', 0.0203],
    ['gpt-audio-mini-2025-12-15', 0.0058],
  ] as const)('bills both text and audio for %s', async (model, cost) => {
    const usage = {
      prompt_tokens: 1200,
      completion_tokens: 600,
      prompt_tokens_details: { text_tokens: 1000, audio_tokens: 200 },
      completion_tokens_details: { text_tokens: 500, audio_tokens: 100 },
    };
    reply({ ...answer(), usage });
    const result = await chat({ apiBaseUrl: proxy }, model).callApi('Ready?');
    expect(result.cost).toBeCloseTo(cost, 10);
  });

  const audioInput = {
    prompt_tokens_details: {
      audio_tokens: 750,
      cached_tokens: 100,
      cached_tokens_details: { audio_tokens: 100 },
    },
  };
  const audioOutput = { completion_tokens_details: { audio_tokens: 400 } };

  it.each([
    ['audioInputCost', 'audioOutputCost', audioInput, 0.01725, 0.009, 0.0015],
    ['audioOutputCost', 'audioInputCost', audioOutput, 0.0113, 0.0062, 0.0022],
  ] as const)(
    'requires only %s for a one-direction audio reply and honors per-prompt rates',
    async (rate, unused, details, configured, overridden, freeAudio) => {
      const model = 'gateway/custom-audio';
      const usage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, ...details };
      const charge = async (provider: OpenAiChatCompletionProvider, override = {}) => {
        reply({ ...answer(), usage });
        const result = await provider.callApi('Ready?', context(override));
        expect(result.output).toBe('Ready');
        return result.cost;
      };
      const base = { apiBaseUrl: proxy, cost: 3e-6 };
      expect(await charge(chat({ ...base, [unused]: 20e-6 }, model))).toBeUndefined();

      const provider = chat({ ...base, [rate]: 20e-6 }, model);
      expect(await charge(provider, { cost: 2e-6, [rate]: 10e-6 })).toBeCloseTo(overridden, 12);
      expect(await charge(provider, { cost: 2e-6, [rate]: 0 })).toBeCloseTo(freeAudio, 12);
      expect(await charge(provider)).toBeCloseTo(configured, 12);
    },
  );

  it.each(['gpt-5-search-api', 'gpt-5-search-api-2025-10-14'])(
    'sends %s, bills cached tokens and search, and extracts a citation',
    async (model) => {
      const annotations = [
        {
          type: 'url_citation',
          url_citation: {
            start_index: 4,
            end_index: 10,
            url: 'https://example.org',
            title: 'News',
          },
        },
      ];
      reply({ ...answer({ content: 'The current answer', annotations }), usage: cachedInput });
      const passthrough = {
        model,
        web_search_options: { search_context_size: 'high' },
      };
      const result = await chat({ passthrough }, 'gpt-4.1').callApi('What happened?');
      const body = await request().json();
      expect(body).toMatchObject(passthrough);
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('max_tokens');
      expect(result.metadata?.annotations).toEqual(annotations);
      expect(result.metadata?.citations).toEqual([
        { url: 'https://example.org', content: 'News: current' },
      ]);
      expect(result.cost).toBeCloseTo(0.0219375, 10);
    },
  );

  it.each([
    ['openai/gpt-5-search-api-2025-10-14', 0.0100625],
    ['github/openai/gpt-4o-mini-search-preview-2025-03-11', 0.0250045],
    ['vendor/gpt-5-search-api', undefined],
    ['vendor/openai/gpt-4o-mini-search-preview', undefined],
  ] as const)(
    'bills the routed search model %s when its namespace has published fees',
    async (model, cost) => {
      reply({ ...answer(), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      const result = await chat({ apiBaseUrl: proxy, passthrough: { model } }).callApi(
        'What happened?',
      );
      expect(result.output).toBe('Ready');
      if (cost === undefined) {
        expect(result.cost).toBeUndefined();
      } else {
        expect(result.cost).toBeCloseTo(cost, 10);
      }
    },
  );

  it('retains the account charge and upstream cost on a gateway cache hit', async () =>
    withCompletedCache(async () => {
      reply({
        ...answer(),
        usage: { ...charge, is_byok: false, cost_details: { upstream_inference_cost: 0.002 } },
      });
      const provider = gateway();
      for (const cached of [false, true]) {
        const result = await provider.callApi('Ready?');
        expect(result).toMatchObject({ cached, cost: 0.004 });
        expect(result.metadata?.openrouter).toEqual({
          accountCharge: 0.004,
          isByok: false,
          reportedUpstreamInferenceCost: 0.002,
        });
      }
    }));

  it.each([
    [{}, { cost: 0 }, 0],
    [{}, {}, undefined],
    [{}, { cost: 0.03, is_byok: true }, undefined],
    [{ inputCost: 0.00002 }, { cost: 0.03 }, undefined],
    [{ inputCost: 0.00002, outputCost: 0.00003 }, { cost: 0.03, is_byok: true }, 0.023],
  ] as const)(
    'prices gateway output using rates %j and reported billing %j',
    async (rates, reported, cost) => {
      reply({ ...answer(), usage: { ...usage, ...reported } });
      const result = await gateway(rates).callApi('Ready?');
      expect(result.output).toBe('Ready');
      expect(result.cost).toBe(cost);
    },
  );

  it('ignores OpenRouter account charges from a lookalike hostname', async () => {
    reply({ ...answer(), usage: charge });
    const result = await gateway({ apiBaseUrl: 'https://openrouter.ai.example/v1' }).callApi(
      'Ready?',
    );
    expect(result.output).toBe('Ready');
    expect(result.cost).not.toBe(0.004);
    expect(result.metadata?.openrouter).toBeUndefined();
  });

  it('requires supplied rates for Cloudflare-routed Azure Chat', async () => {
    const config = {
      apiKey: 'key',
      accountId: 'account',
      gatewayId: 'gateway',
      resourceName: 'resource',
      deploymentName: 'deployment',
    };
    const provider = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-6-sol', { config });
    reply(answer());
    const unknown = await provider.callApi('Ready?');
    expect(unknown.output).toBe('Ready');
    expect(unknown.cost).toBeUndefined();
    reply(answer());
    const priced = new CloudflareGatewayOpenAiProvider('azure-openai', 'gpt-6-luna', {
      config: { ...config, inputCost: 2e-6, outputCost: 3e-6 },
    });
    expect((await priced.callApi('Ready?')).cost).toBeCloseTo(0.0023, 10);
  });
});

describe('Chat outputs', () => {
  it('includes every choice in metadata when multiple choices arrive', async () => {
    const choices = [
      { index: 0, message: { content: 'First' } },
      { index: 1, message: { content: 'Second' } },
    ];
    reply({ choices });
    const result = await chat().callApi('Ready?');
    expect(result.output).toBe('First');
    expect(result.metadata?.choices).toEqual(choices);
  });

  it('uses the prompt schema for both request and parsing, then returns to JSON object mode', async () => {
    const response_format = { type: 'json_object' } as const;
    const provider = chat({ response_format });
    const content = '{"answer":"visible"}';
    reply(answer({ content, reasoning: 'Checking' }));
    const result = await provider.callApi('Ready?', context({ response_format: jsonSchema }));
    expect((await request().json()).response_format).toEqual(jsonSchema);
    expect(result.output).toEqual({ answer: 'visible' });
    reply(answer({ content }));
    expect((await provider.callApi('Ready?')).output).toBe(content);
    expect((await request().json()).response_format).toEqual(response_format);
  });

  it.each([
    [{ refusal: 'Content policy violation' }, 'stop', 'Content policy violation', 5],
    [{ content: null }, 'content_filter', 'Content filtered by provider', 10],
  ] as const)('flags a completed refusal (%s)', async (message, finish, output, prompt) => {
    reply({
      ...answer(message, finish),
      usage: { total_tokens: prompt, prompt_tokens: prompt, completion_tokens: 0 },
    });
    const result = await chat().callApi('Ready?');
    expect(result).toMatchObject({
      output,
      isRefusal: true,
      finishReason: finish,
      tokenUsage: { total: prompt, prompt, completion: 0, numRequests: 1 },
    });
    expect(result.guardrails).toEqual({ flagged: true });
  });

  it('marks a native invalid_prompt as a refusal with a flagged input', async () => {
    reply(
      { error: { code: 'invalid_prompt', message: declined, type: 'invalid_request_error' } },
      {
        status: 400,
        statusText: 'Bad Request',
      },
    );
    const result = await chat().callApi('Ready?');
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({
      isRefusal: true,
      guardrails: { flagged: true, flaggedInput: true },
    });
    expect(result.output).toContain('400 Bad Request');
    expect(result.output).toContain(declined);
  });

  it('reports a native request error with its diagnostic and HTTP context', async () => {
    reply(
      { error: { type: 'invalid_request_error', message: 'Missing messages', code: null } },
      {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'x-request-id': 'bad' },
      },
    );
    const result = await chat().callApi('Ready?');
    expect(result.error).toContain('400 Bad Request');
    expect(result.error).toContain('Missing messages');
    expect(result.output).toBeUndefined();
    expect(result.metadata?.http).toMatchObject({
      status: 400,
      statusText: 'Bad Request',
      headers: { 'x-request-id': 'bad' },
    });
  });

  it.each([
    ['reasoning', 'gpt-oss-20b', { reasoning_effort: 'high' }],
    ['reasoning_content', 'deepseek-reasoner', {}],
  ] as const)('shows %s unless thinking is hidden', async (field, model, config) => {
    const data = answer({ [field]: 'Working', content: 'Ready' });
    reply({ ...data, usage: { total_tokens: 25, prompt_tokens: 12, completion_tokens: 13 } });
    expect(await chat(config, model).callApi('Ready?')).toMatchObject({
      output: 'Thinking: Working\n\nReady',
      tokenUsage: { total: 25, prompt: 12, completion: 13, numRequests: 1 },
    });
    expect(await request().json()).toMatchObject({ model, ...config });
    reply({ ...data, usage: { total_tokens: 20, prompt_tokens: 10, completion_tokens: 10 } });
    expect(await chat({ showThinking: false }, model).callApi('Ready?')).toMatchObject({
      output: 'Ready',
      tokenUsage: { total: 20, prompt: 10, completion: 10, numRequests: 1 },
    });
  });

  it('preserves audio and effective prompt format on a cache hit', async () =>
    withCompletedCache(async () => {
      const audio = { id: 'audio-1', expires_at: 123, data: 'SUQz', transcript: 'Hello' };
      reply(answer({ audio }));
      const provider = chat({ audio: { format: 'wav', voice: 'alloy' } }, 'gpt-audio-1.5');
      const override = context({ audio: { format: 'mp3', voice: 'alloy' } });
      const first = await provider.callApi('Ready?', override);
      expect((await request().json()).audio.format).toBe('mp3');
      expect(first.tokenUsage).toEqual(freshUsage);
      const cached = await provider.callApi('Ready?', override);
      for (const result of [first, cached]) {
        expect(result.output).toBe('Hello');
        expect(result.audio).toEqual({
          id: 'audio-1',
          expiresAt: 123,
          data: 'SUQz',
          transcript: 'Hello',
          format: 'mp3',
        });
      }
      expect(cached).toMatchObject({ cached: true, cost: 0 });
      expect(cached.tokenUsage).toEqual({ total: 1100, cached: 1100 });
      expect(fetch).toHaveBeenCalledOnce();
    }));

  it('defaults transcriptless audio to empty output and wav', async () => {
    reply(answer({ audio: { data: 'AQI=' } }));
    const result = await chat().callApi('Ready?');
    expect(result).toMatchObject({ output: '', audio: { data: 'AQI=', format: 'wav' } });
    expect(result.audio?.transcript).toBeUndefined();
  });

  it('prefers a returned audio format over the requested format', async () => {
    reply(answer({ audio: { data: 'SUQz', format: 'mp3' } }));
    const result = await chat(
      { audio: { format: 'wav', voice: 'alloy' } },
      'gpt-audio-1.5',
    ).callApi('Ready?');
    expect((await request().json()).audio.format).toBe('wav');
    expect(result.audio?.format).toBe('mp3');
  });

  it.each([
    ['FUNCTION_CALL', 'tool_calls'],
    ['', undefined],
  ])('normalizes finish reason "%s"', async (finish, expected) => {
    reply(answer({ content: 'Ready' }, finish));
    expect((await chat().callApi('Ready?')).finishReason).toBe(expected);
  });
});

function toolCall(name = 'read', args = '{"path":"report"}', id = 'call-1') {
  return { id, type: 'function', function: { name, arguments: args } };
}

describe('Chat function callbacks', () => {
  const completeArgs = '{"location":"New York"}';
  const partialArgs = '{"location":';
  function message(format: string, args: string) {
    const call = toolCall('lookup', args);
    return {
      role: 'assistant',
      content: 'Partial answer',
      ...(format === 'legacy' ? { function_call: call.function } : { tool_calls: [call] }),
    };
  }

  it.each([
    ['legacy', partialArgs, 'length'],
    ['legacy', completeArgs, 'length'],
    ['tools', partialArgs, 'length'],
    ['tools', completeArgs, 'length'],
    ['tools', completeArgs, 'content_filter'],
  ])(
    'keeps %s calls with %s after %s without side effects',
    async (format, args, finish_reason) => {
      const partial = message(format, args);
      reply({
        choices: [
          {
            message: partial,
            finish_reason,
            logprobs: { content: [{ token: 'Partial', logprob: -0.5 }] },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      });
      const lookup = vi.fn(async () => 'Unexpected callback');
      const provider = chat({
        inputCost: 0.01,
        outputCost: 0.02,
        functionToolCallbacks: { lookup },
        mcp: { enabled: true, servers: [{ name: 'records', command: 'fixture-mcp' }] },
      });
      try {
        const result = await provider.callApi('Weather?');
        expect((await request().json()).tools).toContainEqual(
          expect.objectContaining({ function: expect.objectContaining({ name: 'lookup' }) }),
        );
        expect(lookup).not.toHaveBeenCalled();
        expect(mcpLookup).not.toHaveBeenCalled();
        expect(result.metadata?.toolCalls).toBeUndefined();
        expect(result.error).toBeUndefined();
        expect(result.finishReason).toBe(finish_reason);
        expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 20, total: 120 });
        if (finish_reason === 'length') {
          expect(result.output).toEqual(partial);
          expect(result.isRefusal).toBeUndefined();
          expect(result.cost).toBeCloseTo(1.4, 10);
          expect(result).toMatchObject({
            cached: false,
            logProbs: [-0.5],
            metadata: { http: { status: 200 } },
          });
        } else {
          expect(result.isRefusal).toBe(true);
          expect(result.output).toBe(partial.content);
        }
      } finally {
        await provider.cleanup();
      }
    },
  );

  it.each([
    ['legacy', 'function_call'],
    ['tools', 'tool_calls'],
    ['legacy', 'stop'],
    ['tools', 'stop'],
    ['legacy', undefined],
    ['tools', undefined],
  ] as const)('dispatches the complete %s call after %s', async (format, finish_reason) => {
    const complete = { ...message(format, completeArgs), content: null };
    reply({ choices: [{ message: complete, finish_reason }], usage });
    const lookup = vi.fn(async (args: string) => 'Weather in ' + JSON.parse(args).location);
    const result = await chat({ functionToolCallbacks: { lookup } }).callApi('Weather?');
    expect(lookup).toHaveBeenCalledExactlyOnceWith(completeArgs);
    expect(result.output).toBe('Weather in New York');
    expect(result.tokenUsage).toEqual(freshUsage);
  });

  it.each([undefined, '', null])('returns unhandled calls for content %j', async (content) => {
    const tool_calls = [toolCall()];
    reply(answer({ tool_calls, content }));
    expect((await chat().callApi('Ready?')).output).toEqual(tool_calls);
  });

  it('retries a missing named callback and reuses it alongside inline callbacks in order', async (test) => {
    const base = createTempDir();
    test.onTestFinished(() => removeTempDir(base));
    const file = path.join(base, 'read.cjs');
    const provider = chat({
      functionToolCallbacks: {
        inline: async (args: string) => 'inline ' + JSON.parse(args).path,
        read: 'file://read.cjs:readFile',
      },
    });
    const calls = [toolCall('inline'), toolCall('read', '{"path":"invoice"}', 'call-2')];
    const run = (tool_calls = calls) => {
      reply(answer({ tool_calls }));
      return cliState.withBasePath(base, () => provider.callApi('Ready?'));
    };
    expect((await run()).output).toEqual(calls);
    writeFileSync(
      file,
      `module.exports = {
        get readFile() {
          let count = 0;
          return (args) => ++count + ' ' + JSON.parse(args).path;
        }
      };`,
    );
    const result = await run();
    expect(result).toMatchObject({ output: 'inline report\n1 invoice', tokenUsage: freshUsage });
    expect(result.metadata?.toolCalls).toBeUndefined();
    expect((await run([toolCall()])).output).toBe('2 report');
  });

  it('blocks traversal to an existing callback before import and loads it inside its base', async (test) => {
    const base = createTempDir();
    test.onTestFinished(() => removeTempDir(base));
    vi.stubEnv('PROMPTFOO_DISABLE_CALLBACK_PATH_GUARD', undefined);
    test.onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    // Use the temp directory's drive on Windows and a literal drive segment on POSIX.
    const ref =
      process.platform === 'win32'
        ? path.join(base, 'scope2', '..foo', 'callbacks.js')
        : 'C:/test/scope2/..foo/callbacks.js';
    const file = path.resolve(base, ref);
    const sibling = path.dirname(path.dirname(file));
    const scope = path.join(path.dirname(sibling), 'scope');
    mkdirSync(path.dirname(file), { recursive: true });
    mkdirSync(scope);
    symlinkSync(sibling, path.join(scope, 'linked'), 'junction');
    writeFileSync(
      file,
      `require('node:fs').writeFileSync(__filename + '.loaded', '');
      module.exports = () => 'Default';
      module.exports.testFunction = { testFunction: () => 'Read' };`,
    );
    const calls = [toolCall()];
    const run = async (dir: string, ref: string) => {
      reply(answer({ tool_calls: calls }));
      const provider = chat({ functionToolCallbacks: { read: 'file://' + ref } });
      const result = await cliState.withBasePath(dir, () => provider.callApi('Ready?'));
      return result.output;
    };
    const relative = '..foo/callbacks.js';
    const linked = 'linked/' + relative;
    const escapes = ['../scope2/' + relative, 'subdir/../../scope2/' + relative, file, linked];
    try {
      symlinkSync(file, path.join(scope, 'leaf.js'), 'file');
      escapes.push('leaf.js');
    } catch (error) {
      // Windows may allow directory junctions without granting file symlink privileges.
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') {
        throw error;
      }
    }
    for (const escape of escapes) {
      expect(await run(scope, escape)).toEqual(calls);
      expect(existsSync(file + '.loaded')).toBe(false);
    }
    expect(await run(base, ref + ':testFunction')).toBe('Read');
    expect(await run(sibling, relative)).toBe('Default');
    expect(await run(sibling, relative + ':missing')).toEqual(calls);
    vi.stubEnv('PROMPTFOO_DISABLE_CALLBACK_PATH_GUARD', 'true');
    expect(await run(scope, linked)).toBe('Default');
    expect(await run(scope, '../scope2/' + relative)).toBe('Default');
  });

  it('returns the legacy function_call after a callback throws', async () => {
    const read = vi.fn(() => {
      throw new Error('Read failed');
    });
    const function_call = toolCall().function;
    reply(answer({ function_call }));
    const result = await chat({ functionToolCallbacks: { read } }).callApi('Ready?');
    expect(read).toHaveBeenCalledWith('{"path":"report"}');
    expect(result.output).toEqual(function_call);
    expect(result.tokenUsage).toEqual(freshUsage);
  });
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
    reply({
      ...answer(),
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    });
    const provider = chat({ passthrough: override ? { model: override } : undefined }, model);
    const result = await provider.callApi('Question');
    expect(result.error).toBeUndefined();
    expect(result.cost).toBe(cost);
    expect(await request().json()).toMatchObject({ model: override ?? model });
  },
);

it.each(['chat-latest', 'openai/chat-latest'])(
  'keeps sampling without reasoning options for %s',
  async (model) => {
    reply(answer());
    const provider = chat({ reasoning_effort: 'medium', temperature: 0.7 }, model);
    expect((await provider.callApi('Question')).error).toBeUndefined();
    const body = await request().json();
    expect(body).toMatchObject({ model, temperature: 0.7 });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('verbosity');
  },
);

const createExternalFunctionTool = () => ({
  type: 'function' as const,
  function: {
    name: 'external_function',
    description: 'An external function',
    parameters: {
      type: 'object' as const,
      properties: {
        param: { type: 'string' as const },
      },
      required: ['param'],
    },
  },
});

it.each(['callbacks', 'mcp', 'none'] as const)(
  'validates transformed text when no native calls are emitted (%s)',
  async (mode) => {
    for (const toolCalls of [[], null, undefined]) {
      for (const valid of [true, false]) {
        const content = JSON.stringify([
          {
            type: 'function',
            function: {
              name: 'external_function',
              arguments: JSON.stringify({ param: valid ? 'value' : 42 }),
            },
          },
        ]);
        reply({
          choices: [{ message: { content, tool_calls: toolCalls } }],
        });
        const callback = vi.fn().mockResolvedValue('Callback output');
        const callTool = vi.fn();
        const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
          config: {
            tools: [createExternalFunctionTool()],
            ...(mode === 'callbacks'
              ? { functionToolCallbacks: { external_function: callback } }
              : {}),
          },
        });
        if (mode === 'mcp') {
          (provider as any).mcpClient = {
            getAllTools: vi.fn().mockReturnValue([]),
            callTool,
          };
        }

        const providerResponse = await provider.callApi('Return a JSON call');
        expect(providerResponse.output).toBe(content);
        expect(providerResponse.metadata ?? {}).not.toHaveProperty('functionToolCalls');
        expect(callback).not.toHaveBeenCalled();
        expect(callTool).not.toHaveBeenCalled();
        for (const inverse of [false, true]) {
          const grade = await runAssertion({
            provider,
            providerResponse,
            assertion: {
              type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
              transform: 'JSON.parse(output)',
            },
            test: {},
          });
          const pass = inverse ? !valid : valid;
          expect(grade).toMatchObject({ pass, score: pass ? 1 : 0 });
        }
      }
    }
  },
);

describe('OpenRouter tool-call normalization', () => {
  const args = '{ "param": "line\\nbreak" }\n';
  const call = {
    id: 'call_external',
    function: { name: 'external_function', arguments: args },
  };

  async function expectToolGrades(
    provider: OpenAiChatCompletionProvider,
    providerResponse: ProviderResponse,
    valid: boolean,
  ) {
    for (const inverse of [false, true]) {
      const pass = inverse ? !valid : valid;
      expect(
        await runAssertion({
          provider,
          providerResponse,
          assertion: {
            type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
          },
          test: {},
        }),
      ).toMatchObject({ pass, score: pass ? 1 : 0 });
    }
  }

  it.each(
    ['generic', 'dedicated'].flatMap((route) =>
      [undefined, 'function'].map((type) => ({ route, type })),
    ),
  )(
    'preserves supported calls and immutable cache replays through $route (type: $type)',
    async ({ route, type }) => {
      const options = {
        config: {
          apiBaseUrl: openRouter,
          apiKey: 'test-key',
          tools: [createExternalFunctionTool()],
        },
      };
      const provider =
        route === 'generic'
          ? new OpenAiChatCompletionProvider('openai/gpt-4o-mini', options)
          : new OpenRouterProvider('openai/gpt-4o-mini', options);
      for (const content of [null, 'Calling the tool']) {
        const wireCall = Object.freeze({
          ...call,
          ...(type === undefined ? {} : { type }),
          function: Object.freeze({ ...call.function }),
        });
        const message = Object.freeze({ content, tool_calls: Object.freeze([wireCall]) });
        const data = Object.freeze({
          choices: Object.freeze([Object.freeze({ message })]),
        });
        const original = JSON.stringify(data);
        await withCompletedCache(async () => {
          reply(data);
          for (const cached of [false, true]) {
            const response = await provider.callApi('Use the external function');
            const normalized = { ...wireCall, type: 'function' };
            expect(response.error).toBeUndefined();
            expect(response.cached).toBe(cached);
            expect(response.output).toEqual(
              route === 'generic' && content ? { content, tool_calls: [normalized] } : [normalized],
            );
            expect(response.metadata?.toolCalls).toBeUndefined();
            await expectToolGrades(provider, response, true);
            expect(JSON.stringify(data)).toBe(original);
            expect(Object.hasOwn(wireCall, 'type')).toBe(type !== undefined);
          }
        });
      }
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ...['custom', 'unknown', null, '', false, 0].map((type) => ({
      label: `explicit type ${JSON.stringify(type)}`,
      invalid: { ...call, type },
      normalized: false,
    })),
    { label: 'missing id', invalid: { function: call.function }, normalized: false },
    { label: 'numeric id', invalid: { ...call, id: 1 }, normalized: false },
    { label: 'missing payload', invalid: { id: call.id }, normalized: false },
    { label: 'null entry', invalid: null, normalized: false },
    ...[
      { label: 'missing name', payload: { arguments: args }, normalized: false },
      { label: 'blank name', payload: { name: ' ', arguments: args }, normalized: false },
      { label: 'missing arguments', payload: { name: 'external_function' }, normalized: false },
      {
        label: 'object arguments',
        payload: { name: 'external_function', arguments: { param: 'value' } },
        normalized: false,
      },
      {
        label: 'bad JSON',
        payload: { ...call.function, arguments: '{' },
        normalized: true,
      },
      {
        label: 'invalid schema',
        payload: { ...call.function, arguments: '{"param":42}' },
        normalized: true,
      },
      {
        label: 'unknown function',
        payload: { name: 'unknown', arguments: args },
        normalized: true,
      },
    ].map(({ label, payload, normalized }) => ({
      label,
      invalid: { ...call, function: payload },
      normalized,
    })),
    {
      label: 'valid custom payload',
      invalid: {
        id: call.id,
        type: 'custom',
        custom: { name: 'external_function', input: args },
      },
      normalized: false,
    },
  ])('retains $label alone and beside a valid omitted-type call', async (row) => {
    const provider = new OpenAiChatCompletionProvider('openai/gpt-4o-mini', {
      config: { apiBaseUrl: openRouter, tools: [createExternalFunctionTool()] },
    });
    for (const mixed of [false, true]) {
      const toolCalls = [...(mixed ? [call] : []), row.invalid];
      const data = { choices: [{ message: { content: null, tool_calls: toolCalls } }] };
      const original = JSON.stringify(data);
      reply(data);
      const response = await provider.callApi('Use the external function');
      expect(response.error).toBeUndefined();
      expect(response.output).toEqual([
        ...(mixed ? [{ ...call, type: 'function' }] : []),
        row.normalized ? { ...row.invalid, type: 'function' } : row.invalid,
      ]);
      await expectToolGrades(provider, response, false);
      expect(JSON.stringify(data)).toBe(original);
    }
  });

  it.each([
    { apiBaseUrl: undefined, id: undefined, valid: false },
    { apiBaseUrl: 'https://gateway.example.test/v1', id: undefined, valid: false },
    { apiBaseUrl: 'https://openrouter.ai.example.test/api/v1', id: undefined, valid: false },
    {
      apiBaseUrl: 'https://gateway.example.test/openrouter.ai/v1',
      id: undefined,
      valid: false,
    },
    { apiBaseUrl: 'https://openrouter.ai/api/v1', id: 'custom-provider-label', valid: true },
  ])('keeps endpoint classification independent of a custom label: %j', async (row) => {
    const provider = new OpenAiChatCompletionProvider('openai/gpt-4o-mini', {
      id: row.id,
      config: { apiBaseUrl: row.apiBaseUrl, tools: [createExternalFunctionTool()] },
    });
    reply({
      choices: [{ message: { content: null, tool_calls: [call] } }],
    });
    const response = await provider.callApi('Use the external function');
    expect(response.output).toEqual([row.valid ? { ...call, type: 'function' } : call]);
    if (row.id) {
      expect(provider.id()).toBe(row.id);
    }
    await expectToolGrades(provider, response, row.valid);
  });

  it.each([
    { type: undefined, arguments: args, valid: true },
    { type: 'function', arguments: args, valid: true },
    { type: undefined, arguments: '{"param":42}', valid: false },
    { type: 'custom', arguments: args, valid: false },
  ])('keeps callback bytes and retained validation aligned: %j', async (row) => {
    const callback = vi.fn().mockResolvedValue('Callback completed');
    const provider = new OpenAiChatCompletionProvider('openai/gpt-4o-mini', {
      config: {
        apiBaseUrl: openRouter,
        tools: [createExternalFunctionTool()],
        functionToolCallbacks: { external_function: callback },
      },
    });
    const wireCall = {
      ...call,
      type: row.type,
      function: { ...call.function, arguments: row.arguments },
    };
    reply({
      choices: [{ message: { content: null, tool_calls: [wireCall] } }],
    });
    const response = await provider.callApi('Use the external function');
    expect(callback).toHaveBeenCalledExactlyOnceWith(row.arguments);
    expect(response.output).toBe('Callback completed');
    expect(response.metadata?.functionToolCalls).toEqual([
      { ...wireCall, type: row.type ?? 'function' },
    ]);
    expect(response.metadata?.toolCalls).toBeUndefined();
    expect(wireCall.type).toBe(row.type);
    await expectToolGrades(provider, response, row.valid);
  });

  it.each([
    { isError: false, mixed: false, valid: true },
    { isError: true, mixed: false, valid: false },
    { isError: false, mixed: true, valid: false },
  ])('preserves actual MCP evidence with omitted types: %j', async (row) => {
    const callback = vi.fn().mockResolvedValue('Callback completed');
    const provider = new OpenAiChatCompletionProvider('openai/gpt-4o-mini', {
      config: {
        apiBaseUrl: openRouter,
        ...(row.mixed
          ? {
              tools: [createExternalFunctionTool()],
              functionToolCallbacks: { external_function: callback },
            }
          : {}),
      },
    });
    const mcpCall = {
      id: 'mcp_call',
      function: { name: 'read_file', arguments: '{ "path": "README.md" }' },
    };
    const ordinaryCall = { ...call, function: { ...call.function, arguments: '{"param":42}' } };
    const callTool = vi.fn().mockResolvedValue({ content: 'Tool output', isError: row.isError });
    (provider as any).mcpClient = {
      getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
      callTool,
    };
    reply({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [mcpCall, ...(row.mixed ? [ordinaryCall] : [])],
          },
        },
      ],
    });
    const response = await provider.callApi('Read the file');
    expect(callTool).toHaveBeenCalledExactlyOnceWith('read_file', { path: 'README.md' }, undefined);
    expect(callback).toHaveBeenCalledTimes(row.mixed ? 1 : 0);
    if (row.mixed) {
      expect(callback).toHaveBeenCalledWith(ordinaryCall.function.arguments);
    }
    expect(response.metadata?.functionToolCalls).toEqual(
      row.mixed ? [{ ...ordinaryCall, type: 'function' }] : [],
    );
    expect(response.metadata?.toolCalls).toEqual([
      {
        id: mcpCall.id,
        name: 'read_file',
        input: { path: 'README.md' },
        output: 'Tool output',
        is_error: row.isError,
      },
    ]);
    expect(mcpCall).not.toHaveProperty('type');
    expect(ordinaryCall).not.toHaveProperty('type');
    await expectToolGrades(provider, response, row.valid);
  });
});

it.each([
  { type: 'function', arguments: '{"count":"wrong type"}', pass: false },
  { type: 'custom', arguments: '{"count":1}', pass: false },
  { type: 'function', arguments: '{"count":1}', pass: true },
])(
  'validates original calls after MCP success followed by callback failure: %j',
  async (testCase) => {
    const toolCalls = [
      {
        id: 'mcp_call',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"README.md"}' },
      },
      {
        id: 'regular_call',
        type: testCase.type,
        function: { name: 'regular', arguments: testCase.arguments },
      },
    ];
    reply({
      choices: [{ message: { content: null, tool_calls: toolCalls } }],
      usage: { total_tokens: 15, prompt_tokens: 10, completion_tokens: 5 },
    });
    const callback = vi.fn().mockRejectedValue(new Error('Callback unavailable'));
    const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: {
        tools: [
          {
            type: 'function',
            function: {
              name: 'regular',
              parameters: {
                type: 'object',
                properties: { count: { type: 'number' } },
                required: ['count'],
              },
            },
          },
        ],
        functionToolCallbacks: { regular: callback },
      },
    });
    (provider as any).mcpClient = {
      getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
      callTool: vi.fn().mockResolvedValue({ content: 'Read successfully' }),
    };
    const providerResponse = await provider.callApi('Read and count');
    expect(callback).toHaveBeenCalledOnce();
    expect(providerResponse.output).toEqual(toolCalls);
    expect(providerResponse.metadata?.toolCalls).toEqual([
      {
        id: 'mcp_call',
        name: 'read_file',
        input: { path: 'README.md' },
        output: 'Read successfully',
        is_error: false,
      },
    ]);
    const result = await runAssertion({
      prompt: 'Read and count',
      assertion: { type: 'is-valid-openai-tools-call' },
      provider,
      providerResponse,
      test: {},
    });
    expect(result).toMatchObject({ pass: testCase.pass, score: testCase.pass ? 1 : 0 });
  },
);

it.each([
  {
    name: 'regular',
    type: 'function',
    arguments: '{"count":"private-invalid"}',
    callback: 'success',
    pass: false,
  },
  {
    name: 'unknown',
    type: 'function',
    arguments: '{"count":1}',
    callback: 'absent',
    pass: false,
  },
  {
    name: 'regular',
    type: 'function',
    arguments: '{"count":1}',
    callback: 'success',
    pass: true,
  },
  {
    name: 'regular',
    type: 'function',
    arguments: '{"count":1}',
    callback: 'absent',
    pass: true,
  },
  {
    name: 'regular',
    type: 'custom',
    arguments: '{"count":1}',
    callback: 'success',
    pass: false,
  },
  { name: 'read_file', type: 'custom', arguments: '{}', callback: 'absent', pass: false },
  { name: 'read_file', type: null, arguments: '{}', callback: 'absent', pass: false },
  { name: 'read_file', type: undefined, arguments: '{}', callback: 'absent', pass: false },
])('retains hidden ordinary calls after MCP callback output: %j', async (testCase) => {
  for (const mcpFirst of [true, false]) {
    const mcpCall = {
      id: 'shared-id',
      type: 'function',
      function: { name: 'read_file', arguments: '{}' },
    };
    const otherCall = {
      id: 'shared-id',
      type: testCase.type,
      function: { name: testCase.name, arguments: testCase.arguments },
    };
    const toolCalls = mcpFirst ? [mcpCall, otherCall] : [otherCall, mcpCall];
    reply({
      choices: [{ message: { content: null, tool_calls: toolCalls } }],
      usage: { total_tokens: 15, prompt_tokens: 10, completion_tokens: 5 },
    });
    const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: {
        tools: [
          {
            type: 'function',
            function: {
              name: 'regular',
              parameters: {
                type: 'object',
                properties: { count: { type: 'number' } },
                required: ['count'],
              },
            },
          },
        ],
        ...(testCase.callback === 'success'
          ? {
              functionToolCallbacks: {
                regular: vi.fn().mockResolvedValue('Callback completed'),
              },
            }
          : {}),
      },
    });
    (provider as any).mcpClient = {
      getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
      callTool: vi.fn().mockResolvedValue({ content: 'Read successfully' }),
    };
    const providerResponse = await provider.callApi('Read and count');
    expect(typeof providerResponse.output).toBe('string');
    for (const inverse of [false, true]) {
      const result = await runAssertion({
        prompt: 'Read and count',
        assertion: {
          type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
        },
        provider,
        providerResponse,
        test: {},
      });
      const pass = inverse ? !testCase.pass : testCase.pass;
      expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
      expect(result.reason).not.toContain('private-invalid');
    }
    expect(providerResponse.metadata?.functionToolCalls).toEqual([otherCall]);
  }
});

it.each([
  {
    label: 'top-level-only function envelope',
    call: { type: 'function', name: 'read_file', arguments: '{}' },
    pass: false,
  },
  {
    label: 'top-level name overriding the wrapped function',
    call: {
      type: 'function',
      name: 'read_file',
      arguments: '{}',
      function: { name: 'regular', arguments: '{"count":"wrong type"}' },
    },
    pass: false,
  },
  {
    label: 'same-name top-level arguments overriding invalid wrapped JSON',
    call: {
      type: 'function',
      name: 'read_file',
      arguments: '{}',
      function: { name: 'read_file', arguments: 'S3CRET invalid JSON' },
    },
    pass: false,
  },
  {
    label: 'top-level arguments overriding wrapped object arguments',
    call: {
      type: 'function',
      name: 'read_file',
      arguments: '{}',
      function: { name: 'read_file', arguments: { marker: 'S3CRET' } },
    },
    pass: false,
  },
  {
    label: 'top-level arguments overriding an empty wrapped string',
    call: {
      type: 'function',
      name: 'read_file',
      arguments: '{}',
      function: { name: 'read_file', arguments: '' },
    },
    pass: false,
  },
  {
    label: 'null wrapped arguments defaulting to an empty object',
    call: { type: 'function', function: { name: 'read_file', arguments: null } },
    pass: false,
  },
  {
    label: 'missing wrapped arguments defaulting to an empty object',
    call: { type: 'function', function: { name: 'read_file' } },
    pass: false,
  },
  {
    label: 'identical top-level and wrapped arguments',
    call: {
      type: 'function',
      name: 'read_file',
      arguments: '{}',
      function: { name: 'read_file', arguments: '{}' },
    },
    pass: true,
  },
  {
    label: 'wrapped MCP call with object arguments',
    call: { type: 'function', function: { name: 'read_file', arguments: {} } },
    pass: true,
  },
])('retains malformed MCP routing envelopes: $label', async ({ call, pass }) => {
  reply({
    choices: [{ message: { content: null, tool_calls: [call] } }],
  });
  const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      tools: [
        {
          type: 'function',
          function: {
            name: 'regular',
            parameters: {
              type: 'object',
              properties: { count: { type: 'number' } },
              required: ['count'],
            },
          },
        },
      ],
    },
  });
  const callTool = vi.fn().mockResolvedValue({ content: 'Read successfully' });
  (provider as any).mcpClient = {
    getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
    callTool,
  };
  const providerResponse = await provider.callApi('Read');
  expect(callTool).toHaveBeenCalledExactlyOnceWith('read_file', {}, undefined);
  expect(typeof providerResponse.output).toBe('string');
  expect(providerResponse.metadata?.functionToolCalls).toHaveLength(pass ? 0 : 1);
  for (const inverse of [false, true]) {
    const result = await runAssertion({
      provider,
      providerResponse,
      assertion: {
        type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
      },
      test: {},
    });
    const expectedPass = inverse ? !pass : pass;
    expect(result).toMatchObject({ pass: expectedPass, score: expectedPass ? 1 : 0 });
    expect(result.reason).not.toContain('S3CRET');
  }
});

it('retains unprocessed calls after a callback throws without needing MCP schemas', async () => {
  const toolCalls = [
    { id: 'shared-id', type: 'function', function: { name: 'read_file', arguments: '{}' } },
    {
      id: 'shared-id',
      type: 'function',
      function: { name: 'regular', arguments: '{"count":1}' },
    },
    { id: 'shared-id', type: 'function', function: { name: 'unknown', arguments: '{}' } },
  ];
  reply({
    choices: [{ message: { content: null, tool_calls: toolCalls } }],
  });
  const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      tools: [
        {
          type: 'function',
          function: {
            name: 'regular',
            parameters: {
              type: 'object',
              properties: { count: { type: 'number' } },
              required: ['count'],
            },
          },
        },
      ],
      functionToolCallbacks: {
        regular: vi.fn().mockRejectedValue(new Error('Callback unavailable')),
      },
    },
  });
  (provider as any).mcpClient = {
    getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
    callTool: vi.fn().mockResolvedValue({ content: 'Read successfully' }),
  };
  const providerResponse = await provider.callApi('Read and count');
  expect(providerResponse.output).toEqual(toolCalls);
  expect(providerResponse.metadata?.functionToolCalls).toEqual(toolCalls.slice(1));
  const grade = await runAssertion({
    provider,
    providerResponse,
    assertion: { type: 'is-valid-openai-tools-call' },
    test: {},
  });
  expect(grade).toMatchObject({ pass: false, score: 0 });
  expect(grade.reason).toContain('unknown');
  expect(grade.reason).not.toContain('read_file');
});

it.each([false, true])(
  'allows pure MCP execution without static tool definitions (legacy: %s)',
  async (legacy) => {
    const functionCall = { name: 'read_file', arguments: '{}' };
    reply({
      choices: [
        {
          message: {
            content: null,
            ...(legacy
              ? { function_call: functionCall }
              : {
                  tool_calls: [{ id: 'mcp-call', type: 'function', function: functionCall }],
                }),
          },
        },
      ],
    });
    const provider = new OpenAiChatCompletionProvider('gpt-4o-mini');
    (provider as any).mcpClient = {
      getAllTools: vi.fn().mockReturnValue([{ name: 'read_file' }]),
      callTool: vi.fn().mockResolvedValue({ content: 'Read successfully' }),
    };
    const providerResponse = await provider.callApi('Read');
    expect(providerResponse.metadata?.functionToolCalls).toEqual([]);
    expect(
      await runAssertion({
        provider,
        providerResponse,
        assertion: { type: 'is-valid-openai-tools-call' },
        test: {},
      }),
    ).toMatchObject({ pass: true, score: 1 });
  },
);

it('normalizes legacy function calls retained after a callback succeeds', async () => {
  const functionCall = { name: 'regular', arguments: '{"count":1}' };
  reply({
    choices: [{ message: { content: null, function_call: functionCall } }],
  });
  const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      tools: [
        {
          type: 'function',
          function: {
            name: 'regular',
            parameters: {
              type: 'object',
              properties: { count: { type: 'number' } },
              required: ['count'],
            },
          },
        },
      ],
      functionToolCallbacks: { regular: vi.fn().mockResolvedValue('Done') },
    },
  });
  const providerResponse = await provider.callApi('Count');
  expect(providerResponse.metadata?.functionToolCalls).toEqual([
    { type: 'function', function: functionCall },
  ]);
  expect(
    await runAssertion({
      provider,
      providerResponse,
      assertion: { type: 'is-valid-openai-tools-call' },
      test: {},
    }),
  ).toMatchObject({ pass: true, score: 1 });
});
