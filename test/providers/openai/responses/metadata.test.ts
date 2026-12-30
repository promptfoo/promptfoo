import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../../src/assertions/index';
import { OpenAiResponsesProvider } from '../../../../src/providers/openai/responses';
import { extractProviderResponseAttributes } from '../../../../src/tracing/genaiTracer';
import { headerReceiptTimes } from '../../../../src/util/fetch/responseHeadersObserver';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { createDeferred } from '../../../util/utils';
import { withCompletedCache } from '../shared';
import { http, reply, responses, sentBody } from './setup';

import type { ProviderResponse } from '../../../../src/types/index';

const partial = {
  id: 'resp_partial',
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens' },
  output: [{ ...createResponseMessage('Partial answer'), status: 'incomplete' }],
  usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
};
const freshUsage = { prompt: 10, completion: 20, total: 30, numRequests: 1 };

function expectPartial(result: ProviderResponse) {
  expect(result.error).toBeUndefined();
  expect(result.isRefusal).toBeUndefined();
  expect(result.raw).toEqual(partial);
  expect(result).toMatchObject({
    output: 'Partial answer',
    finishReason: 'length',
    metadata: {
      responseStatus: 'incomplete',
      incompleteReason: 'max_output_tokens',
      http: { status: 200 },
    },
  });
}

