import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';

import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import {
  executeProviderFunctionCallback,
  FunctionCallbackHandler,
} from '../../src/providers/functionCallbackUtils';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import {
  getProviderTokenUsage,
  trackResponseUsage,
  withTokenUsageTracking,
} from '../../src/util/tokenUsage';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createDeferred, mockProcessEnv } from '../util/utils';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace';

import type { AssistantFunctionCallback } from '../../src/providers/openai/types';
import type { ProviderResponse } from '../../src/types/providers';

vi.mock('../../src/logger');

describe('callback outcomes with real tool spans', () => {
  let controller: AbortController;
  let spans: ReadableSpan[];
  let afterTool: (() => void) | undefined;
  let tracerProvider: TracerProvider;
  let restoreEnvironment: () => void;

  beforeEach(() => {
    restoreEnvironment = mockProcessEnv({
      OPENAI_API_KEY: 'fixture-key',
      OPENAI_ORGANIZATION: undefined,
      PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_RETRY_5XX: 'false',
    });
    controller = new AbortController();
    spans = [];
    afterTool = undefined;
    const processor: SpanProcessor = {
      onStart() {},
      onEnd(span) {
        if (span.name === 'execute_tool lookup') {
          spans.push(span);
          // The caller reacts in a separate continuation after OTel finishes the span.
          if (afterTool) {
            queueMicrotask(afterTool);
          }
        }
      },
      async forceFlush() {},
      async shutdown() {},
    };
    tracerProvider = new TracerProvider({ spanProcessors: [processor] });
    registerTracerProvider(tracerProvider);
  });

  afterEach(async () => {
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    vi.restoreAllMocks();
    restoreEnvironment();
  });

  function onlySpan() {
    expect(spans).toHaveLength(1);
    return spans[0];
  }

  function inParent<T>(fn: () => Promise<T>): Promise<T> {
    return trace
      .getTracer('callback-span-fixture')
      .startActiveSpan('application caller', async (span) => {
        try {
          expect(span.isRecording()).toBe(true);
          return await fn();
        } finally {
          span.end();
        }
      });
  }

  async function responses(
    call: object,
    lookup: AssistantFunctionCallback | string,
    name = 'lookup',
  ) {
    const provider = new OpenAiResponsesProvider('gpt-4o', {
      config: { apiKey: 'fixture', functionToolCallbacks: { [name]: lookup } },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ output: [call] }));
    return inParent(() => withCacheEnabled(false, () => provider.callApi('fixture')));
  }

  it.each([
    [{ id: 'tool-id' }, 'tool-id'],
    [{ id: 'item-id', call_id: 'call-id' }, 'call-id'],
  ] as const)('traces the Responses call with its tool identifier %s', async (ids, expected) => {
    const call = { ...ids, type: 'function_call', name: 'lookup', arguments: '{"item":42}' };
    const result = await responses(call, async () => 'shipped');
    expect(result.output).toBe('shipped');
    expect(onlySpan().attributes).toMatchObject({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.call.id': expected,
      'tool.arguments': '{"item":42}',
      'tool.output': 'shipped',
    });
  });

  it.each([
    ['unavailable module', 'file://missing-callback.js', 'missing-callback.js'],
    [
      'non-callable file export',
      'file://test/fixtures/file-script-assertions/rubric-generator.cjs:constant',
      "must export a named function 'constant'",
    ],
    ['malformed inline callback', '(() =>', 'Unexpected'],
    ['invalid configuration', 123, 'Invalid callback configuration'],
    ['non-serializable result', () => ({ orderId: 123n }), 'BigInt'],
  ] as const)(
    'records %s as a tool failure before the handler falls back',
    async (_, callback, message) => {
      const call = { id: 'tool-id', type: 'function_call', name: 'lookup' };
      const result = await responses(call, callback as AssistantFunctionCallback | string);
      expect(JSON.parse(result.output)).toEqual(call);
      expect(onlySpan()).toMatchObject({
        status: { code: SpanStatusCode.ERROR, message: expect.stringContaining(message) },
        attributes: { 'tool.is_error': true, 'gen_ai.tool.call.id': 'tool-id' },
      });
    },
  );

  function invoke(lookup: (args: string) => unknown) {
    return executeProviderFunctionCallback({
      functionName: 'lookup',
      args: '{"item":42}',
      callId: 'call-id',
      callbacks: { lookup },
      cache: {},
      abortSignal: controller.signal,
    });
  }

  it('keeps unresolved arguments out of logs and creates no tool span', async () => {
    vi.mocked(logger.debug).mockClear();
    await expect(
      inParent(() =>
        executeProviderFunctionCallback({
          functionName: 'lookup',
          args: 'private payload',
          callbacks: {},
          cache: {},
        }),
      ),
    ).rejects.toThrow("No callback found for function 'lookup'");
    expect(spans).toHaveLength(0);
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('private payload'));
  });

  it('falls back to a string for non-JSON output and omits it from the span', async () => {
    vi.mocked(logger.warn).mockClear();
    expect(await inParent(() => invoke(() => ({ value: 1n })))).toBe('[object Object]');
    expect(onlySpan().attributes).not.toHaveProperty('tool.output');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('BigInt'));
  });

  it('records the raw tool failure and delivers its JSON to the caller', async () => {
    const failure = { isError: true, error: 'fixture failure' };
    expect(await inParent(() => invoke(() => failure))).toBe(JSON.stringify(failure));
    expect(onlySpan()).toMatchObject({
      status: { code: SpanStatusCode.ERROR, message: failure.error },
      attributes: { 'tool.is_error': true },
    });
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'dispatches %s only if it is an own callback',
    async (name) => {
      const call = { type: 'function_call', name, arguments: '{"item":42}' };
      const input = { functionName: name, args: call.arguments, cache: {} };
      const lookup = vi.fn(async () => 'configured callback');
      await expect(executeProviderFunctionCallback({ ...input, callbacks: {} })).rejects.toThrow(
        "No callback found for function '" + name + "'",
      );
      expect(JSON.parse((await responses(call, lookup)).output)).toEqual(call);
      expect(lookup).not.toHaveBeenCalled();
      expect(
        await executeProviderFunctionCallback({ ...input, callbacks: { [name]: lookup } }),
      ).toBe('configured callback');
      expect((await responses(call, lookup, name)).output).toBe('configured callback');
      expect(lookup).toHaveBeenCalledTimes(2);
    },
  );

  it('returns an explicit undefined output when the handler callback returns undefined', async () => {
    const lookup = vi.fn();
    const handler = new FunctionCallbackHandler();
    const result = await handler.processCall({ name: 'lookup', arguments: '{}' }, { lookup });
    expect(result).toStrictEqual({ output: undefined, isError: false });
  });

  it.each(['Error', 'AbortError', 'AbortException'])(
    'preserves the independent %s when its error span triggers cancellation',
    async (name) => {
      const failure = Object.freeze(
        Object.assign(new Error('callback failure'), {
          name,
          cause: Object.freeze({ operation: 'callback' }),
        }),
      );
      const reason = new DOMException('caller stop', 'AbortError');
      let active: string | undefined;
      const callback = vi.fn(async () => {
        active = trace.getActiveSpan()?.spanContext().spanId;
        throw failure;
      });
      afterTool = () => controller.abort(reason);

      await expect(inParent(() => invoke(callback))).rejects.toBe(failure);
      expect(callback).toHaveBeenCalledExactlyOnceWith('{"item":42}');
      expect(controller.signal.reason).toBe(reason);
      expect(active).toBe(onlySpan().spanContext().spanId);
      expect(onlySpan()).toMatchObject({
        status: { code: SpanStatusCode.ERROR, message: failure.message },
        attributes: { 'tool.is_error': true, 'error.type': name, 'gen_ai.tool.call.id': 'call-id' },
      });
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('cancels delivery when the successful span triggers cancellation', async () => {
    const reason = Object.assign(new Error('no longer needed'), { name: 'AbortException' });
    afterTool = () => controller.abort(reason);
    await expect(inParent(() => invoke(() => ({ answer: 42 })))).rejects.toBe(reason);
    expect(onlySpan()).toMatchObject({
      status: { code: SpanStatusCode.OK },
      attributes: { 'tool.output': '{"answer":42}' },
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it.each(['resolve', 'reject'])(
    'ends one span while a cancelled callback remains pending (late %s)',
    async (settlement) => {
      const late = createDeferred<string>();
      const callback = vi.fn(() => late.promise);
      const pending = inParent(() => invoke(callback));
      try {
        expect(callback).toHaveBeenCalledExactlyOnceWith('{"item":42}');
        expect(spans).toHaveLength(0);
        if (settlement === 'reject') {
          controller.abort();
          await expect(Promise.race([pending, setImmediate()])).rejects.toBe(
            controller.signal.reason,
          );
          late.reject(new Error('late failure'));
        } else {
          controller.abort(Object.freeze({ owner: 'caller' }));
          const error = await Promise.race([pending, setImmediate()]).catch((e) => e);
          expect(error).toMatchObject({ name: 'AbortError' });
          expect(error.cause).toBe(controller.signal.reason);
        }
        expect(spans).toHaveLength(1);
      } finally {
        late.resolve('late result');
        await setImmediate();
      }
      expect(spans).toHaveLength(1);
      expect(callback).toHaveBeenCalledOnce();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('requires an active parent to create a tool span', async () => {
    const lookup = () => ({ answer: 42 });
    await expect(invoke(lookup)).resolves.toBe('{"answer":42}');
    expect(spans).toHaveLength(0);
    await expect(inParent(() => invoke(lookup))).resolves.toBe('{"answer":42}');
    expect(onlySpan().status.code).toBe(SpanStatusCode.OK);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('skips callback dispatch and tracing for a pre-aborted caller', async () => {
    const callback = vi.fn();
    controller.abort('stopped');
    await expect(inParent(() => invoke(callback))).rejects.toMatchObject({
      name: 'AbortError',
      message: 'stopped',
      cause: 'stopped',
    });
    expect(callback).not.toHaveBeenCalled();
    expect(spans).toHaveLength(0);
  });

  async function checkAccounting(fresh: ProviderResponse, replay: ProviderResponse) {
    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, fresh);
    accumulateResponseTokenUsage(usage, replay);
    expect(usage).toMatchObject({ total: 10, cached: 5, numRequests: 2 });
    expect(usage.incurredTokenUsage).toMatchObject({ total: 5, numRequests: 1 });

    const trackingId = randomUUID();
    const record = await withTokenUsageTracking(async () => {
      trackResponseUsage(trackingId, fresh);
      trackResponseUsage(trackingId, replay);
      return {};
    });
    expect(getProviderTokenUsage(record).get(trackingId)).toMatchObject({
      total: 5,
      prompt: 2,
      completion: 3,
      cached: 5,
      numRequests: 1,
    });
  }

  const toolCalls = ['lookup', 'later'].map((name) => ({
    id: name + '-id',
    type: 'function',
    function: { name, arguments: '{}' },
  }));
  const data = {
    choices: [
      {
        message: { role: 'assistant', content: null, tool_calls: toolCalls },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const responseHeaders = { 'content-type': 'application/json', 'x-request-id': 'model-response' };
  const rateLimit = 'Downstream callback returned 429 rate limit';

  it.each([
    { message: 'Independent failure', abort: false, cached: false },
    { message: 'Independent failure', abort: true, cached: false },
    { message: rateLimit, abort: true, cached: false },
    { message: rateLimit, abort: true, cached: true },
  ])(
    'keeps Chat billing and quota after $message (abort=$abort, cached=$cached)',
    async ({ message, abort, cached }) => {
      const failure = Object.assign(new Error(message), { name: 'AbortException' });
      const lookup = vi.fn(async () => {
        throw failure;
      });
      const later = vi.fn();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        Response.json(data, { headers: responseHeaders, statusText: 'OK' }),
      );

      const raw = await loadApiProvider('openai:chat:gpt-4o-mini', {
        options: {
          config: {
            apiKey: 'fixture',
            cost: 0.25,
            maxRetries: 0,
            functionToolCallbacks: { lookup, later },
          },
        },
      });
      const registry = new RateLimitRegistry({ maxConcurrency: 1, minConcurrency: 1 });
      const wrapped = wrapProviderWithRateLimiting(raw, registry);
      try {
        const { fresh, result } = await withCacheNamespace(randomUUID(), () =>
          withCacheEnabled(cached, async () => {
            const fresh = cached ? await raw.callApi('fixture') : undefined;
            spans.length = 0;
            if (abort) {
              afterTool = () => controller.abort();
            }
            const result = await inParent(() =>
              wrapped.callApi(
                'fixture',
                undefined,
                abort ? { abortSignal: controller.signal } : undefined,
              ),
            );
            return { fresh, result };
          }),
        );

        expect(onlySpan().status).toEqual({ code: SpanStatusCode.ERROR, message });
        expect(onlySpan().attributes['error.type']).toBe(failure.name);
        expect(controller.signal.aborted).toBe(abort);
        expect(lookup).toHaveBeenCalledTimes(cached ? 2 : 1);
        expect(later).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledOnce();
        expect(registry.getMetrics()[getRateLimitKey(raw)]).toMatchObject({
          totalRequests: 1,
          completedRequests: abort ? 0 : 1,
          failedRequests: abort ? 1 : 0,
          activeRequests: 0,
          queueDepth: 0,
          retriedRequests: 0,
          rateLimitHits: 0,
        });
        if (!abort) {
          expect(result.error).toBeUndefined();
          expect(result.output).toEqual(toolCalls);
          expect(result.metadata?.errorOrigin).toBeUndefined();
          return;
        }

        expect(result).toMatchObject({
          error: 'API error: ' + String(failure) + ': ' + JSON.stringify(data),
          metadata: {
            errorOrigin: 'tool',
            http: { status: 200, statusText: 'OK', headers: responseHeaders },
          },
          cached,
          cost: cached ? 0 : 1.25,
          latencyMs: expect.any(Number),
        });
        expect(result.output).toBeUndefined();
        if (cached) {
          expect(fresh).toMatchObject({ cached: false, output: toolCalls });
          expect(result.latencyMs).toBe(fresh!.latencyMs);
          expect(result.tokenUsage).toMatchObject({ total: 5, cached: 5 });
          await checkAccounting(fresh!, result);
        } else {
          expect(result.tokenUsage).toEqual({ total: 5, prompt: 2, completion: 3, numRequests: 1 });
        }
      } finally {
        await raw.cleanup?.();
        registry.dispose();
      }
    },
  );
});
