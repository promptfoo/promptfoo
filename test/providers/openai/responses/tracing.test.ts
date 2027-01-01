import { SpanStatusCode } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { installTracerSpy } from '../tracing';
import { reply, responses } from './setup';

describe('Responses tracing', () => {
  it('records the backend, customer ID, effective request parameters and detailed usage', async () => {
    const spans = installTracerSpy();
    reply({
      output: [createResponseMessage('Ready')],
      usage: {
        total_tokens: 50,
        prompt_tokens: 10,
        completion_tokens: 40,
        completion_tokens_details: { reasoning_tokens: 32 },
      },
    });
    const provider = new OpenAiResponsesProvider('gpt-4.1', {
      id: 'customer:reviewer',
      config: { apiKey: 'test-key', temperature: 0.9, top_p: 0.8, max_output_tokens: 128 },
    });
    const config = {
      passthrough: { model: 'gpt-4o' },
      temperature: 0.3,
      top_p: 0.7,
      max_output_tokens: 256,
    };
    await provider.callApi('Question', {
      vars: {},
      prompt: { raw: 'Question', label: 'question', config },
    });
    expect(spans.find((span) => span.name === 'chat gpt-4o')).toMatchObject({
      attributes: {
        'gen_ai.provider.name': 'openai',
        'promptfoo.provider.id': 'customer:reviewer',
        'gen_ai.operation.name': 'chat',
        'openai.api.type': 'responses',
        'gen_ai.request.model': 'gpt-4o',
        'gen_ai.request.temperature': 0.3,
        'gen_ai.request.top_p': 0.7,
        'gen_ai.request.max_tokens': 256,
        'promptfoo.usage.total_tokens': 50,
        'gen_ai.usage.reasoning.output_tokens': 32,
        'gen_ai.usage.output_tokens': 40,
      },
      ended: true,
      status: { code: SpanStatusCode.OK },
    });
  });

  it('keeps the retry header on HTTP 429 and ends the chat span with ERROR', async () => {
    const spans = installTracerSpy();
    reply(
      { error: { message: 'Slow down' } },
      {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after': '60' },
      },
    );
    const result = await responses({ maxRetries: 0 }).callApi('Question');
    expect(result.error).toContain('Rate limit exceeded: HTTP 429');
    expect(result.metadata?.http).toMatchObject({
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '60' },
    });
    expect(result.metadata?.rateLimitKind).toBe('rate_limit');
    expect(spans.find((span) => span.name === 'chat gpt-4o')).toMatchObject({
      attributes: { 'promptfoo.provider.id': 'openai:gpt-4o' },
      ended: true,
      status: { code: SpanStatusCode.ERROR },
    });
  });
});
