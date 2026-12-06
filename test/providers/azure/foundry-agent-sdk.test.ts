import { getEventListeners } from 'node:events';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrapProviderWithRateLimiting } from '../../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../../src/scheduler/rateLimitRegistry';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { withoutCache } from '../openai/shared';
import {
  agent,
  message,
  mockFoundry,
  createProvider as provider,
  reply,
  token,
} from './foundry-agent-transport';

vi.mock('../../../src/logger');

const tool = { type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' };

const failure = (status: number, headers: Record<string, string> = {}, code = 'fixture_error') =>
  Response.json({ error: { code, message: 'fixture failure' } }, { status, headers });

// Probe settlement at a fake-clock deadline even if a request hangs.
async function resultAfter<T>(pending: Promise<T>, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([pending, Promise.resolve(undefined)]);
}

describe('Foundry SDK cancellation and retries', () => {
  const { lookup, respond, getToken } = mockFoundry();
  aroundEach(withoutCache);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    const pendingTimers = vi.getTimerCount();
    vi.restoreAllMocks();
    vi.useRealTimers();
    expect(pendingTimers).toBe(0);
  });

  function stallNextResponse(status: number, headers: Record<string, string> = {}) {
    respond.mockImplementationOnce(async (_body, request) => {
      const body = new ReadableStream({
        start(stream) {
          request.signal.addEventListener(
            'abort',
            () => stream.error(new DOMException('Fixture body aborted', 'AbortError')),
            { once: true },
          );
        },
      });
      return new Response(body, {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });
    });
  }

  it('releases SDK listeners across successful calls sharing a caller signal', async () => {
    const controller = new AbortController();
    const instance = provider();
    for (const prompt of ['one', 'two']) {
      expect(
        await instance.callApi(prompt, undefined, { abortSignal: controller.signal }),
      ).toMatchObject({ output: 'ok' });
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
    expect(controller.signal.aborted).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
    const onLateAbort = vi.fn();
    for (const [, request] of respond.mock.calls) {
      request.signal.addEventListener('abort', onLateAbort);
    }
    controller.abort();
    expect(onLateAbort).not.toHaveBeenCalled();
  });

  it('cancels one concurrent invocation without interrupting another on the same provider', async () => {
    stallNextResponse(200);
    const fetchResponse = createDeferred<Response>();
    respond.mockReturnValueOnce(fetchResponse.promise);
    const cancelledController = new AbortController();
    const activeController = new AbortController();
    const instance = provider({ timeoutMs: 100, retryOptions: { maxRetries: 1 } });
    const cancelled = instance.callApi('cancelled', undefined, {
      abortSignal: cancelledController.signal,
    });
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    const active = instance.callApi('active', undefined, {
      abortSignal: activeController.signal,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(respond).toHaveBeenCalledTimes(2);
      const cancelledSignal = respond.mock.calls[0][1].signal;
      const activeSignal = respond.mock.calls[1][1].signal;

      cancelledController.abort(new Error('cancel only this invocation'));
      await rejected;
      expect(cancelledSignal.aborted).toBe(true);
      expect(activeSignal.aborted).toBe(false);
      expect(activeController.signal.aborted).toBe(false);

      fetchResponse.resolve(Response.json(message('ok')));
      expect(await active).toMatchObject({ output: 'ok', tokenUsage: { numRequests: 1 } });
      expect(respond).toHaveBeenCalledTimes(2);
      expect(getEventListeners(cancelledController.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(activeController.signal, 'abort')).toHaveLength(0);
    } finally {
      cancelledController.abort();
      activeController.abort();
      fetchResponse.resolve(Response.json(message('ok')));
      await Promise.allSettled([cancelled, active]);
    }
  });

  it('accepts the maximum supported timer delay through the real SDK', async () => {
    const fetchResponse = createDeferred<Response>();
    respond.mockReturnValueOnce(fetchResponse.promise);

    const pending = provider({ timeoutMs: 2_147_483_647, retryOptions: { maxRetries: 0 } }).callApi(
      'hello',
    );
    await vi.advanceTimersByTimeAsync(2_147_483_646);
    expect(respond.mock.calls[0][1].signal.aborted).toBe(false);
    fetchResponse.resolve(Response.json(message('ok')));
    expect(await pending).toMatchObject({ output: 'ok' });
    expect(respond).toHaveBeenCalledOnce();
  });

  it('cancels a long retry wait without retained timers or another request', async () => {
    const headers = { 'retry-after-ms': '60000' };
    respond.mockResolvedValueOnce(failure(429, headers, 'rate_limit_exceeded'));
    const controller = new AbortController();
    const instance = provider({ retryOptions: { maxRetries: 1 } });
    const pending = instance.callApi('hello', undefined, { abortSignal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(await resultAfter(pending, 59_999)).toBeUndefined();
    expect(respond).toHaveBeenCalledOnce();

    controller.abort();
    await rejected;

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(respond).toHaveBeenCalledOnce();
  });

  type RetryHint = { status: number; headers: Record<string, string> };
  const immediate = { 'retry-after-ms': '0' };
  const longDelay = { 'retry-after-ms': '60001' };
  const overflowDelay = { 'retry-after-ms': '2147483648' };
  const retryVeto = { 'retry-after': '2', 'x-should-retry': 'false' };
  const clockStart = new Date('2026-01-01T00:00:00Z');

  it.each<RetryHint>([
    { status: 429, headers: { 'retry-after-ms': '60000' } },
    { status: 503, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:01:00 GMT' } },
  ])(
    'recovers at the 60-second retry boundary for HTTP $status ($headers)',
    async ({ status, headers }) => {
      vi.setSystemTime(clockStart);
      respond.mockResolvedValueOnce(failure(status, headers, 'rate_limit_exceeded'));
      const pending = provider({ retryOptions: { maxRetries: 1 } }).callApi('hello');
      await vi.advanceTimersByTimeAsync(59_999);
      expect(respond).toHaveBeenCalledOnce();
      const result = await resultAfter(pending, 1);
      expect(result).toMatchObject({
        output: 'ok',
        tokenUsage: { total: 15, numRequests: 1 },
        metadata: {
          transportRetries: 1,
          usageIncomplete: true,
          costIncomplete: true,
          knownCost: expect.closeTo(60e-6, 12),
        },
      });
      expect(result?.cost).toBeUndefined();
      expect(respond).toHaveBeenCalledTimes(2);
      const retried = respond.mock.calls[1][0];
      expect(retried).toEqual(respond.mock.calls[0][0]);
      expect(retried.agent_reference).toEqual({ name: agent.name, type: 'agent_reference' });
      expect(retried).not.toHaveProperty('agent');
    },
  );

  it.each([
    ['fixture failure', { error: 'Error in Azure Foundry Agent API call: 503 fixture failure' }],
    ['Service unavailable', { error: 'Service error: 503 Service unavailable' }],
    ['Too many requests', { error: 'Rate limit exceeded: 503 Too many requests' }],
    [
      'Content filter triggered: The prompt contained inappropriate content',
      {
        guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
        output: expect.stringContaining('content filtering system'),
      },
    ],
    [
      'content_filter',
      {
        output:
          "The generated content was filtered due to triggering Azure OpenAI Service's content filtering system.",
        guardrails: { flagged: true, flaggedInput: false, flaggedOutput: true },
      },
    ],
  ] as const)(
    'preserves non-429 error formatting with an oversized delay: %s',
    async (message, expected) => {
      const headers = { 'retry-after': '61' };
      respond.mockResolvedValueOnce(
        Response.json({ error: { message, code: 'insufficient_quota' } }, { status: 503, headers }),
      );
      const result = await provider().callApi('hello');
      expect(result).toMatchObject(expected);
      expect(result.metadata).toMatchObject({
        rateLimitRetryable: false,
        http: { status: 503, headers },
      });
      expect(result.metadata?.rateLimitKind).toBeUndefined();
      expect(respond).toHaveBeenCalledOnce();
    },
  );

  it.each<RetryHint & { stalled: boolean; maxRetries?: number }>([
    { status: 429, headers: longDelay, stalled: false },
    { status: 429, headers: overflowDelay, stalled: false, maxRetries: 0 },
    { status: 503, headers: { 'retry-after': '2147484' }, stalled: false, maxRetries: 0 },
    { status: 429, headers: longDelay, stalled: true },
    { status: 429, headers: retryVeto, stalled: true },
    { status: 503, headers: { 'retry-after': 'Sun, 01 Feb 2026 00:00:00 GMT' }, stalled: true },
    { status: 503, headers: retryVeto, stalled: true },
  ])(
    'releases the queued call after HTTP $status ($headers, stalled: $stalled)',
    async ({ status, headers: hint, stalled, maxRetries = 2 }) => {
      vi.setSystemTime(clockStart);
      const headers = {
        ...hint,
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': status === 429 ? '2147484s' : '120s',
      };
      if (stalled) {
        stallNextResponse(status, headers);
      } else {
        const error = { code: 'rate_limit_exceeded', message: 'Too many requests' };
        respond.mockResolvedValueOnce(Response.json({ error }, { status, headers }));
      }
      const instance = provider({ timeoutMs: 10, retryOptions: { maxRetries } });
      const restoreEnv = mockProcessEnv({ PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false' });
      const registry = new RateLimitRegistry({ maxConcurrency: 1, queueTimeoutMs: 0 });
      const scheduled = wrapProviderWithRateLimiting(instance, registry);
      const controller = new AbortController();
      const execute = (prompt: string) =>
        scheduled.callApi(prompt, undefined, { abortSignal: controller.signal });
      const pendingLookup = createDeferred<Response>();
      lookup.mockReturnValueOnce(pendingLookup.promise);
      try {
        const pending = Promise.all([execute('first'), execute('next')]);
        await vi.advanceTimersByTimeAsync(0);
        const metrics = Object.values(registry.getMetrics())[0];
        pendingLookup.resolve(Response.json(agent));
        expect(metrics.queueDepth).toBe(1);
        const result = await resultAfter(pending, stalled ? 10 : 0);
        expect(result).toMatchObject([
          {
            error: expect.stringContaining(stalled ? 'Request timed out.' : 'Too many requests'),
            tokenUsage: { numRequests: 1 },
            metadata: {
              usageIncomplete: true,
              costIncomplete: true,
              rateLimitRetryable: false,
              http: { status, headers },
            },
          },
          { output: 'ok' },
        ]);
        if (status === 429) {
          expect(result?.[0].metadata?.rateLimitKind).toBe('rate_limit');
        }
        expect(result?.[0].metadata?.transportRetries).toBeUndefined();
        expect(respond).toHaveBeenCalledTimes(2);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        expect(Object.values(registry.getMetrics())[0]).toMatchObject({
          activeRequests: 0,
          queueDepth: 0,
          rateLimitHits: 0,
          retriedRequests: 0,
        });
      } finally {
        controller.abort();
        registry.dispose();
        restoreEnv();
      }
    },
  );

  it('retains actual prior retry accounting when a later delay is excessive', async () => {
    respond.mockResolvedValueOnce(failure(503, immediate));
    respond.mockResolvedValueOnce(failure(429, { 'retry-after': '61' }, 'rate_limit_exceeded'));
    const pending = provider().callApi('hello');
    expect(await resultAfter(pending, 0)).toMatchObject({
      error: expect.stringContaining('429'),
      tokenUsage: { numRequests: 1 },
      metadata: { transportRetries: 1, rateLimitRetryable: false, costIncomplete: true },
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a timed-out credential acquisition for a tool continuation', async () => {
    const stalled = createDeferred<ReturnType<typeof token>>();
    getToken
      .mockResolvedValueOnce(token('lookup'))
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce(token('retry-token'));
    respond.mockResolvedValueOnce(reply('tool_response', [tool]));
    const lookup = vi.fn().mockResolvedValue('tool result');
    const pending = provider({
      timeoutMs: 10,
      retryOptions: { maxRetries: 1 },
      functionToolCallbacks: { lookup },
    }).callApi('hello');
    expect(await resultAfter(pending, 510)).toMatchObject({
      output: 'ok',
      tokenUsage: { total: 30, numRequests: 2 },
      metadata: { transportRetries: 1 },
    });
    expect(lookup).toHaveBeenCalledOnce();
    stalled.resolve(token('late-token'));
    await vi.advanceTimersByTimeAsync(0);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond.mock.calls[0][1].headers.get('authorization')).toBe('Bearer retry-token');
    expect(respond.mock.calls[1][0]).toMatchObject({
      previous_response_id: 'tool_response',
      agent_reference: { name: agent.name, type: 'agent_reference' },
      input: [{ type: 'function_call_output', call_id: 'call_1', output: 'tool result' }],
    });
  });

  it('retries a connection failure from the OpenAI SDK', async () => {
    respond.mockRejectedValueOnce(new TypeError('fixture connection failure'));
    const pending = provider({ retryOptions: { maxRetries: 1 } }).callApi('hello');
    expect(await resultAfter(pending, 500)).toMatchObject({
      output: 'ok',
      tokenUsage: { numRequests: 1 },
      metadata: { transportRetries: 1 },
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('does not turn a stalled non-retryable HTTP body into a connection retry', async () => {
    stallNextResponse(400);
    const pending = provider({ timeoutMs: 10, retryOptions: { maxRetries: 1 } }).callApi('hello');
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      error: 'Error in Azure Foundry Agent API call: Request timed out.',
      metadata: { http: { status: 400 } },
    });
    expect(respond).toHaveBeenCalledOnce();
  });

  it('keeps observed error headers isolated across concurrent invocations', async () => {
    stallNextResponse(503, { 'retry-after': '61' });
    const instance = provider({ timeoutMs: 10, retryOptions: { maxRetries: 1 } });
    const first = instance.callApi('first');
    await vi.advanceTimersByTimeAsync(1);
    const next = instance.callApi('next');
    await vi.advanceTimersByTimeAsync(0);
    expect(await next).toMatchObject({ output: 'ok' });
    await vi.advanceTimersByTimeAsync(9);
    expect(await first).toMatchObject({
      error: expect.stringContaining('Request timed out.'),
      metadata: { rateLimitRetryable: false, http: { status: 503 } },
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it.each<RetryHint & { delayMs: number }>([
    { status: 200, headers: {}, delayMs: 500 },
    { status: 503, headers: {}, delayMs: 500 },
    { status: 429, headers: { 'retry-after': '2' }, delayMs: 2000 },
    { status: 503, headers: { 'retry-after': '2' }, delayMs: 2000 },
  ])(
    'retries a stalled $status body $delayMs ms after the attempt deadline',
    async ({ status, headers, delayMs }) => {
      stallNextResponse(status, headers);
      const controller = new AbortController();
      const pending = provider({ timeoutMs: 10, retryOptions: { maxRetries: 1 } }).callApi(
        'hello',
        undefined,
        { abortSignal: controller.signal },
      );
      await vi.advanceTimersByTimeAsync(10 + delayMs - 1);
      expect(respond).toHaveBeenCalledOnce();
      expect(respond.mock.calls[0][1].signal.aborted).toBe(true);
      expect(await resultAfter(pending, 1)).toMatchObject({
        output: 'ok',
        tokenUsage: { total: 15, numRequests: 1 },
        metadata: { transportRetries: 1, usageIncomplete: true, costIncomplete: true },
      });
      expect(respond).toHaveBeenCalledTimes(2);
      expect(controller.signal.aborted).toBe(false);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it.each([
    { timeoutMs: undefined, deadline: 600_000 },
    { timeoutMs: 10, deadline: 10 },
  ])(
    'bounds the initial body at $deadline ms with zero retries',
    async ({ timeoutMs, deadline }) => {
      stallNextResponse(503);
      const controller = new AbortController();
      const pending = provider({ timeoutMs, retryOptions: { maxRetries: 0 } }).callApi(
        'hello',
        undefined,
        { abortSignal: controller.signal },
      );
      expect(await resultAfter(pending, deadline - 1)).toBeUndefined();
      expect(await resultAfter(pending, 1)).toMatchObject({
        error: expect.stringContaining('Request timed out'),
        tokenUsage: { numRequests: 1 },
        metadata: { usageIncomplete: true, costIncomplete: true, knownCost: 0 },
      });
      expect(respond).toHaveBeenCalledOnce();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it('applies the prompt deadline and zero retries to a tool continuation', async () => {
    respond.mockResolvedValueOnce(reply('first', [tool]));
    stallNextResponse(503);
    const pending = provider({
      timeoutMs: 1000,
      retryOptions: { maxRetries: 2 },
      functionToolCallbacks: { lookup: async () => 'sunny' },
    }).callApi('hello', {
      prompt: { config: { timeoutMs: 250, retryOptions: { maxRetries: 0 } } },
    } as any);
    expect(await resultAfter(pending, 249)).toBeUndefined();
    expect(await resultAfter(pending, 1)).toMatchObject({
      error: expect.stringContaining('Request timed out'),
      tokenUsage: { total: 15, numRequests: 2 },
      metadata: {
        usageIncomplete: true,
        costIncomplete: true,
        knownCost: expect.closeTo(60e-6, 12),
      },
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('keeps caller cancellation distinct from a stalled body timeout', async () => {
    stallNextResponse(503, { 'retry-after': '61' });
    const controller = new AbortController();
    const pending = provider({ timeoutMs: 10, retryOptions: { maxRetries: 1 } }).callApi(
      'hello',
      undefined,
      { abortSignal: controller.signal },
    );
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    await rejected;

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(respond).toHaveBeenCalledOnce();
  });

  it.each(['caller', 'deadline'])(
    'cancels pending credential acquisition by %s before a late token can start HTTP',
    async (reason) => {
      const stalled = createDeferred<ReturnType<typeof token>>();
      getToken.mockResolvedValueOnce(token('lookup')).mockReturnValueOnce(stalled.promise);
      const controller = new AbortController();
      const pending = provider({ timeoutMs: 10, retryOptions: { maxRetries: 0 } }).callApi(
        'hello',
        undefined,
        { abortSignal: controller.signal },
      );
      expect(await resultAfter(pending, 9)).toBeUndefined();
      expect(getToken).toHaveBeenCalledTimes(2);
      if (reason === 'caller') {
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        expect(await resultAfter(pending, 1)).toMatchObject({
          error: expect.stringContaining('Request timed out'),
        });
      }
      stalled.resolve(token('late-token'));
      await vi.advanceTimersByTimeAsync(0);
      expect(respond).not.toHaveBeenCalled();
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    },
  );

  it.each([
    [400, { 'x-should-retry': 'true', 'retry-after-ms': '0' }, 'fixture_error', 2],
    [503, { 'x-should-retry': 'false' }, 'fixture_error', 1],
    [401, {}, 'fixture_error', 1],
    [408, {}, 'fixture_error', 2],
    [409, {}, 'fixture_error', 2],
    [429, { 'x-should-retry': 'true' }, 'insufficient_quota', 1],
  ] as const)(
    'applies retry hints and hard-quota precedence for status %s (%j)',
    async (status, headers, code, attempts) => {
      respond.mockResolvedValueOnce(failure(status, headers, code));
      const pending = provider({ retryOptions: { maxRetries: 1 } }).callApi('hello');
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(respond).toHaveBeenCalledTimes(attempts);
      if (attempts === 2) {
        expect(result.output).toBe('ok');
      } else {
        expect(result.error).toBeDefined();
        expect(result.metadata?.transportRetries).toBeUndefined();
      }
    },
  );

  it.each([
    [{ code: 'insufficient_quota' }, {}, 'quota'],
    [{ code: 'new_billing_code', type: 'insufficient_quota' }, {}, 'quota'],
    [{ code: 'insufficient_quota' }, { 'Retry-After': '2' }, 'rate_limit'],
    [
      { code: 'credit_balance_exhausted', type: 'insufficient_quota' },
      { 'Retry-After': '2' },
      'quota',
    ],
  ] as const)(
    'classifies the model billing response %j with headers %j',
    async (error, headers, kind) => {
      respond.mockResolvedValueOnce(
        Response.json(
          { error: { ...error, message: 'model diagnostic' } },
          { status: 429, headers },
        ),
      );
      const result = await provider({ retryOptions: { maxRetries: 0 } }).callApi('hello');
      expect(result.metadata).toMatchObject({ rateLimitKind: kind, http: { status: 429 } });
      expect(result.error).toContain(kind === 'quota' ? 'Quota exceeded' : 'Rate limit exceeded');
      expect(result.error).toContain('model diagnostic');
      expect(result.error).toContain(error.code);
      expect(result.error?.includes('Retries will not help')).toBe(kind === 'quota');
    },
  );

  it('returns throttling metadata when the service sends an empty 429', async () => {
    respond.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const result = await provider({ retryOptions: { maxRetries: 0 } }).callApi('hello');
    expect(result.error).toContain('Rate limit exceeded');
    expect(result.metadata?.rateLimitKind).toBe('rate_limit');
    expect(result.metadata?.http).toHaveProperty('headers', {});
  });

  it.each([
    { config: {}, headers: immediate, attempts: 3, transportRetries: 2 },
    {
      config: { retryOptions: { maxRetries: 0 } },
      headers: { 'retry-after-ms': '60000' },
      attempts: 1,
      transportRetries: undefined,
    },
  ])(
    'stops after $attempts attempts with $config',
    async ({ config, headers, attempts, transportRetries }) => {
      respond.mockImplementation(async () => failure(503, headers));
      const pending = provider(config).callApi('hello');
      const result = await resultAfter(pending, 1);
      expect(result).toMatchObject({
        error: expect.stringContaining('503'),
        tokenUsage: { numRequests: 1 },
      });
      expect(result?.metadata?.transportRetries).toBe(transportRetries);
      expect(respond).toHaveBeenCalledTimes(attempts);
    },
  );
  it('uses the public client retry default and stops at its configured limit', async () => {
    const { FoundryProjectClient } = await import(
      '../../../src/providers/azure/foundryProjectClient'
    );
    const original = FoundryProjectClient.prototype.getOpenAIClient;
    vi.spyOn(FoundryProjectClient.prototype, 'getOpenAIClient').mockImplementation(function (
      this: InstanceType<typeof FoundryProjectClient>,
    ) {
      return original.call(this).withOptions({ maxRetries: 1 });
    });
    respond.mockImplementation(async () => failure(503, { 'retry-after-ms': '0' }));
    const pending = provider().callApi('hello');
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.error).toContain('503');
    expect(result.tokenUsage?.numRequests).toBe(1);
    expect(result.metadata?.transportRetries).toBe(1);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