function streamReply(response: { status: string; output: unknown[] }) {
  const type = 'response.' + response.status;
  http.mockResolvedValueOnce(
    new Response(
      'event: ' + type + '\ndata: ' + JSON.stringify({ type, response }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  );
}

async function stallStream() {
  const reading = createDeferred<AbortSignal>();
  const caller = new AbortController();
  http.mockImplementationOnce(async ({ signal }) => {
    return new Response(
      new ReadableStream(
        {
          pull(stream) {
            signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
            reading.resolve(signal);
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const pending = responses({ stream: true }).callApi('Question', undefined, {
    abortSignal: caller.signal,
  });
  return { pending, caller, signal: await reading.promise };
}

describe('OpenAI Responses results for migrated Chat defaults', () => {
  const provider = new OpenAiResponsesProvider('gpt-5.5', {
    config: { apiKey: 'test-key' },
    preserveChatDefaults: true,
  });

  it.each([
    { input_tokens: 5, output_tokens: 10, total_tokens: 15 },
    { prompt_tokens: 5, completion_tokens: 10 },
  ])('preserves grading token totals on replay for %j', (usage) =>
    withCompletedCache(async () => {
      reply({
        status: 'completed',
        output: [createResponseMessage('Y')],
        usage,
      });
      await provider.callApi('Grade this answer');
      const result = await provider.callApi('Grade this answer');
      expect(result.cached).toBe(true);
      expect(result.tokenUsage).toEqual({
        total: 15,
        cached: 15,
        numRequests: 0,
        incurredTokenUsage: {},
      });
      expect(http).toHaveBeenCalledOnce();
    }),
  );

  it('reports the finish reason, token log probabilities, latency and live rate limits', async () => {
    const headers = { 'x-ratelimit-remaining-requests': '2' };
    const onResponseHeaders = vi.fn();
    reply(
      {
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Done', logprobs: [{ logprob: -0.25 }] }],
          },
        ],
      },
      { headers },
    );
    const result = await provider.callApi('Test', undefined, {
      includeLogProbs: true,
      onResponseHeaders,
    });
    expect(onResponseHeaders).toHaveBeenCalledWith(expect.objectContaining(headers));
    expect(result).toMatchObject({
      output: 'Done',
      finishReason: 'stop',
      logProbs: [-0.25],
      latencyMs: expect.any(Number),
      guardrails: { flagged: false },
    });
  });

  it('keeps hosted activity in raw and includes reasoning summaries when requested', async () => {
    const output = [
      { type: 'reasoning', summary: [{ text: 'Computed answer' }] },
      { type: 'web_search_call', action: { type: 'search', query: 'answer' } },
      createResponseMessage('{"answer":42}'),
    ];
    reply({ status: 'completed', output });
    reply({ status: 'completed', output });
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
      reply(data);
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
    reply(data);
    expect(await provider.callApi('Test')).toMatchObject({
      isRefusal: true,
      guardrails: { flagged: true },
      finishReason: data.status === 'completed' ? 'stop' : 'content_filter',
    });
  });
});

describe('Responses metadata', () => {
  it('parses structured text across blocks and keeps ordered citations in metadata and raw output', async () => {
    const first = { title: 'First', url: 'https://example.org/one' };
    const second = { title: 'Second', url: 'https://example.org/two' };
    const third = { title: 'Third', url: 'https://example.org/three' };
    const annotations = [first, second, third];
    const data = {
      id: 'resp_report',
      model: 'gpt-4o-2024-08-06',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: '{"sco', annotations: [first, second] },
            { type: 'output_text', text: 're":4}', annotations: [third] },
          ],
        },
      ],
      truncation: { tokens_truncated: 100, tokens_remaining: 200, token_limit: 4096 },
    };
    const headers = {
      'content-type': 'application/json',
      'x-request-id': 'request-a',
      'x-litellm-model-group': 'writer',
    };
    reply(data, { statusText: 'OK', headers });
    const response_format = {
      type: 'json_schema' as const,
      json_schema: { name: 'report', schema: { type: 'object' } },
    };
    const result = await responses({ response_format }).callApi('Grade');
    expect(result.output).toEqual({ score: 4 });
    expect(result.raw).toEqual({ ...data, annotations });
    expect(result.metadata).toMatchObject({
      annotations,
      responseId: 'resp_report',
      model: 'gpt-4o-2024-08-06',
      responseStatus: 'completed',
      http: { status: 200, statusText: 'OK', headers },
    });
    expect(result.metadata?.incompleteReason).toBeUndefined();
    expect(result.finishReason).toBeUndefined();
  });

  it.each([
    [{ id: 'resp_id' }, { responseId: 'resp_id' }],
    [{ model: 'actual' }, { model: 'actual' }],
    [{ id: '', model: '' }, {}],
    [{ id: { nested: 'object' }, model: 123 }, {}],
  ])('includes usable identifiers from %j', async (fields, metadata) => {
    reply({
      ...fields,
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Report', annotations: [] },
            { type: 'output_text', text: ' complete', annotations: 'bad' },
          ],
        },
      ],
    });
    const result = await responses().callApi('Question');
    expect(result.output).toBe('Report complete');
    expect(result.metadata).toEqual({ http: expect.any(Object), ...metadata });
  });

  it('returns detailed token usage even for an unpriced response', async () => {
    reply({
      output: [createResponseMessage('Ready')],
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        total_tokens: 21,
        cache_write_input_tokens: 5,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: {
          reasoning_tokens: 4,
          accepted_prediction_tokens: 2,
          rejected_prediction_tokens: 1,
        },
      },
    });
    const result = await responses({}, 'unpriced').callApi('Question');
    expect(result.output).toBe('Ready');
    expect(result.cached).toBe(false);
    expect(result.tokenUsage).toEqual({
      total: 21,
      prompt: 11,
      completion: 7,
      numRequests: 1,
      completionDetails: {
        reasoning: 4,
        acceptedPrediction: 2,
        rejectedPrediction: 1,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 5,
      },
    });
    expect(result).not.toHaveProperty('cost');
  });

  it.each(['content_filter', 'max_messages', undefined])(
    'keeps partial text when the reason is %s',
    async (reason) => {
      const data = { ...partial, incomplete_details: reason ? { reason } : {} };
      reply(data);
      const result = await responses().callApi('Question');
      expect(result).toMatchObject({
        output: 'Partial answer',
        metadata: { responseStatus: 'incomplete' },
        raw: data,
      });
      expect(result.error).toBeUndefined();
      expect(result.isRefusal).toBeUndefined();
      expect(result.finishReason).toBe(reason);
      expect(result.metadata?.incompleteReason).toBe(reason);
    },
  );

  it('diagnoses an empty incomplete output and bills only the fresh response', () =>
    withCompletedCache(async () => {
      const data = { ...partial, output: [] };
      reply(data);
      const provider = responses();
      const fresh = await provider.callApi('Question');
      const replay = await provider.callApi('Question');
      for (const result of [fresh, replay]) {
        expect(result).toMatchObject({
          error: expect.stringContaining('Missing output array'),
          finishReason: 'length',
          metadata: {
            responseId: 'resp_partial',
            responseStatus: 'incomplete',
            incompleteReason: 'max_output_tokens',
          },
        });
        expect(result.raw).toEqual(data);
        expect(result.output).toBeUndefined();
      }
      expect(fresh.cached).toBe(false);
      expect(fresh.tokenUsage).toEqual(freshUsage);
      expect(fresh.cost).toBeCloseTo(0.000225, 10);
      expect(replay.cached).toBe(true);
      expect(replay.tokenUsage).toEqual({ cached: 30, total: 30, numRequests: 1 });
      expect(replay.cost).toBe(0);
      expect(http).toHaveBeenCalledOnce();
    }));

  it('exposes length-limited text to assertions and traces, including after replay', () =>
    withCompletedCache(async () => {
      reply(partial);
      const provider = responses();
      const fresh = await provider.callApi('Question');
      expectPartial(fresh);
      expect(fresh.cost).toBeCloseTo(0.000225, 10);
      expect(fresh.tokenUsage).toEqual(freshUsage);
      const replay = await provider.callApi('Question');
      expectPartial(replay);
      expect(replay.cost).toBe(0);
      expect(replay.cached).toBe(true);
      expect(replay.tokenUsage).toEqual({ cached: 30, total: 30, numRequests: 1 });
      expect(http).toHaveBeenCalledOnce();
      expect(extractProviderResponseAttributes(replay).finishReasons).toEqual(['length']);
      expect(
        await runAssertion({
          assertion: { type: 'finish-reason', value: 'length' },
          provider,
          providerResponse: replay,
          test: {},
        }),
      ).toMatchObject({ pass: true, score: 1 });
    }));
});

