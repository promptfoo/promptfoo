import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CohereChatCompletionProvider } from '../../src/providers/cohere';
import { VertexChatProvider } from '../../src/providers/google/vertex';
import { MistralChatCompletionProvider } from '../../src/providers/mistral';
import { OllamaChatProvider, OllamaCompletionProvider } from '../../src/providers/ollama';
import { ReplicateProvider } from '../../src/providers/replicate';
import { WatsonXProvider } from '../../src/providers/watsonx';
import { installTracerSpy } from '../providers/openai/tracing';

import type { CallApiContextParams, ProviderResponse } from '../../src/types';

const cases = [
  {
    name: 'cohere',
    model: 'command-r',
    create: () => new CohereChatCompletionProvider('command-r'),
    system: 'cohere',
    finishReason: true,
  },
  {
    name: 'vertex',
    model: 'gemini-pro',
    create: () => new VertexChatProvider('gemini-pro'),
    system: 'gcp.vertex_ai',
  },
  {
    name: 'mistral',
    model: 'mistral-small-latest',
    create: () => new MistralChatCompletionProvider('mistral-small-latest'),
    system: 'mistral_ai',
  },
  {
    name: 'replicate',
    model: 'fixture/model',
    create: () => new ReplicateProvider('fixture/model'),
    system: 'replicate',
  },
  {
    name: 'watsonx',
    model: 'fixture/model',
    create: () => new WatsonXProvider('fixture/model', { config: {} }),
    system: 'ibm.watsonx.ai',
  },
  {
    name: 'ollama chat',
    model: 'fixture-model',
    create: () => new OllamaChatProvider('fixture-model'),
    system: 'ollama',
    finishReason: true,
  },
  {
    name: 'ollama completion',
    model: 'fixture-model',
    create: () => new OllamaCompletionProvider('fixture-model'),
    system: 'ollama',
    finishReason: true,
    completion: true,
  },
];

const prompt = { raw: 'private request canary', label: 'fixture' };
const traceparent = '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01';
const callContext: CallApiContextParams = { prompt, vars: {}, testIdx: 7, traceparent };
afterEach(() => vi.restoreAllMocks());

describe.each(cases)('$name', ({ create, model, system, completion, finishReason }) => {
  async function checkSpan(response: ProviderResponse, usage: Record<string, number> = {}) {
    const spans = installTracerSpy();
    const provider = create();
    vi.spyOn(
      provider as unknown as { callApiInternal: () => Promise<ProviderResponse> },
      'callApiInternal',
    ).mockResolvedValue(Object.freeze(response));
    expect(await provider.callApi(callContext.prompt.raw, callContext)).toBe(response);
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span.spanContext().traceId).toBe('1234567890abcdef1234567890abcdef');
    expect(span.parentSpanContext?.spanId).toBe('1234567890abcdef');
    // The complete attribute set excludes private request and response bodies.
    expect(span.attributes).toEqual({
      'gen_ai.provider.name': system,
      'gen_ai.operation.name': completion ? 'text_completion' : 'chat',
      'gen_ai.request.model': model,
      'promptfoo.provider.id': provider.id(),
      'promptfoo.test.index': 7,
      'promptfoo.prompt.label': 'fixture',
      ...(response.cached !== undefined && { 'promptfoo.cache_hit': response.cached }),
      ...(finishReason && response.finishReason && { 'gen_ai.response.finish_reasons': ['stop'] }),
      ...(response.error && { 'error.type': 'provider_error' }),
      ...usage,
    });
    return span.status;
  }

  const success = { output: 'private response canary', finishReason: 'stop' };
  it.each([false, true])('exports token counts for cached=%s', async (cached) => {
    const tokenCounts = { prompt: 11, completion: 7, total: 18, cached: 4 };
    const tokenUsage = Object.freeze({
      ...tokenCounts,
      completionDetails: Object.freeze({
        reasoning: 3,
        acceptedPrediction: 2,
        rejectedPrediction: 1,
        ...(!cached && { cacheCreationInputTokens: 0 }),
      }),
    });
    await checkSpan(
      { ...success, cached, tokenUsage },
      {
        'gen_ai.usage.input_tokens': 11,
        'gen_ai.usage.output_tokens': 7,
        'promptfoo.usage.total_tokens': 18,
        'gen_ai.usage.reasoning.output_tokens': 3,
        'promptfoo.usage.accepted_prediction_tokens': 2,
        'promptfoo.usage.rejected_prediction_tokens': 1,
        ...(cached
          ? { 'promptfoo.usage.cached_response_tokens': 4 }
          : {
              'gen_ai.usage.cache_read.input_tokens': 4,
              'gen_ai.usage.cache_creation.input_tokens': 0,
            }),
      },
    );
  });

  it.each([{ cached: true }, { cached: true, tokenUsage: {} }, { cached: false, tokenUsage: {} }])(
    'omits unreported token counts for %j',
    async (response) =>
      expect((await checkSpan({ ...success, ...response })).code).toBe(SpanStatusCode.OK),
  );

  it('exports the provider error without inventing a cache hit or token counts', async () => {
    const error = 'controlled response failure';
    expect(await checkSpan({ error })).toEqual({ code: SpanStatusCode.ERROR, message: error });
  });
});
