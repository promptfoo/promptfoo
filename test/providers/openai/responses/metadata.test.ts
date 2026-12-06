import {
  createApiKeyOptions,
  createCompletedResponse,
  createStreamingOptions,
} from '../../../factories/literalFixtures';
import { createMockFetchResponse } from '../../mockProviderResponses';
// Load-bearing: registers shared vi.mock / beforeEach hooks before any
// module-under-test import below. See ./setup.ts for details.
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { handleFinishReason } from '../../../../src/assertions/finishReason';
import * as cache from '../../../../src/cache';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';
import { extractProviderResponseAttributes } from '../../../../src/tracing/genaiTracer';
import { mockProcessEnv } from '../../../util/utils';

import type { AssertionParams } from '../../../../src/types/index';

describe('OpenAI Responses results for migrated Chat defaults', () => {
  const provider = new OpenAiResponsesProvider('gpt-5.5', {
    ...createApiKeyOptions(),
    preserveChatDefaults: true,
  });

  it('marks cached grading tokens as replayed with zero incurred requests', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(
      createMockFetchResponse(createCompletedResponse('Y', 5, 15), { cached: true }),
    );
    const result = await provider.callApi('Grade this answer');
    expect(result.cached).toBe(true);
    expect(result.tokenUsage).toEqual({
      total: 15,
      cached: 15,
      numRequests: 0,
      incurredTokenUsage: {},
    });
  });

  it('reports the finish reason, token log probabilities, latency and live rate limits', async () => {
    const headers = { 'x-ratelimit-remaining-requests': '2' };
    const onResponseHeaders = vi.fn();
    const response = {
      ...createMockFetchResponse({
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Done', logprobs: [{ logprob: -0.25 }] }],
          },
        ],
      }),
      headers,
      latencyMs: 120,
    };
    vi.mocked(cache.fetchWithCache).mockImplementationOnce(async (...args) => {
      args[6]?.(response);
      return response;
    });

    const result = await provider.callApi('Test', undefined, {
      includeLogProbs: true,
      onResponseHeaders,
    });
    expect(onResponseHeaders).toHaveBeenCalledWith(headers);
    expect(result).toMatchObject({
      output: 'Done',
      finishReason: 'stop',
      logProbs: [-0.25],
      latencyMs: 120,
      guardrails: { flagged: false },
    });
  });

  it('keeps hosted activity in raw and includes reasoning summaries when requested', async () => {
    const data = createCompletedResponse('{"answer":42}', 10, 20);
    const output = [
      { type: 'reasoning', summary: [{ text: 'Computed answer' }] },
      { type: 'web_search_call', action: { type: 'search', query: 'answer' } },
      ...data.output,
    ];
    vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse({ ...data, output }));
    const call = (config: Record<string, unknown>) =>
      provider.callApi('Answer in JSON', {
        vars: {},
        prompt: { raw: 'Answer in JSON', label: 'test', config },
      });
    const result = await call({
      response_format: { type: 'json_schema', schema: { type: 'object' } },
    });
    expect(result).toMatchObject({ output: { answer: 42 }, raw: { output } });
    expect((await call({ reasoning: { summary: 'auto' } })).output).toBe(
      'Reasoning: Computed answer\n{"answer":42}',
    );
  });

  it.each(['', 'Looking up results'])(
    'preserves parallel tool calls with text %j',
    async (text) => {
      const data = {
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
          { type: 'function_call', call_id: 'call_a', id: 'fc_a', name: 'first', arguments: '{}' },
          {
            type: 'function_call',
            call_id: 'call_b',
            id: 'fc_b',
            name: 'second',
            arguments: '{"n":1}',
          },
          { type: 'custom_tool_call', call_id: 'call_c', name: 'lookup', input: 'weather' },
        ],
      };
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(createMockFetchResponse(data));
      const calls = [
        { id: 'call_a', type: 'function', function: { name: 'first', arguments: '{}' } },
        { id: 'call_b', type: 'function', function: { name: 'second', arguments: '{"n":1}' } },
        { id: 'call_c', type: 'custom', custom: { name: 'lookup', input: 'weather' } },
      ];
      const result = await provider.callApi('Test');
      expect(result.output).toEqual(
        text ? { role: 'assistant', content: text, tool_calls: calls } : calls,
      );
      expect(result.finishReason).toBe('tool_calls');
      expect(result.raw).toEqual(data);
    },
  );

  it.each([
    {
      status: 'completed',
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Declined' }] },
      ],
    },
    { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] },
  ])('flags refusals for guardrail assertions ($status)', async (data) => {
    vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(createMockFetchResponse(data));
    expect(await provider.callApi('Test')).toMatchObject({
      isRefusal: true,
      guardrails: { flagged: true },
      finishReason: data.status === 'completed' ? 'stop' : 'content_filter',
    });
  });
});

