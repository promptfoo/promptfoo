import { describe, expect, it, vi } from 'vitest';
import { BedrockRuntimeResponsesProvider } from '../../../../src/providers/bedrock/runtimeOpenai';
import { createResponseMessage } from '../../../factories/literalFixtures';
import { getOpenAiMissingApiKeyMessage, withCompletedCache } from '../shared';
import { http, reply, responses } from './setup';

describe('Responses errors', () => {
  it.each([undefined, 'CUSTOM_RESPONSES_API_KEY'])(
    'names the required key when apiKeyEnvar is %s',
    async (apiKeyEnvar) => {
      vi.stubEnv(apiKeyEnvar ?? 'OPENAI_API_KEY', undefined);
      const provider = responses({ apiKey: undefined, apiKeyEnvar });
      await expect(provider.callApi('Question')).rejects.toThrow(
        getOpenAiMissingApiKeyMessage(apiKeyEnvar),
      );
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('bounds non-2xx stream bodies with background=%s', async (background) => {
    const cancel = vi.fn();
    http.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  access_token: 'private-prefix',
                  data: 'a'.repeat(64 * 1024) + 'private-tail',
                }),
              ),
            );
          },
          cancel,
        }),
        { status: 400 },
      ),
    );
    const result = await responses({ stream: true, background }, 'gpt-4.1').callApi('Hello');
    expect(result.error).toContain('400');
    expect(result.error).not.toContain('private-');
    expect(cancel).toHaveBeenCalledOnce();
  });

  const usage = {
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
    input_tokens_details: { cached_tokens: 40 },
  };
  const rates = { inputCost: 0.01, outputCost: 0.02 };
  const expected = { prompt: 100, completion: 20, total: 120 };
  const noResponse = { status: 0, statusText: 'Error', headers: {} };

  it.each([
    ['response.in_progress', 'in_progress', true],
    ['response.completed', 'in_progress', true],
    ['response.in_progress', 'in_progress', false],
    ['response.completed', 'completed', true],
  ] as const)(
    'retains foreground HTTP metadata for %s with %s and usage %s on Bedrock Runtime',
    async (type, status, reported) => {
      const headers = { 'x-fixture-response': 'stream', 'content-type': 'text/event-stream' };
      const response = {
        id: 'resp_stream',
        status,
        output: [createResponseMessage('READY')],
        ...(reported && { usage }),
      };
      const metadata = { status: 201, statusText: 'Created', headers };
      const stream = 'data: ' + JSON.stringify({ type, response }) + '\n\n';
      http.mockResolvedValueOnce(new Response(stream, metadata));
      const provider = new BedrockRuntimeResponsesProvider('us.xai.grok-4.6', {
        config: { apiKey: 'fixture', stream: true, ...rates },
      });
      const result = await provider.callApi('Question');
      expect(result.metadata?.http).toMatchObject(metadata);
      if (status === 'completed') {
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('READY');
      } else {
        expect(result.error).toContain('before a terminal response event');
        expect(result.output).toBeUndefined();
      }
      if (reported) {
        expect(result.tokenUsage).toMatchObject(expected);
        expect(result.cost).toBeCloseTo(1.4, 10);
      } else {
        expect(result.tokenUsage).toBeUndefined();
        expect(result.cost).toBeUndefined();
      }
    },
  );

  it.each([false, true])(
    'returns status zero before a response arrives (stream %s)',
    async (stream) => {
      http.mockRejectedValueOnce(new Error('Connection closed'));
      const result = await responses({ maxRetries: 0, stream }).callApi('Question');
      expect(result.error).toMatch(/API call error:.*Connection closed/);
      expect(result.metadata?.http).toEqual(noResponse);
      expect(result.tokenUsage).toBeUndefined();
      expect(result.cost).toBeUndefined();
    },
  );

  it('does not reuse a creation status after a background poll transport failure', async () => {
    reply(
      { id: 'resp_poll', status: 'queued', output: [] },
      { status: 201, statusText: 'Created' },
    );
    http.mockRejectedValueOnce(new Error('Poll failed'));
    const result = await responses({ maxRetries: 0, background: true }).callApi('Question');
    expect(http.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET']);
    expect(http.mock.lastCall![0].url).toBe('https://api.openai.com/v1/responses/resp_poll');
    expect(result.error).toContain('Poll failed');
    expect(result.metadata?.http).toMatchObject({ status: 0, statusText: 'Error' });
    expect(result.tokenUsage).toBeUndefined();
    expect(result.cost).toBeUndefined();
  });

  const zero = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    input_tokens_details: { cached_tokens: 0 },
  };
  it.each([
    ['reported usage', usage, 'gpt-4.1', 1.4],
    ['zero usage', zero, 'gpt-4.1', 0],
    ['unknown price', usage, 'uncatalogued-fixture-model', undefined],
    ['missing usage', undefined, 'gpt-4.1', undefined],
  ] as const)(
    'retains failure accounting for %s and retries without executing the failed tool',
    (_label, counts, model, cost) =>
      withCompletedCache(async () => {
        const tool = {
          type: 'function_call',
          name: 'lookup',
          arguments: '{"value":"partial"}',
          status: 'completed',
        };
        const lookup = vi.fn(async () => 'Callback result');
        const provider = responses(
          { ...(model === 'gpt-4.1' && rates), functionToolCallbacks: { lookup } },
          model,
        );
        const metadata = {
          status: 200,
          statusText: 'OK',
          headers: { 'x-fixture-response': 'failed' },
        };
        reply(
          {
            id: 'resp_failed',
            status: 'failed',
            error: { code: 'server_error', message: 'Generation failed' },
            output: [tool],
            usage: counts,
          },
          metadata,
        );
        const result = await provider.callApi('Question');
        expect(result.error).toContain('Generation failed');
        expect(result.output).toBeUndefined();
        expect(lookup).not.toHaveBeenCalled();
        expect(result.metadata?.http).toMatchObject(metadata);
        if (counts) {
          const tokens = counts === zero ? { prompt: 0, completion: 0, total: 0 } : expected;
          expect(result.tokenUsage).toMatchObject(tokens);
          expect(result.cached).toBe(false);
        } else {
          expect(result.tokenUsage).toBeUndefined();
        }
        if (cost === undefined) {
          expect(result.cost).toBeUndefined();
        } else {
          expect(result.cost).toBeCloseTo(cost, 10);
        }
        reply({ status: 'completed', output: [createResponseMessage('Recovered')], usage });
        expect(await provider.callApi('Question')).toMatchObject({
          output: 'Recovered',
          cached: false,
        });
        expect(await provider.callApi('Question')).toMatchObject({
          output: 'Recovered',
          cached: true,
        });
        expect(http).toHaveBeenCalledTimes(2);
      }),
  );

  it.each([{ output: undefined }, { output: 'not-an-array' }, { output: [] }])(
    'diagnoses malformed output $output',
    async ({ output }) => {
      reply({ id: 'resp_malformed', status: 'completed', output });
      const result = await responses().callApi('Question');
      expect(result.error).toContain('Invalid response format: Missing output array');
      expect(result.error).toContain('resp_malformed');
      expect(result.output).toBeUndefined();
      expect(result.raw).toBeUndefined();
      expect(result.tokenUsage).toBeUndefined();
      expect(result.finishReason).toBeUndefined();
    },
  );

  it('returns empty text for a message with null content', async () => {
    const data = {
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: null }],
    };
    reply(data);
    const result = await responses().callApi('Question');
    expect(result.output).toBe('');
    expect(result.raw).toEqual(data);
    expect(result.error).toBeUndefined();
  });
});