describe('foreground Responses streams', () => {
  afterEach(() => vi.useRealTimers());

  it('reads a new terminal event on each call and suppresses streamed reasoning', () =>
    withCompletedCache(async () => {
      const provider = responses({ stream: true });
      streamReply(partial);
      const result = await provider.callApi('Question');
      expect((await sentBody()).stream).toBe(true);
      expectPartial(result);
      expect(result.tokenUsage).toEqual(freshUsage);
      streamReply({
        status: 'completed',
        output: [
          { type: 'reasoning', summary: [{ text: 'Internal' }] },
          createResponseMessage('Complete answer'),
        ],
      });
      expect((await provider.callApi('Question')).output).toBe('Complete answer');
    }));

  it.each([false, true])(
    'delivers stream quota updates in order and never retries a broken observer (throws=%s)',
    async (fails) => {
      vi.useFakeTimers();
      const provider = new OpenAiResponsesProvider('gpt-5.5', {
        config: { apiKey: 'fixture', stream: true, maxRetries: 1 },
        preserveChatDefaults: true,
      });
      http.mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'retry-after': '1' } }),
      );
      const deliveredAt = Date.now() + 2000;
      const stream = new ReadableStream({
        start(controller) {
          setTimeout(() => {
            const event = { type: `response.${partial.status}`, response: partial };
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
            controller.close();
          }, 2000);
        },
      });
      http.mockResolvedValueOnce(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      );
      const onResponseHeaders = vi.fn((_headers: Record<string, string>) => {
        if (fails) {
          throw new Error('observer stopped');
        }
      });
      const pending = provider.callApi('Test', undefined, { onResponseHeaders });
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;
      expect(onResponseHeaders).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ 'retry-after': '1' }),
        expect.objectContaining({ status: 429, resetAt: expect.any(Number) }),
      );
      if (fails) {
        expect(result.error).toContain('observer stopped');
        expect(http).toHaveBeenCalledOnce();
        expect(onResponseHeaders).toHaveBeenCalledOnce();
      } else {
        expect(result.output).toBe('Partial answer');
        expect(result.latencyMs).toBeLessThan(2000);
        expect(result.latencyMs).toBeGreaterThanOrEqual(1000);
        expect(http).toHaveBeenCalledTimes(2);
        expect(onResponseHeaders).toHaveBeenCalledTimes(2);
        expect(headerReceiptTimes.get(onResponseHeaders.mock.calls[1][0])).toBeLessThan(
          deliveredAt,
        );
        expect(onResponseHeaders).toHaveBeenLastCalledWith(
          expect.objectContaining({ 'content-type': 'text/event-stream' }),
        );
      }
    },
  );

  it('times out a stalled response body after receiving headers', async () => {
    vi.useFakeTimers();
    vi.stubEnv('REQUEST_TIMEOUT_MS', '20');
    const { pending, signal } = await stallStream();
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(signal.aborted).toBe(true);
    expect((await pending).error).toContain('OpenAI streaming response timed out after 20ms');
  });

  it('aborts a stalled response body when the eval is cancelled', async () => {
    const { pending, caller, signal } = await stallStream();
    caller.abort();
    expect(signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Responses stream cleanup', () => {
  afterEach(() => vi.useRealTimers());

  it.each([false, true])(
    'closes the stream before background cleanup (background=%s)',
    async (background) => {
      const events = [
        ...(background
          ? [
              { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress' } },
              {
                type: 'response.in_progress',
                response: { id: 'resp_other', status: 'in_progress' },
              },
            ]
          : []),
        { type: 'error', message: 'fixture failure' },
      ];
      let finish: () => void;
      const response = new Response(
        new ReadableStream({
          start(controller) {
            finish = () => controller.close();
            controller.enqueue(
              new TextEncoder().encode(
                events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
              ),
            );
          },
        }),
      );
      const closed = vi.fn(() => finish());
      const loggingRead = response.clone().text();
      const cancellations: [string, boolean][] = [];
      http.mockImplementationOnce(async ({ signal }) => {
        signal.addEventListener('abort', closed, { once: true });
        return response;
      });
      http.mockImplementationOnce(async ({ url }) => {
        cancellations.push([url, http.mock.calls[0][0].signal.aborted]);
        return Response.json({ status: 'cancelled' });
      });
      try {
        const result = await responses({ stream: true, background }).callApi('Test prompt');
        expect(result.error).toContain('fixture failure');
        expect(result.error).not.toContain('timed out');
        expect(http.mock.calls[0][0].signal.aborted).toBe(true);
        expect(closed).toHaveBeenCalledOnce();
        expect(cancellations).toEqual(
          background ? [['https://api.openai.com/v1/responses/resp_fixture/cancel', true]] : [],
        );
      } finally {
        if (!closed.mock.calls.length) {
          finish!();
        }
        await loggingRead;
      }
    },
  );

  it.each(['timeout', 'caller'])(
    'cancels a stalled reader on %s without relying on the transport',
    async (cause) => {
      vi.useFakeTimers();
      vi.stubEnv('REQUEST_TIMEOUT_MS', '20');
      const cancel = vi.fn();
      const reading = createDeferred<void>();
      const caller = new AbortController();
      const response = new Response(
        new ReadableStream(
          {
            pull() {
              reading.resolve();
            },
            cancel,
          },
          { highWaterMark: 0 },
        ),
      );
      http.mockResolvedValueOnce(response);
      const pending = responses({ stream: true }).callApi('Question', undefined, {
        abortSignal: caller.signal,
      });
      await reading.promise;
      if (cause === 'timeout') {
        await vi.advanceTimersByTimeAsync(20);
        expect((await pending).error).toContain('OpenAI streaming response timed out after 20ms');
      } else {
        const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        caller.abort();
        await aborted;
      }
      expect(cancel).toHaveBeenCalledOnce();
      expect(response.body?.locked).toBe(false);
    },
  );
});
