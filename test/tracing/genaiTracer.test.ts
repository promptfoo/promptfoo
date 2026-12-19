import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import {
  extractProviderResponseAttributes,
  getTraceparent,
  withGenAISpan,
  withGenAIToolSpan,
} from '../../src/tracing/genaiTracer';
import { withTargetSpan, withTracedProviderCall } from '../../src/tracing/targetTracer';
import { mockHttp } from '../providers/mockHttp';
import { installTracerSpy } from '../providers/openai/tracing';
import { createDeferred } from '../util/utils';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';

import type {
  GenAISpanContext,
  GenAISpanResult,
  GenAIToolSpanContext,
} from '../../src/tracing/genaiTracer';

const { OK, ERROR } = SpanStatusCode;
const request = {
  system: 'openai',
  operationName: 'chat',
  model: 'gpt-4',
  providerId: 'openai:gpt-4',
} satisfies GenAISpanContext;
const key = 'sk-abcdefghijklmnopqrstuvwxyz';
const token = 'secret-token-value-12345678901234567890';
let spans: ReadableSpan[];
beforeEach(() => {
  spans = installTracerSpy();
});

function finished(name?: string) {
  const found = name ? spans.filter((s) => s.name === name) : spans;
  expect(found, name).toHaveLength(1);
  return found[0];
}

function traceparent(span: ReadableSpan) {
  const { traceId, spanId } = span.spanContext();
  return `00-${traceId}-${spanId}-01`;
}

function expectParent(child: ReadableSpan, parent: ReadableSpan) {
  const { traceId, spanId } = parent.spanContext();
  expect(child.parentSpanContext).toMatchObject({ traceId, spanId });
  expect(child.spanContext().traceId).toBe(traceId);
}

function exception(span: ReadableSpan) {
  return span.events.find((event) => event.name === 'exception')?.attributes;
}

