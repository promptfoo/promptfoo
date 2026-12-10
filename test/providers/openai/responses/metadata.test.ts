import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../../src/assertions/index';
import { extractProviderResponseAttributes } from '../../../../src/tracing/genaiTracer';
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
