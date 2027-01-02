import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runEval } from '../../src/evaluator';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createBackoffResponse } from '../factories/literalFixtures';
import { providerReturning } from '../factories/provider';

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
  vi.unstubAllEnvs().useRealTimers();
});

function row() {
  const target = providerReturning({ output: 'answer' }, 'target');
  const grader = providerReturning({ output: '{"pass":true,"reason":"ok"}' }, 'grader');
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
  const vars = { output: 'answer', rubric: 'must answer' };
  expect(context).toMatchObject({ prompt: { label: 'llm-rubric' }, vars });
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
    const held = Promise.withResolvers<ProviderResponse>();
    const active = wait === 'queue' ? registry.execute(limited, () => held.promise) : undefined;
    if (wait === 'backoff') {
      limited.callApi.mockResolvedValueOnce(createBackoffResponse('60000'));
    }
    try {
      const done = vi.fn();
      const pending = job.run().then(done);
      await vi.advanceTimersByTimeAsync(0);
      expect(Object.values(registry.getMetrics())).toContainEqual(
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
  const held = Promise.withResolvers<ProviderResponse>();
  target.callApi.mockReturnValueOnce(held.promise);
  const pending = run();
  await vi.advanceTimersByTimeAsync(0);
  expect(target.callApi).toHaveBeenCalledOnce();
  controller.abort(new Error(message));
  const http = { status: 503, statusText: 'Service Unavailable' };
  held.resolve({ error: 'upstream failed', metadata: { http, requestId: 'request-7' } });
  const statusText = 'Service Unavailable';
  const metadata = { http: { status: 503, statusText }, requestId: 'request-7' };
  const response = { error: 'upstream failed', metadata };
  expect(await pending).toMatchObject([{ success: false, error: 'upstream failed', response }]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(target.callApi).toHaveBeenCalledOnce();
});
