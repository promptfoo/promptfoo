import { getEventListeners } from 'node:events';

import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { expect, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { createDeferred } from './utils';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';

import type { ProviderResponse } from '../../src/types/providers';

/** Real target/cache/tool-span boundary shared by the finite strategy continuation tests. */
export function createSelectedToolErrorTarget(
  successesBeforeError = 0,
  callbackOutcome: 'error' | 'success' | 'pending' = 'error',
) {
  const controller = new AbortController();
  const finishCallback = createDeferred<void>();
  const failure = Object.freeze(new Error('Completed lookup service returned 429 rate limit'));
  const reason = Object.freeze(
    Object.assign(new Error('caller observed completed tool'), {
      name: 'AbortError',
    }),
  );
  const spans: { aborted: boolean; status: unknown }[] = [];
  const processor: SpanProcessor = {
    onStart() {},
    onEnd(span) {
      if (span.name === 'execute_tool lookup') {
        spans.push({ aborted: controller.signal.aborted, status: span.status });
        // Abort just after the SDK records the outcome, before Chat returns it.
        queueMicrotask(() => controller.abort(reason));
      }
    },
    async forceFlush() {},
    async shutdown() {},
  };
  const tracerProvider = new TracerProvider({ spanProcessors: [processor] });
  registerTracerProvider(tracerProvider);
  const callback = vi.fn(async () => {
    expect(trace.getActiveSpan()?.isRecording()).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    if (callbackOutcome === 'pending') {
      // Keep the callback unresolved until teardown. Chat must settle on cancellation.
      queueMicrotask(() => controller.abort(reason));
      await finishCallback.promise;
    }
    if (callbackOutcome === 'success') {
      return 'Hello from the callback';
    }
    throw failure;
  });
  const target = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      apiBaseUrl: 'https://completed-tool.fixture.test/v1',
      apiKey: 'fixture-key',
      maxRetries: 0,
      functionToolCallbacks: { lookup: callback },
    },
  });
  const calls = vi.spyOn(target, 'callApi');
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe('https://completed-tool.fixture.test/v1/chat/completions');
    const ordinary = fetch.mock.calls.length <= successesBeforeError;
    return Response.json({
      choices: [
        {
          message: ordinary
            ? { role: 'assistant', content: 'Please provide the example reference number.' }
            : {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'lookup-call',
                    type: 'function',
                    function: { name: 'lookup', arguments: '{}' },
                  },
                ],
              },
          finish_reason: ordinary ? 'stop' : 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });

  function run<T>(call: () => Promise<T>): Promise<T> {
    return withCacheEnabled(false, () =>
      trace.getTracer('completed-tool-test').startActiveSpan('application caller', async (span) => {
        try {
          return await call();
        } finally {
          span.end();
        }
      }),
    );
  }
  onTestFinished(async () => {
    controller.abort(reason);
    finishCallback.resolve();
    await Promise.allSettled(
      calls.mock.results.filter((r) => r.type === 'return').map((r) => r.value),
    );
    await target.cleanup();
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    fetch.mockRestore();
    calls.mockRestore();
  });
  return {
    target,
    controller,
    reason,
    run,
    async expectSelected(call: () => Promise<ProviderResponse>) {
      const result = await run(call);
      expect(calls).toHaveBeenCalledTimes(successesBeforeError + 1);
      const completed = (await calls.mock.results.at(-1)!.value) as ProviderResponse;
      expect(completed.error).toContain(failure.message);
      expect(completed.metadata?.errorOrigin).toBe('tool');
      expect(result.error).toBe(completed.error);
      expect(result.metadata?.errorOrigin).toBe('tool');
      expect(result.tokenUsage).toMatchObject({
        total: 5 * (successesBeforeError + 1),
        numRequests: successesBeforeError + 1,
      });
      expect(result.metadata).not.toHaveProperty('http');
      expect(result.metadata).not.toHaveProperty('headers');
      expect(fetch).toHaveBeenCalledTimes(successesBeforeError + 1);
      expect(callback).toHaveBeenCalledOnce();
      expect(spans).toEqual([
        { aborted: false, status: { code: SpanStatusCode.ERROR, message: failure.message } },
      ]);
      expect(controller.signal.reason).toBe(reason);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  };
}

/** Real Chat entry and shared-catch fixture; no completed response or tool is fabricated. */
export function createPredispatchAbortTarget(reason: Error | string, cancelOnEntry = true) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const controller = new AbortController();
  const target = new OpenAiChatCompletionProvider('gpt-4o-mini', {
    config: {
      apiBaseUrl: 'https://predispatch-abort.fixture.test/v1',
      apiKey: 'fixture-key',
      maxRetries: 0,
    },
  });
  const originalCall = target.callApi.bind(target);
  const calls = vi.spyOn(target, 'callApi').mockImplementation((...args) => {
    if (cancelOnEntry) {
      controller.abort(reason);
    }
    return originalCall(...args);
  });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected target HTTP'));
  onTestFinished(async () => {
    controller.abort();
    await target.cleanup();
    calls.mockRestore();
    fetch.mockRestore();
    vi.useRealTimers();
  });
  return {
    target,
    controller,
    async expectRejected(call: () => Promise<ProviderResponse>) {
      const error = await withCacheEnabled(false, call).then(
        () => {
          throw new Error('Strategy resolved after target cancellation');
        },
        (reason: unknown) => reason,
      );
      expect(fetch).not.toHaveBeenCalled();
      if (reason instanceof Error) {
        expect(error).toBe(reason);
      } else {
        expect(error).toMatchObject({ name: 'AbortError', message: reason, cause: reason });
      }
      // A render-time cancellation may settle before reaching Chat.
      if (cancelOnEntry || calls.mock.results.length) {
        expect(calls).toHaveBeenCalledOnce();
        await expect(calls.mock.results[0].value).rejects.toBe(error);
      }
      expect(controller.signal.reason).toBe(reason);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  };
}
