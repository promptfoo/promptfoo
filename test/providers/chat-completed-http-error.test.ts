import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenRouterProvider } from '../../src/providers/openrouter';
import { SnowflakeCortexProvider } from '../../src/providers/snowflake';
import { createDeferred } from '../util/utils';
import { withoutCache } from './openai/shared';

const headers = { 'content-type': 'application/json', 'x-request-id': 'completed-fixture' };
const context = { prompt: { raw: 'fixture', label: 'fixture' }, vars: {}, bustCache: true };
const config = { apiBaseUrl: 'https://completed-http.fixture.test/v1', apiKey: 'fixture-key' };
let controller: AbortController;

aroundEach(withoutCache);
beforeEach(() => {
  controller = new AbortController();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function completed(payload: object, status: number, statusText: string, reason?: Error) {
  const stream = new ReadableStream(
    {
      start(stream) {
        stream.enqueue(Buffer.from(JSON.stringify(payload)));
      },
      pull(stream) {
        stream.close();
        if (reason) {
          controller.abort(reason);
        }
      },
    },
    { highWaterMark: 0 },
  );
  vi.mocked(fetch).mockResolvedValueOnce(new Response(stream, { status, statusText, headers }));
}

const providers = [OpenAiChatCompletionProvider, OpenRouterProvider, SnowflakeCortexProvider];
async function call(Provider: (typeof providers)[number]) {
  const provider = new Provider('fixture-model', { config });
  try {
    return await provider.callApi('fixture', context, { abortSignal: controller.signal });
  } finally {
    await provider.cleanup();
    expect(fetch).toHaveBeenCalledOnce();
  }
}

describe.each(providers.map((Provider) => [Provider.name, Provider] as const))(
  '%s direct API cancellation',
  (_, Provider) => {
    it.each([false, true])(
      'returns a completed 503 diagnostic (abort at EOF=%s)',
      async (abort) => {
        const payload = { error: { message: 'upstream unavailable', code: 'server_error' } };
        completed(payload, 503, 'Service Unavailable', abort ? new Error('stop') : undefined);
        await expect(call(Provider)).resolves.toEqual({
          error: 'API error: 503 Service Unavailable\n' + JSON.stringify(payload),
          metadata:
            Provider === SnowflakeCortexProvider
              ? undefined
              : { http: { status: 503, statusText: 'Service Unavailable', headers } },
        });
        expect(controller.signal.aborted).toBe(abort);
      },
    );

    it.each(['AbortError', 'AbortException'])(
      'rejects a completed 200 with the caller %s',
      async (name) => {
        const reason = Object.assign(new Error('stop after success'), { name });
        completed({ choices: [{ message: { content: 'success' } }] }, 200, 'OK', reason);
        await expect(call(Provider)).rejects.toBe(reason);
      },
    );

    it('cancels an unfinished body without resubmitting the request', async () => {
      const reading = createDeferred<void>();
      const reason = new DOMException('cancelled during read', 'AbortError');
      vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
        const signal = options!.signal!;
        return new Response(
          new ReadableStream(
            {
              start(stream) {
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
      const request = call(Provider);
      await reading.promise;
      controller.abort(reason);
      await expect(request).rejects.toBe(reason);
    });
  },
);

it.each([false, true])(
  'Chat preserves an unbilled 400 refusal (abort at EOF=%s)',
  async (abort) => {
    const payload = { error: { code: 'invalid_prompt', message: 'upstream rejected input' } };
    completed(payload, 400, 'Bad Request', abort ? new Error('stop') : undefined);
    await expect(call(OpenAiChatCompletionProvider)).resolves.toEqual({
      output: 'API error: 400 Bad Request\n' + JSON.stringify(payload),
      cached: false,
      latencyMs: expect.any(Number),
      isRefusal: true,
      guardrails: { flagged: true, flaggedInput: true },
      metadata: { http: { status: 400, statusText: 'Bad Request', headers } },
    });
    expect(controller.signal.aborted).toBe(abort);
  },
);