describe('inference spans', () => {
  async function emit(options: Partial<GenAISpanContext>, response: GenAISpanResult = {}) {
    const value = await withGenAISpan(
      { ...request, ...options },
      async () => response,
      (result) => result,
    );
    expect(value).toBe(response);
    return finished();
  }

  it('distinguishes the requested model and parameters from the returned model, ID and finish reasons', async () => {
    const span = await emit(
      {
        openaiApiType: 'responses',
        topK: 40,
        evalId: 'eval-123',
        testIndex: 0,
        promptLabel: 'summarize',
      },
      {
        responseModel: 'gpt-4-0613',
        responseId: 'chatcmpl-123',
        tokenUsage: { completionDetails: { reasoning: 25 } },
        finishReasons: ['stop', 'length'],
      },
    );
    expect(span).toMatchObject({
      name: 'chat gpt-4',
      kind: SpanKind.CLIENT,
      status: { code: OK },
      attributes: {
        'gen_ai.provider.name': 'openai',
        'gen_ai.operation.name': 'chat',
        'openai.api.type': 'responses',
        'gen_ai.request.model': 'gpt-4',
        'gen_ai.request.top_k': 40,
        'promptfoo.provider.id': 'openai:gpt-4',
        'promptfoo.eval.id': 'eval-123',
        'promptfoo.test.index': 0,
        'promptfoo.prompt.label': 'summarize',
        'gen_ai.response.model': 'gpt-4-0613',
        'gen_ai.response.id': 'chatcmpl-123',
        'gen_ai.usage.reasoning.output_tokens': 25,
        'gen_ai.response.finish_reasons': ['stop', 'length'],
      },
    });
    expect(span.attributes).not.toHaveProperty('gen_ai.system');
  });

  it.each([
    ['alibaba', 'alibaba_cloud'],
    ['bedrock', 'aws.bedrock'],
    ['azure', 'azure.ai.openai'],
    ['vertex', 'gcp.vertex_ai'],
    ['vertex:anthropic', 'gcp.vertex_ai'],
    ['mistral', 'mistral_ai'],
    ['watsonx', 'ibm.watsonx.ai'],
    ['custom-provider', 'custom-provider'],
  ])('identifies %s as %s', async (system, expected) => {
    const { attributes } = await emit({ system, openaiApiType: 'responses' });
    expect(attributes['gen_ai.provider.name']).toBe(expected);
    expect(attributes).not.toHaveProperty('openai.api.type');
  });

  it.each([
    ['Support Agent', undefined],
    ['gpt-4', 'gpt-4'],
  ])('separates a named agent from model input %s', async (model, expected) => {
    const span = await emit({ operationName: 'invoke_agent', agentName: 'Support Agent', model });
    expect(span.name).toBe('invoke_agent Support Agent');
    expect(span.attributes['gen_ai.operation.name']).toBe('invoke_agent');
    expect(span.attributes['gen_ai.agent.name']).toBe('Support Agent');
    expect(span.attributes['gen_ai.request.model']).toBe(expected);
  });

  it('separates a live coalesced request from usage already charged to a peer', async () => {
    const result = extractProviderResponseAttributes({
      cached: true,
      cacheHit: false,
      tokenUsage: { prompt: 10, completion: 5, total: 15, cached: 15 },
    });
    const { attributes } = await emit({}, result);
    expect(attributes).toMatchObject({
      'promptfoo.cache_hit': false,
      'promptfoo.usage.cached_response_tokens': 15,
    });
    expect(attributes).not.toHaveProperty('gen_ai.usage.cache_read.input_tokens');
  });
  it('omits unknown cache status from the provider attributes', () => {
    expect(extractProviderResponseAttributes({}).cacheHit).toBeUndefined();
  });

  it.each([
    [undefined, 150],
    [false, 20],
  ] as const)('resolves a provider hit with extractor cacheHit=%s', async (cacheHit, cached) => {
    const response = {
      cached: true,
      tokenUsage: { cached, completionDetails: { acceptedPrediction: 10, rejectedPrediction: 5 } },
    };
    await withGenAISpan(
      request,
      async () => response,
      ({ tokenUsage }) => ({ cacheHit, tokenUsage }),
    );
    const { attributes } = finished();
    const hit = cacheHit === undefined;
    expect(attributes).toMatchObject({
      'promptfoo.cache_hit': hit,
      'promptfoo.usage.accepted_prediction_tokens': 10,
      'promptfoo.usage.rejected_prediction_tokens': 5,
    });
    expect(attributes['promptfoo.usage.cached_response_tokens']).toBe(hit ? 150 : undefined);
    expect(attributes['gen_ai.usage.cache_read.input_tokens']).toBe(hit ? undefined : 20);
    expect(attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
  });

  it.each([true, false])(
    'distinguishes provider cache details from the legacy count on cacheHit=%s',
    async (cacheHit) => {
      const { attributes } = await emit(
        {},
        {
          cacheHit,
          tokenUsage: {
            cached: 3000,
            completionDetails: { cacheReadInputTokens: 500, cacheCreationInputTokens: 40 },
          },
        },
      );
      expect(attributes['promptfoo.usage.cached_response_tokens']).toBe(
        cacheHit ? 3000 : undefined,
      );
      expect(attributes['gen_ai.usage.cache_read.input_tokens']).toBe(500);
      expect(attributes['gen_ai.usage.cache_creation.input_tokens']).toBe(40);
    },
  );

  it('parents a nested embedding to the active Azure inference without result extractors', async () => {
    const response = { embedding: [1, 0] };
    const result = await withGenAISpan({ ...request, system: 'azure' }, () =>
      withGenAISpan({ ...request, operationName: 'embedding' }, async () => response),
    );
    expect(result).toBe(response);
    const parent = finished('chat gpt-4');
    const child = finished('embeddings gpt-4');
    expect(spans).toHaveLength(2);
    expect(parent.attributes['gen_ai.provider.name']).toBe('azure.ai.openai');
    expect(child.attributes).toMatchObject({
      'gen_ai.provider.name': 'openai',
      'gen_ai.operation.name': 'embeddings',
    });
    expect(parent.status.code).toBe(OK);
    expect(child.status.code).toBe(OK);
    expectParent(child, parent);
  });

  it('exports a failed span for a returned provider error', async () => {
    const response = { error: 'provider unavailable' };
    expect(await withGenAISpan(request, async () => response)).toBe(response);
    expect(finished()).toMatchObject({
      status: { code: ERROR, message: 'provider unavailable' },
      attributes: { 'error.type': 'provider_error' },
    });
  });

  it.each([
    [new TypeError('invalid request'), 'TypeError', 'invalid request'],
    ['failed', '_OTHER', 'failed'],
  ] as const)('exports and rethrows a rejection of type %s', async (error, type, message) => {
    await expect(
      withGenAISpan(request, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    const span = finished();
    expect(span.status).toEqual({ code: ERROR, message });
    expect(span.attributes['error.type']).toBe(type);
    if (error instanceof Error) {
      expect(exception(span)).toMatchObject({
        'exception.type': type,
        'exception.message': message,
      });
    }
  });

  const body = {
    api_key: 'sk-proj-abcdefghij1234567890abcdefghij1234567890',
    credentials: 'AKIAIOSFODNN7EXAMPLE',
    password: 'hunter2',
    Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  };
  const safe = {
    api_key: '<REDACTED_API_KEY>',
    credentials: '<REDACTED_AWS_KEY>',
    password: '<REDACTED>',
    Authorization: 'Bearer <REDACTED>',
  };
  it.each([undefined, false])(
    'exports formatted bodies and extra attributes with sanitizeBodies=%s',
    async (sanitizeBodies) => {
      const raw = sanitizeBodies === false;
      const encoded = `${'a'.repeat(20)}/${'b'.repeat(19)}`;
      const ordinary = 'c'.repeat(40);
      const detail = `password=hunter2 ${encoded} ${ordinary}`;
      const { attributes } = await emit(
        { requestBody: JSON.stringify(body, null, 2), sanitizeBodies },
        {
          responseBody: JSON.stringify({ token }, null, 2),
          additionalAttributes: { detail, count: 0, complete: false },
        },
      );
      expect(JSON.parse(String(attributes['promptfoo.request.body']))).toEqual(raw ? body : safe);
      expect(JSON.parse(String(attributes['promptfoo.response.body']))).toEqual({
        token: raw ? token : '<REDACTED>',
      });
      expect(attributes).toMatchObject({
        detail: raw ? detail : `password=<REDACTED> <REDACTED_SECRET> ${ordinary}`,
        count: 0,
        complete: false,
      });
    },
  );
});

describe('tool execution spans', () => {
  const tool = { name: 'search' };
  function execute<T>(options: Partial<GenAIToolSpanContext>, fn: () => T) {
    return withGenAISpan(request, () => withGenAIToolSpan({ ...tool, ...options }, fn));
  }
  function toolSpan() {
    expect(spans).toHaveLength(2);
    return finished('execute_tool search');
  }
  it('runs tools outside active tracing without creating an orphan', async () => {
    expect(await withGenAIToolSpan(tool, () => 'found')).toBe('found');
    expect(spans).toHaveLength(0);
  });
  it('exports model-visible MCP content with an empty error as a success', async () => {
    const result = { content: 'account found', metadata: { requestId: 'r123' }, error: '' };
    expect(await execute({ resultFormat: 'mcp' }, () => result)).toBe(result);
    const span = toolSpan();
    expect(span.attributes['tool.output']).toBe('account found');
    expect(span.attributes['tool.is_error']).toBe(false);
    expect(span.status.code).toBe(OK);
  });

  it('redacts an exported exception message and stack while rethrowing the original error', async () => {
    const error = new Error(`Authentication failed for ${key}`);
    error.stack = `Error: Authentication failed for ${key}\n    at executeTool (${key})`;
    await expect(
      execute({}, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(error.message).toContain(key);
    const message = 'Authentication failed for <REDACTED_API_KEY>';
    const span = toolSpan();
    expect(span.status).toEqual({ code: ERROR, message });
    const event = exception(span);
    expect(event).toMatchObject({ 'exception.type': 'Error', 'exception.message': message });
    expect(event?.['exception.stacktrace']).toContain('executeTool (<REDACTED_API_KEY>)');
    expect(event?.['exception.stacktrace']).not.toContain(key);
  });

  it('runs tools with cyclic arguments and output', async () => {
    const value: Record<string, unknown> = {};
    value.self = value;
    expect(await execute({ arguments: value }, () => value)).toBe(value);
    const { attributes } = toolSpan();
    expect(attributes).not.toHaveProperty('tool.arguments');
    expect(attributes).not.toHaveProperty('tool.output');
  });

  it('redacts before truncating large tool inputs and outputs', async () => {
    const large = 'x'.repeat(4072) + ' ' + key + ' ' + 'x'.repeat(900);
    expect(await execute({ arguments: large }, () => large)).toBe(large);
    const { attributes } = toolSpan();
    for (const field of ['tool.arguments', 'tool.output']) {
      const value = attributes[field];
      expect(value).toHaveLength(4096);
      expect(value).toContain('[truncated]');
      expect(value).not.toContain('sk-');
    }
  });
});

describe('provider instrumentation', () => {
  const http = mockHttp('OPENAI_');
  aroundEach((run) => withCacheEnabled(false, run));
  const load = (path: string, config = {}) =>
    loadApiProvider(path, { options: { config: { apiKey: 'test-key', ...config } } });

  it('exports the target, xAI inference and real callback with distinct IDs, usage and redaction', async () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    const parent = '0123456789abcdef';
    const callContext = {
      vars: {},
      prompt: { raw: 'test prompt', label: 'fixture' },
      traceparent: `00-${traceId}-${parent}-01`,
    };
    const args = JSON.stringify({ apiKey: key });
    const returned = { content: 'account found', error: 'business detail', token };
    const calls: Array<[string, string | undefined]> = [];
    const search = (input: string) => {
      calls.push([input, getTraceparent()]);
      return returned;
    };
    const provider = await load('xai:grok-fixture', { functionToolCallbacks: { search } });
    const call = { id: 'call_42', type: 'function', function: { name: 'search', arguments: args } };
    const message = { role: 'assistant', content: null, tool_calls: [call] };
    http.mockResolvedValueOnce(
      Response.json({
        choices: [{ message, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          completion_tokens_details: {
            reasoning_tokens: 25,
            accepted_prediction_tokens: 10,
            rejected_prediction_tokens: 5,
          },
        },
      }),
    );
    const result = await withTracedProviderCall({ provider, callContext }, (context) =>
      provider.callApi('test prompt', context),
    );
    expect(JSON.parse(result.output)).toEqual(returned);
    expect(http).toHaveBeenCalledOnce();
    expect((await http.mock.calls[0][0].json()).model).toBe('grok-fixture');
    const target = finished('xai:grok-fixture');
    const model = finished('chat grok-fixture');
    const tool = finished('execute_tool search');
    expect(spans).toHaveLength(3);
    expect(target.parentSpanContext).toMatchObject({ traceId, spanId: parent });
    expect(target.spanContext().traceId).toBe(traceId);
    expectParent(model, target);
    expectParent(tool, model);
    expect(calls).toEqual([[args, traceparent(tool)]]);
    const safe = { ...returned, token: '<REDACTED>' };
    expect(JSON.parse(String(tool.attributes['tool.arguments']))).toEqual({
      apiKey: '<REDACTED_API_KEY>',
    });
    expect(JSON.parse(String(tool.attributes['tool.output']))).toEqual(safe);
    expect(JSON.parse(String(model.attributes['promptfoo.response.body']))).toEqual(safe);
    expect(tool).toMatchObject({
      kind: SpanKind.INTERNAL,
      status: { code: OK },
      attributes: {
        'gen_ai.tool.call.id': 'call_42',
        'gen_ai.tool.name': 'search',
        'gen_ai.operation.name': 'execute_tool',
        'tool.name': 'search',
        'tool.is_error': false,
        'promptfoo.span.role': 'target',
      },
    });
    expect(model.status.code).toBe(OK);
    expect(model.attributes).toMatchObject({
      'gen_ai.provider.name': 'x_ai',
      'gen_ai.request.model': 'grok-fixture',
      'promptfoo.provider.id': 'xai:grok-fixture',
      'promptfoo.span.role': 'target',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 50,
      'gen_ai.usage.reasoning.output_tokens': 25,
      'promptfoo.usage.total_tokens': 150,
      'promptfoo.usage.accepted_prediction_tokens': 10,
      'promptfoo.usage.rejected_prediction_tokens': 5,
    });
  });

  it('keeps separate active parents and usage across overlapping provider requests', async () => {
    const models = ['gpt-4.1', 'gpt-4o'];
    const bothStarted = createDeferred<void>();
    http.mockImplementation(async (req) => {
      if (http.mock.calls.length === 2) {
        bothStarted.resolve();
      }
      await bothStarted.promise;
      const { model } = await req.json();
      const prompt = model === 'gpt-4.1' ? 100 : 200;
      return Response.json({
        choices: [
          { message: { role: 'assistant', content: getTraceparent() }, finish_reason: 'stop' },
        ],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: 30,
          total_tokens: prompt + 30,
        },
      });
    });
    const providers = await Promise.all(models.map((model) => load('openai:chat:' + model)));
    const outputs = await Promise.all(providers.map((p) => p.callApi('Ready?')));
    expect(spans).toHaveLength(2);
    expect(spans[0].spanContext().traceId).not.toBe(spans[1].spanContext().traceId);
    for (const [index, model] of models.entries()) {
      const span = finished('chat ' + model);
      expect(outputs[index].output).toBe(traceparent(span));
      expect(span.attributes['gen_ai.usage.input_tokens']).toBe(index === 0 ? 100 : 200);
    }
  });
});

describe('response cache provenance', () => {
  const parent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
  it.each([
    [{ cached: true, cacheHit: false }, false],
    [{ cached: false, cacheHit: true }, true],
    [{ cacheHit: true }, true],
    [{ cacheHit: false }, false],
    [{ cached: true, cacheHit: undefined }, true],
    [{ cached: false }, false],
  ] as const)('prefers replay status over billing status for %j', async (flags, expected) => {
    expect(extractProviderResponseAttributes(flags).cacheHit).toBe(expected);
    const result = await withTargetSpan(
      { targetType: 'provider', providerId: 'custom', traceparent: parent },
      async () => flags,
    );
    expect(result).toBe(flags);
    expect(finished().attributes['promptfoo.cache_hit']).toBe(expected);
  });
  it.each([
    [{ cached: true, cacheHit: false }, false],
    [{ cached: false, cacheHit: true }, true],
    [{ cacheHit: true }, true],
    [{ cacheHit: false }, false],
  ] as const)('agrees across the target and embedding spans for %j', async (flags, expected) => {
    const response = { embedding: [0.1], ...flags };
    const result = await withTracedProviderCall(
      {
        provider: { id: () => 'custom:embedding', callApi: async () => ({ output: 'unused' }) },
        callContext: { prompt: { raw: 'test', label: 'test' }, vars: {}, traceparent: parent },
        operationName: 'embeddings',
      },
      async () => response,
    );
    expect(result).toBe(response);
    expect(spans.map((span) => span.attributes['promptfoo.cache_hit'])).toEqual([
      expected,
      expected,
    ]);
  });
});
