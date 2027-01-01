import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../src/cache';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';
import { loadChat } from './chatFixture';
import type { MockInstance } from 'vitest';

import type { ApiProvider } from '../../src/types';

// The cache type is selected at import time. Load the provider graph once.
vi.hoisted(() => {
  vi.resetModules();
  vi.stubEnv('PROMPTFOO_CACHE_TYPE', 'disk');
});

const headers = { 'content-type': 'application/json', 'x-request-id': 'disk-publication-fixture' };
const tool = {
  tool_calls: [
    { id: 'call-unexpected', type: 'function', function: { name: 'unexpected', arguments: '{}' } },
  ],
};

function response(message: object, finishReason = 'stop', extraHeaders = {}) {
  return Response.json(
    {
      choices: [{ message: { role: 'assistant', ...message }, finish_reason: finishReason }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
    { statusText: 'OK', headers: { ...headers, ...extraHeaders } },
  );
}

describe('Chat cancellation during cache I/O and response handling', () => {
  let directory: string;
  let target: ApiProvider;
  let activeRegistry: RateLimitRegistry | undefined;
  let prompt: string;
  let controller: AbortController;
  let write: MockInstance<ReturnType<typeof getCache>['set']>;
  const callback = vi.fn();

  beforeAll(() => {
    directory = createTempDir();
    vi.stubEnv('PROMPTFOO_CACHE_PATH', directory);
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
  });

  beforeEach(async ({ task }) => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
    prompt = task.name;
    controller = new AbortController();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fixture request'));
    target = await loadChat({
      apiBaseUrl: 'https://disk-publication.fixture.test/v1',
      apiKey: 'fixture-key',
      maxRetries: 3,
      cost: 0.01,
      functionToolCallbacks: { unexpected: callback },
    });
    write = vi.spyOn(getCache(), 'set');
    vi.useFakeTimers();
  });

  afterEach(async () => {
    controller.abort();
    await finishWrites();
    activeRegistry?.dispose();
    activeRegistry = undefined;
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await getCache().disconnect();
    vi.unstubAllEnvs();
    removeTempDir(directory);
  });

  async function finishWrites() {
    await vi.runAllTimersAsync();
    await Promise.all(write.mock.results.map(({ value }) => value));
  }

  function getRegistry() {
    activeRegistry ??= new RateLimitRegistry({ maxConcurrency: 1 });
    return activeRegistry;
  }

  function request() {
    return target.callApi(prompt, undefined, { abortSignal: controller.signal });
  }

  async function expectPendingWrite() {
    // Drain the response and let the disk adapter schedule its delayed save.
    await vi.advanceTimersByTimeAsync(0);
    expect(write.mock.settledResults).toMatchObject([{ type: 'incomplete' }]);
  }

  it.each([
    {
      message: { refusal: 'Declined', content: 'partial' },
      finishReason: 'stop',
      output: 'Declined',
      hasPartialOutput: false,
      cancel: true,
    },
    {
      message: { content: 'Blocked' },
      finishReason: 'content_filter',
      output: 'Blocked',
      hasPartialOutput: true,
      cancel: true,
    },
    {
      message: { content: 'Blocked' },
      finishReason: 'content_filter',
      output: 'Blocked',
      hasPartialOutput: true,
      cancel: false,
    },
    {
      message: { content: null },
      finishReason: 'content_filter',
      output: 'Content filtered by provider',
      hasPartialOutput: false,
      cancel: true,
    },
  ])(
    'returns the billed refusal "$output" (cancel=$cancel)',
    async ({ message, finishReason, output, cancel, hasPartialOutput }) => {
      vi.mocked(fetch).mockResolvedValueOnce(response(message, finishReason));
      const result = request();
      await expectPendingWrite();
      if (cancel) {
        controller.abort();
      } else {
        await finishWrites();
      }

      await expect(result).resolves.toEqual({
        output,
        tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        cached: false,
        latencyMs: expect.any(Number),
        cost: 0.05,
        isRefusal: true,
        hasPartialOutput,
        finishReason,
        guardrails: { flagged: true },
        metadata: { http: { status: 200, statusText: 'OK', headers } },
      });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { message: { content: 'ordinary output' }, finishReason: 'stop', name: 'AbortError' },
    { message: tool, finishReason: 'tool_calls', name: 'AbortException' },
    { message: tool, finishReason: 'tool_calls', name: 'Error' },
  ])('cancels $finishReason publication with $name', async ({ message, finishReason, name }) => {
    vi.mocked(fetch).mockResolvedValueOnce(response(message, finishReason));
    const reason = Object.freeze(Object.assign(new Error('publication cancelled'), { name }));
    const result = request();
    await expectPendingWrite();
    controller.abort(reason);

    const cancelled = Promise.race([result, setImmediate('waiting')]);
    if (name === 'Error') {
      await expect(cancelled).rejects.toMatchObject({
        name: 'AbortError',
        message: reason.message,
        cause: reason,
      });
    } else {
      await expect(cancelled).rejects.toBe(reason);
    }
    await finishWrites();
    if (finishReason === 'stop') {
      expect(await target.callApi(prompt)).toMatchObject({
        cached: true,
        output: 'ordinary output',
      });
    }
    expect(callback).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['provider', 'grader'])(
    'holds a queued %s until quota resets when the first caller aborts during publication',
    async (boundary) => {
      const completed = `first ${boundary} response`;
      const grade = { pass: true, score: 1, reason: 'accepted B' };
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          response({ content: completed }, 'stop', {
            'ratelimit-limit': '10',
            'ratelimit-remaining': '0',
            'ratelimit-reset': new Date(Date.now() + 1000).toISOString(),
          }),
        )
        .mockResolvedValueOnce(response({ content: JSON.stringify(grade) }));

      const registry = getRegistry();
      const provider = wrapProviderWithRateLimiting(target, registry);
      const learned = vi.fn();
      registry.on('ratelimit:learned', learned);
      function call(output: string, abortSignal: AbortSignal) {
        if (boundary === 'provider') {
          return provider.callApi(output, undefined, { abortSignal });
        }
        return withProviderCallExecutionContext({ abortSignal, rateLimitRegistry: registry }, () =>
          matchesLlmRubric('must pass', output, {
            provider: target,
            rubricPrompt: 'Grade {{output}}.',
          }),
        );
      }
      const metrics = () => Object.values(registry.getMetrics());
      const first = call(prompt, controller.signal);
      await expectPendingWrite();
      const second = call('queued prompt', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(metrics()).toMatchObject([{ activeRequests: 1, queueDepth: 1 }]);

      const reason = Object.freeze(Object.assign(new Error('expired'), { name: 'AbortException' }));
      controller.abort(reason);
      await Promise.all([expect(first).rejects.toBe(reason), vi.advanceTimersByTimeAsync(0)]);
      expect(fetch).toHaveBeenCalledOnce();
      expect(metrics()).toMatchObject([{ activeRequests: 0, failedRequests: 1, queueDepth: 1 }]);

      await vi.advanceTimersByTimeAsync(999);
      await write.mock.results[0].value;
      expect(await readFile(path.join(directory, 'cache.json'), 'utf8')).toContain(completed);
      expect(fetch).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.runAllTimersAsync();
      await expect(second).resolves.toMatchObject(
        boundary === 'provider' ? { output: JSON.stringify(grade) } : grade,
      );
      expect(learned).toHaveBeenCalledOnce();
      expect(metrics()).toMatchObject([
        {
          totalRequests: 2,
          activeRequests: 0,
          queueDepth: 0,
          completedRequests: 1,
          failedRequests: 1,
          retriedRequests: 0,
          rateLimitHits: 0,
        },
      ]);
    },
  );

  it('cancels a pending lookup before its late failure', async () => {
    const lookup = createDeferred<undefined>();
    const started = createDeferred<void>();
    vi.spyOn(getCache(), 'get').mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });
    const pending = request().catch((e) => e);
    await started.promise;
    controller.abort();
    const outcome = await Promise.race([pending, setImmediate('waiting')]);
    lookup.reject(new Error('late lookup failure'));
    await setImmediate();
    expect(outcome).toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a pre-aborted caller before cache lookup or transport', async () => {
    const lookup = vi.spyOn(getCache(), 'get');
    controller.abort();
    await expect(request()).rejects.toBe(controller.signal.reason);
    expect(lookup).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  type Caller = 'with cache' | 'without cache' | 'scheduler off';
  function call(caller: Caller) {
    if (caller === 'with cache') {
      return request();
    }
    const wrapped = wrapProviderWithRateLimiting(target, getRegistry());
    return withCacheEnabled(false, () =>
      wrapped.callApi(prompt, undefined, { abortSignal: controller.signal }),
    );
  }

  const reason = Object.freeze(new DOMException('caller cancelled', 'AbortError'));
  function abortAtEof(
    caller: Caller,
    payload: object,
    status: number,
    statusText: string,
    cause: Error = reason,
  ) {
    // Deliver the bytes on the first read and cancel when the reader reaches EOF.
    const body = new ReadableStream(
      {
        start(stream) {
          stream.enqueue(Buffer.from(JSON.stringify(payload)));
        },
        pull(stream) {
          stream.close();
          controller.abort(cause);
        },
      },
      { highWaterMark: 0 },
    );
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status, statusText, headers }));
    return call(caller);
  }

  function expectFinished(caller: Caller, succeeded: boolean) {
    expect(controller.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    if (caller === 'with cache') {
      return;
    }
    expect(vi.getTimerCount()).toBe(0);
    if (caller === 'scheduler off') {
      expect(getRegistry().getMetrics()).toEqual({});
      return;
    }
    expect(Object.values(getRegistry().getMetrics())).toMatchObject([
      {
        completedRequests: succeeded ? 1 : 0,
        failedRequests: succeeded ? 0 : 1,
        activeRequests: 0,
        queueDepth: 0,
        retriedRequests: 0,
      },
    ]);
  }

  it.each(['without cache', 'scheduler off', 'with cache'] as const)(
    'keeps HTTP 400 as a refusal with its usage (%s)',
    async (caller) => {
      vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', String(caller === 'scheduler off'));
      const billed = caller !== 'with cache';
      const payload = {
        error: { code: 'invalid_prompt', message: 'upstream rejected input' },
        usage: billed ? { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } : undefined,
      };
      await expect(abortAtEof(caller, payload, 400, 'Bad Request')).resolves.toEqual({
        output: `API error: 400 Bad Request\n${JSON.stringify(payload)}`,
        tokenUsage: billed ? { total: 5, prompt: 2, completion: 3, numRequests: 1 } : undefined,
        cached: false,
        latencyMs: expect.any(Number),
        cost: billed ? 0.05 : undefined,
        isRefusal: true,
        guardrails: { flagged: true, flaggedInput: true },
        metadata: { http: { status: 400, statusText: 'Bad Request', headers } },
      });
      expectFinished(caller, true);
    },
  );

  it.each(['without cache', 'with cache'] as const)(
    'keeps HTTP 503 as a diagnostic (%s)',
    async (caller) => {
      const payload = { error: { code: 'server_error', message: 'upstream unavailable' } };
      await expect(abortAtEof(caller, payload, 503, 'Service Unavailable')).resolves.toEqual({
        error: `API error: 503 Service Unavailable\n${JSON.stringify(payload)}`,
        metadata: { http: { status: 503, statusText: 'Service Unavailable', headers } },
      });
      expectFinished(caller, false);
    },
  );

  it.each([
    ['AbortError', 'without cache'],
    ['AbortException', 'without cache'],
    ['AbortError', 'with cache'],
    ['AbortException', 'with cache'],
  ] as const)('rejects a completed success with the original %s (%s)', async (name, caller) => {
    const cause = Object.freeze(Object.assign(new Error('cancelled at EOF'), { name }));
    const payload = { choices: [{ message: { role: 'assistant', content: 'ordinary' } }] };
    await expect(abortAtEof(caller, payload, 200, 'OK', cause)).rejects.toBe(cause);
    expectFinished(caller, false);
  });

  it.each([
    [400, 'without cache'],
    [200, 'with cache'],
    [400, 'with cache'],
    [503, 'with cache'],
  ] as const)('rejects while the %i body is incomplete (%s)', async (status, caller) => {
    const reading = createDeferred<void>();
    vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
      const body = new ReadableStream(
        {
          start(stream) {
            options!.signal!.addEventListener('abort', () => stream.error(reason), { once: true });
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status, headers });
    });
    const pending = call(caller);
    await reading.promise;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(write).not.toHaveBeenCalled();
    expectFinished(caller, false);
  });
});