describe('OpenAiResponsesProvider HTTP metadata', () => {
  it('should include HTTP metadata in response', async () => {
    const mockHeaders = {
      'content-type': 'application/json',
      'x-request-id': 'test-request-123',
      'x-litellm-model-group': 'gpt-4o',
    };
    const mockApiResponse = {
      id: 'resp_abc123',
      status: 'completed',
      model: 'gpt-4o',
      output: [
        {
          type: 'message',
          id: 'msg_abc123',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Test response' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    };

    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      data: mockApiResponse,
      cached: false,
      status: 200,
      statusText: 'OK',
      headers: mockHeaders,
    });

    const provider = new OpenAiResponsesProvider('gpt-4o', createApiKeyOptions());

    const result = await provider.callApi('Test prompt');

    expect(result.metadata).toBeDefined();
    expect(result.metadata?.http).toBeDefined();
    expect(result.metadata?.http?.status).toBe(200);
    expect(result.metadata?.http?.statusText).toBe('OK');
    expect(result.metadata?.http?.headers).toEqual(mockHeaders);
    expect(result.metadata?.responseStatus).toBe('completed');
    expect(result.metadata?.incompleteReason).toBeUndefined();
    expect(result.finishReason).toBeUndefined();
    expect(result.output).toBe('Test response');
  });

  it.each([
    { cached: false, stream: false },
    { cached: true, stream: false },
    { cached: false, stream: true },
  ])(
    'should expose length-limited output (cached: $cached, stream: $stream)',
    async ({ cached, stream }) => {
      const mockApiResponse = {
        id: 'resp_incomplete',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        model: 'gpt-4o',
        output: [
          {
            type: 'message',
            id: 'msg_incomplete',
            status: 'incomplete',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Partial answer' }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      };
      vi.mocked(cache.fetchWithCache).mockResolvedValue({
        data: stream
          ? `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: mockApiResponse })}\n\n`
          : mockApiResponse,
        cached,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
      });
      const provider = new OpenAiResponsesProvider('gpt-4o', {
        config: { apiKey: 'test-key', stream },
      });

      const result = await provider.callApi('Test prompt');

      expect(result.error).toBeUndefined();
      expect(result.output).toBe('Partial answer');
      expect(result.raw).toEqual(mockApiResponse);
      expect(result.finishReason).toBe('length');
      expect(result.metadata).toMatchObject({
        responseStatus: 'incomplete',
        incompleteReason: 'max_output_tokens',
        http: { status: 200 },
      });
      expect(result.tokenUsage).toEqual(
        cached
          ? { cached: 30, total: 30, numRequests: 1 }
          : { prompt: 10, completion: 20, total: 30, numRequests: 1 },
      );
      expect(extractProviderResponseAttributes(result).finishReasons).toEqual(['length']);
      expect(
        handleFinishReason({
          assertion: { type: 'finish-reason', value: 'length' },
          providerResponse: result,
        } as AssertionParams),
      ).toMatchObject({ pass: true, score: 1 });
    },
  );

  it('should include HTTP metadata in error response', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      data: { error: { message: 'Rate limit exceeded' } },
      cached: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '60' },
    });

    const provider = new OpenAiResponsesProvider('gpt-4o', createApiKeyOptions());

    const result = await provider.callApi('Test prompt');

    expect(result.error).toBeDefined();
    expect(result.metadata?.http?.status).toBe(429);
    expect(result.metadata?.http?.statusText).toBe('Too Many Requests');
    expect(result.metadata?.http?.headers).toEqual({ 'retry-after': '60' });
  });

  it('should handle truncation information correctly', async () => {
    const mockApiResponse = {
      id: 'resp_abc123',
      status: 'completed',
      model: 'gpt-4o',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: 'Truncated response',
            },
          ],
        },
      ],
      truncation: {
        tokens_truncated: 100,
        tokens_remaining: 200,
        token_limit: 4096,
      },
      usage: { input_tokens: 3896, output_tokens: 100, total_tokens: 3996 },
    };

    vi.mocked(cache.fetchWithCache).mockResolvedValue(createMockFetchResponse(mockApiResponse));

    const provider = new OpenAiResponsesProvider('gpt-4o', createApiKeyOptions());

    const result = await provider.callApi('Very long prompt that would be truncated');

    expect(result.raw).toHaveProperty('truncation');
    expect(result.raw.truncation.tokens_truncated).toBe(100);
  });

  it('should handle streaming responses correctly', async () => {
    const mockApiResponse = {
      id: 'resp_abc123',
      status: 'completed',
      model: 'gpt-4o',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: 'Streaming response',
            },
          ],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    };

    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      data: `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: mockApiResponse })}\n\ndata: [DONE]\n\n`,
      cached: false,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/event-stream' },
    });

    const provider = new OpenAiResponsesProvider('gpt-4o', createStreamingOptions());

    const result = await provider.callApi('Test prompt');

    expect(cache.fetchWithCache).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('"stream":true'),
      }),
      expect.any(Number),
      'text',
      true,
      undefined,
    );
    expect(result.output).toBe('Streaming response');
  });

  it('should time out a streaming response that stalls after headers', async () => {
    const restoreEnv = mockProcessEnv({ REQUEST_TIMEOUT_MS: '20' });
    vi.mocked(cache.fetchWithCache).mockImplementation(async (_url, options) => {
      const signal = options?.signal;
      return new Promise((_resolve, reject) =>
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }),
      );
    });

    const provider = new OpenAiResponsesProvider('gpt-4o', createStreamingOptions());

    try {
      const result = await provider.callApi('Test prompt');
      expect(result.error).toContain('OpenAI streaming response timed out after 20ms');
    } finally {
      restoreEnv();
    }
  });

  it('should stop a streaming response when the eval is cancelled', async () => {
    const controller = new AbortController();
    vi.mocked(cache.fetchWithCache).mockImplementation(async (_url, options) => {
      const signal = options?.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
        queueMicrotask(() => controller.abort());
      });
    });

    const provider = new OpenAiResponsesProvider('gpt-4o', createStreamingOptions());

    await expect(
      provider.callApi('Cancellable stream', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
