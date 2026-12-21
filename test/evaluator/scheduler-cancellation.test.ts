import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runEval } from '../../src/evaluator';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ProviderResponse } from '../../src/types/providers';

let registry: RateLimitRegistry;
let controller: AbortController;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  registry = new RateLimitRegistry({ maxConcurrency: 1 });
  controller = new AbortController();
});
afterEach(() => {
  registry.dispose();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function row() {
  const target = createMockProvider({ id: 'target', response: { output: 'answer' } });
  const grader = createMockProvider({
    id: 'grader',
    response: { output: '{"pass":true,"reason":"ok"}' },
  });
  const run = () =>
    runEval({
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: false,
      provider: target,
      prompt: { raw: 'question', label: 'question' },
      test: { assert: [{ type: 'llm-rubric', value: 'must answer', provider: grader }] },
      conversations: {},
      registers: {},
      abortSignal: controller.signal,
      rateLimitRegistry: registry,
    });
  return { target, grader, run };
}

it('supplies the answer, rubric and caller signal to the scheduled grader', async () => {
  const { grader, run } = row();
  expect(await run()).toMatchObject([{ success: true }]);
  const [prompt, context, options] = grader.callApi.mock.calls[0];
  expect(prompt).toContain('must answer');
  expect(context).toMatchObject({
    prompt: { label: 'llm-rubric' },
    vars: { output: 'answer', rubric: 'must answer' },
  });
  expect(options?.abortSignal).toBe(controller.signal);
});

const message = 'deployment restarted';

it.each([
  ['target', 'queue', new Error(message)],
  ['grader', 'queue', message],
  ['target', 'backoff', message],
  ['grader', 'backoff', new Error(message)],
  ['target', 'backoff', undefined],
] as const)(
  'settles cancelled %s %s with its diagnostic (%s), releasing scheduler capacity',
  async (phase, wait, reason) => {
    const job = row();
    const limited = job[phase];
    const held = createDeferred<ProviderResponse>();
    const active = wait === 'queue' ? registry.execute(limited, () => held.promise) : undefined;
    if (wait === 'backoff') {
      limited.callApi.mockResolvedValueOnce({
        error: '429 rate limit',
        metadata: {
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '60000' },
          },
        },
      });
    }
    try {
      const done = vi.fn();
      const pending = job.run().then(done);
      await vi.advanceTimersByTimeAsync(0);
      const metrics = Object.values(registry.getMetrics());
      expect(metrics).toContainEqual(
        expect.objectContaining(wait === 'backoff' ? { retriedRequests: 1 } : { queueDepth: 1 }),
      );
      controller.abort(reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledWith([
        expect.objectContaining({
          success: false,
          error: reason ? expect.stringContaining(message) : expect.stringMatching(/aborted/i),
        }),
      ]);
      await pending;
    } finally {
      held.resolve({ output: 'released' });
      await active;
    }
    await vi.advanceTimersByTimeAsync(120_000);
    expect(limited.callApi).toHaveBeenCalledTimes(wait === 'queue' ? 0 : 1);
    expect(
      Object.values(registry.getMetrics()).filter((m) => m.activeRequests || m.queueDepth),
    ).toEqual([]);
  },
);

it('retains the upstream error and request id when cancellation races the response', async () => {
  const { target, run } = row();
  const held = createDeferred<ProviderResponse>();
  target.callApi.mockReturnValueOnce(held.promise);
  const pending = run();
  await vi.advanceTimersByTimeAsync(0);
  expect(target.callApi).toHaveBeenCalledOnce();
  controller.abort(new Error(message));
  held.resolve({
    error: 'upstream failed',
    metadata: { http: { status: 503, statusText: 'Service Unavailable' }, requestId: 'request-7' },
  });
  expect(await pending).toMatchObject([
    {
      success: false,
      error: 'upstream failed',
      response: {
        error: 'upstream failed',
        metadata: {
          http: { status: 503, statusText: 'Service Unavailable' },
          requestId: 'request-7',
        },
      },
    },
  ]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(target.callApi).toHaveBeenCalledOnce();
});
