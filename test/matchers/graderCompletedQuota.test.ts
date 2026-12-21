import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import {
  withProviderCallExecutionContext,
  withProviderCallTracingContext,
} from '../../src/scheduler/providerCallExecutionContext';
import { ProviderGroupedCallQueue } from '../../src/scheduler/providerCallQueue';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import type { ApiProvider } from '../../src/types/providers';

const grade = { pass: true, score: 1, reason: 'local grader accepted B' };
const headers = { 'content-type': 'application/json', 'x-request-id': 'grader-fixture' };
const context = {
  prompt: { raw: 'target prompt', label: 'target' },
  vars: { source: 'caller' },
  isGrading: false,
  bustCache: true,
  tracestate: 'vendor=state',
  evaluationId: 'grader-quota-eval',
  testIdx: 7,
  promptIdx: 2,
  repeatIndex: 1,
};
const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
const tracing: ProviderCallTracingContext = {
  getActiveTraceparent: () => traceparent,
  withGraderSpan: (_options, invoke) => invoke(),
  withProviderSpan: ({ callContext }, invoke) => invoke({ ...callContext!, traceparent }),
};

function gradeResponse() {
  return Response.json(
    {
      choices: [
        { message: { role: 'assistant', content: JSON.stringify(grade) }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
    { headers, statusText: 'OK' },
  );
}

function queueResponses() {
  const tool = { id: 'call-held', type: 'function', function: { name: 'held', arguments: '{}' } };
  vi.mocked(fetch)
    .mockResolvedValueOnce(
      Response.json(
        {
          choices: [
            { message: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' },
          ],
        },
        {
          headers: {
            'ratelimit-limit': '10',
            'ratelimit-remaining': '0',
            'ratelimit-reset': new Date(Date.now() + 1500).toISOString(),
          },
        },
      ),
    )
    .mockResolvedValueOnce(gradeResponse());
}

function rubric(provider: ApiProvider, registry: RateLimitRegistry | undefined, traced: boolean) {
  return (output: string, signal?: AbortSignal) => {
    const run = () =>
      matchesLlmRubric(
        'must pass',
        output,
        { provider, rubricPrompt: 'Grade {{output}} against {{rubric}}.' },
        { marker: 'grading variable' },
        undefined,
        undefined,
        context,
      );
    return withCacheEnabled(false, () =>
      withProviderCallExecutionContext({ abortSignal: signal, rateLimitRegistry: registry }, () =>
        traced ? withProviderCallTracingContext(tracing, run) : run(),
      ),
    );
  };
}

describe('completed quota from a configured local Chat grader', () => {
  let target: OpenAiChatCompletionProvider;
  let toolResult: ReturnType<typeof createDeferred<string>>;
  const registries: RateLimitRegistry[] = [];

  function createRegistry() {
    const registry = new RateLimitRegistry({ maxConcurrency: 1 });
    registries.push(registry);
    return registry;
  }
  let controller: AbortController;
  const callback = vi.fn(() => toolResult.promise);

  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fixture request'));
    controller = new AbortController();
    toolResult = createDeferred<string>();
    target = new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: {
        apiBaseUrl: 'https://grader-quota.fixture.test/v1',
        apiKey: 'fixture-key',
        maxRetries: 3,
        functionToolCallbacks: { held: callback },
      },
    });
  });

  afterEach(async () => {
    controller.abort();
    toolResult.resolve(JSON.stringify(grade));
    await vi.advanceTimersByTimeAsync(0);
    for (const registry of registries.splice(0)) {
      registry.dispose();
    }
    await target.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    { traced: false, wrapped: false },
    { traced: true, wrapped: false },
    { traced: true, wrapped: true },
  ])(
    'holds a second grade until quota reset when its predecessor aborts inside a tool (traced=$traced, wrapped=$wrapped)',
    async ({ traced, wrapped }) => {
      queueResponses();
      const callApi = vi.spyOn(target, 'callApi');
      const registry = createRegistry();
      const contextualRegistry = wrapped ? createRegistry() : undefined;
      const provider = wrapped ? wrapProviderWithRateLimiting(target, registry) : target;
      const run = rubric(provider, contextualRegistry ?? registry, traced);
      const reason = Object.freeze(
        Object.assign(new Error('grader timed out'), {
          name: traced ? 'AbortException' : 'AbortError',
        }),
      );
      const learned = vi.fn();
      registry.on('ratelimit:learned', learned);

      const first = run('A', controller.signal);
      await vi.advanceTimersByTimeAsync(1000);
      expect(callback).toHaveBeenCalledOnce();
      controller.abort(reason);
      await Promise.all([expect(first).rejects.toBe(reason), vi.advanceTimersByTimeAsync(0)]);

      const signal = new AbortController().signal;
      const second = run('B', signal);
      await vi.advanceTimersByTimeAsync(499);
      expect(fetch).toHaveBeenCalledOnce();
      expect(Object.values(registry.getMetrics())).toMatchObject([
        {
          activeRequests: 0,
          failedRequests: 1,
          queueDepth: 1,
          avgLatencyMs: 1000,
        },
      ]);
      expect(learned).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      await expect(second).resolves.toMatchObject({
        ...grade,
        tokensUsed: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
        metadata: {
          renderedGradingPrompt: 'Grade B against must pass.',
          http: { status: 200, statusText: 'OK', headers },
        },
      });
      expect(callApi.mock.calls[1][1]).toMatchObject({
        ...context,
        prompt: { label: 'llm-rubric', raw: 'Grade B against must pass.' },
        vars: { marker: 'grading variable', rubric: 'must pass', output: 'B' },
        isGrading: true,
        ...(traced ? { traceparent } : {}),
      });
      expect(callApi.mock.calls[0][2]?.abortSignal).toBe(controller.signal);
      expect(callApi.mock.calls[1][2]?.abortSignal).toBe(signal);
      expect(context.isGrading).toBe(false);

      toolResult.resolve(JSON.stringify(grade));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(learned).toHaveBeenCalledOnce();
      if (contextualRegistry) {
        expect(contextualRegistry.getMetrics()).toEqual({});
      }
      expect(Object.values(registry.getMetrics())).toMatchObject([
        {
          activeRequests: 0,
          queueDepth: 0,
          totalRequests: 2,
          completedRequests: 1,
          failedRequests: 1,
          retriedRequests: 0,
          rateLimitHits: 0,
          avgLatencyMs: 500,
        },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    { mode: 'direct', traced: true },
    { mode: 'direct', traced: false },
    { mode: 'disabled', traced: true },
    { mode: 'disabled', traced: false },
  ])(
    'allows the next grade immediately when scheduling is $mode (traced=$traced)',
    async ({ mode, traced }) => {
      queueResponses();
      if (mode === 'disabled') {
        vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');
      }
      const callApi = vi.spyOn(target, 'callApi');
      const registry = mode === 'disabled' ? createRegistry() : undefined;
      const run = rubric(target, registry, traced);
      const first = run('A', controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(callback).toHaveBeenCalledOnce();
      controller.abort();
      await Promise.all([
        expect(first).rejects.toBe(controller.signal.reason),
        vi.advanceTimersByTimeAsync(0),
      ]);
      const second = run('B', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      await expect(second).resolves.toMatchObject(grade);
      toolResult.resolve(JSON.stringify(grade));
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(callApi.mock.calls[1][1]?.traceparent).toBe(traced ? traceparent : undefined);
      expect(callApi.mock.calls[0][2]).toEqual({ abortSignal: controller.signal });
      if (registry) {
        expect(registry.getMetrics()).toEqual({});
      }
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([false, true])(
    'sends only prompt and context to a direct grader without a signal (traced=%s)',
    async (traced) => {
      const callApi = vi.spyOn(target, 'callApi');
      vi.mocked(fetch).mockResolvedValueOnce(gradeResponse());
      await expect(rubric(target, undefined, traced)('B')).resolves.toMatchObject(grade);
      const prompt = 'Grade B against must pass.';
      expect(callApi.mock.calls).toEqual([
        [
          prompt,
          expect.objectContaining({
            ...context,
            prompt: { label: 'llm-rubric', raw: prompt },
            isGrading: true,
            vars: expect.objectContaining({ marker: 'grading variable' }),
            ...(traced && { traceparent }),
          }),
        ],
      ]);
    },
  );

  it('cancels a queued rubric judge during its 429 backoff', async () => {
    const provider = createMockProvider({
      id: 'judge',
      response: {
        error: '429 rate limit',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '60000' },
          },
        },
      },
    });
    const queue = new ProviderGroupedCallQueue();
    const registry = createRegistry();
    const signal = controller.signal;
    const result = withProviderCallExecutionContext(
      { providerCallQueue: queue, rateLimitRegistry: registry, abortSignal: signal },
      () => matchesLlmRubric('valid', 'A', { provider }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.callApi).not.toHaveBeenCalled();
    const [job] = queue.takeNextGroup();
    expect(job?.providerId).toBe('judge');
    const pending = queue.run(job);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.callApi).toHaveBeenCalledOnce();
    expect(provider.callApi.mock.calls[0][2]?.abortSignal).toBe(signal);
    expect(Object.values(registry.getMetrics())).toMatchObject([{ rateLimitHits: 1 }]);
    controller.abort();
    await Promise.all([expect(result).rejects.toBe(signal.reason), vi.advanceTimersByTimeAsync(0)]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    await pending;
    expect(provider.callApi).toHaveBeenCalledOnce();
    expect(Object.values(registry.getMetrics())).toMatchObject([{ activeRequests: 0 }]);
  });
});
