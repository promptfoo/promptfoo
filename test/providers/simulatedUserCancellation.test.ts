import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedUser } from '../../src/providers/simulatedUser';
import {
  type TargetResponseMetadata,
  withProviderCallExecutionContext,
} from '../../src/scheduler/providerCallExecutionContext';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
} from '../../src/types/index';

const { userCall } = vi.hoisted(() => ({ userCall: vi.fn() }));
vi.mock('../../src/providers/promptfoo', () => ({
  PromptfooSimulatedUserProvider: class {
    callApi = userCall;
  },
}));
vi.mock('../../src/redteam/util', () => ({ getSessionId: vi.fn() }));

function setup(initialMessages?: { role: 'user'; content: string }[]) {
  const target = {
    id: () => 'target',
    callApi: vi.fn<ApiProvider['callApi']>().mockResolvedValue({ output: 'target reply' }),
  };
  const provider = new SimulatedUser({
    config: { instructions: 'Continue the conversation', maxTurns: 2, initialMessages },
  });
  const context: CallApiContextParams = {
    originalProvider: target,
    vars: {},
    prompt: { raw: 'Be helpful', label: 'system' },
  };
  return { target, provider, context };
}

describe('simulated-user cancellation', () => {
  beforeEach(() => {
    userCall.mockReset().mockResolvedValue({ output: 'next question' });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('does not invoke either participant for an already cancelled conversation', async () => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const reason = new Error('conversation cancelled');
    controller.abort(reason);
    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(userCall).not.toHaveBeenCalled();
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('forwards cancellation to an in-flight simulated-user request', async () => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const reason = new Error('stop generating the user turn');
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    let receivedSignal: AbortSignal | undefined;
    userCall.mockImplementation(
      async (_prompt: string, _context?: CallApiContextParams, options?: CallApiOptionsParams) => {
        receivedSignal = options?.abortSignal;
        start();
        return new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener(
            'abort',
            () => reject(options.abortSignal?.reason),
            { once: true },
          );
        });
      },
    );
    const pending = provider.callApi('start', context, { abortSignal: controller.signal });
    const rejection = pending.catch((error) => error);
    await started;
    controller.abort(reason);
    expect(receivedSignal).toBe(controller.signal);
    expect(await rejection).toBe(reason);
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('does not call the target after the simulated user finishes on cancellation', async () => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const reason = new Error('stop before the target turn');
    userCall.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { output: 'late user turn' };
    });
    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(target.callApi).not.toHaveBeenCalled();
  });

  it('does not generate another turn after the target finishes on cancellation', async () => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const reason = new Error('stop before the next user turn');
    target.callApi.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { output: 'last target reply' };
    });
    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(userCall).toHaveBeenCalledTimes(1);
    expect(target.callApi).toHaveBeenCalledTimes(1);
    expect(target.callApi).toHaveBeenCalledWith(expect.any(String), context, {
      abortSignal: controller.signal,
    });
  });

  it('also forwards cancellation to the target response for seeded history', async () => {
    const { target, provider, context } = setup([{ role: 'user', content: 'seeded question' }]);
    const controller = new AbortController();
    const reason = new Error('stop seeded history');
    target.callApi.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { output: 'last seeded reply' };
    });
    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(target.callApi).toHaveBeenCalledWith(expect.any(String), context, {
      abortSignal: controller.signal,
    });
    expect(userCall).not.toHaveBeenCalled();
  });

  it('interrupts the target delay without leaving another turn or timer', async () => {
    vi.useFakeTimers();
    const { provider, context } = setup();
    (context.originalProvider as ApiProvider).delay = 10000;
    const controller = new AbortController();
    const reason = new Error('stop target delay');
    let observed: unknown;
    const pending = provider
      .callApi('start', context, { abortSignal: controller.signal })
      .catch((error) => {
        observed = error;
      });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(observed).toBe(reason);
    expect(userCall).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await pending;
  });

  it('records a completed target before cancellation interrupts its delay', async () => {
    vi.useFakeTimers();
    const { provider, context, target } = setup();
    target.callApi.mockResolvedValue({
      output: 'completed target',
      cost: 0.25,
      tokenUsage: { total: 5, numRequests: 1 },
    });
    (context.originalProvider as ApiProvider).delay = 10000;
    const controller = new AbortController();
    const reason = new Error('pause after target completion');
    const completedTargets: {
      prompt: string;
      response: unknown;
      metadata?: TargetResponseMetadata;
    }[] = [];
    const pending = withProviderCallExecutionContext(
      {
        targetProvider: provider,
        onTargetResponse: (prompt, response, metadata) =>
          completedTargets.push({ prompt, response, metadata }),
      },
      () => provider.callApi('start', context, { abortSignal: controller.signal }),
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(await pending).toBe(reason);
    expect(completedTargets).toEqual([
      {
        prompt: target.callApi.mock.calls[0][0],
        response: {
          output: 'completed target',
          cost: 0.25,
          tokenUsage: { total: 5, numRequests: 1 },
        },
        metadata: { scopes: [expect.any(Object)] },
      },
      {
        prompt: 'start',
        response: {},
        metadata: {
          scopes: completedTargets[0].metadata?.scopes,
          aggregateOnly: true,
          additionalUsage: {
            scope: expect.any(Object),
            tokenUsage: expect.objectContaining({ total: 0, numRequests: 1 }),
            cached: false,
          },
        },
      },
    ]);
    expect(target.callApi).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'AbortError',
      createError: () => new DOMException('target invocation aborted', 'AbortError'),
    },
    {
      name: 'AbortException',
      createError: () =>
        Object.assign(new Error('target invocation aborted'), { name: 'AbortException' }),
    },
  ])('links an in-flight target $name to the caller reason', async ({ createError }) => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const reason = new Error('pause the target request');
    target.callApi.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw createError();
    });

    const error = await provider
      .callApi('start', context, { abortSignal: controller.signal })
      .catch((error) => error);

    expect(error.name).toBe('AbortError');
    expect(error.cause).toBe(reason);
    expect(target.callApi).toHaveBeenCalledTimes(1);
    expect(userCall).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'provider failure', createError: () => new Error('independent target failure') },
    {
      name: 'timeout',
      createError: () => new DOMException('independent target deadline', 'TimeoutError'),
    },
  ])('preserves an independent target $name after caller cancellation', async ({ createError }) => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const failure = createError();
    target.callApi.mockImplementationOnce(async () => {
      controller.abort(new Error('concurrent caller pause'));
      throw failure;
    });

    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(failure);
  });

  it('preserves a target AbortError when the caller has not cancelled', async () => {
    const { target, provider, context } = setup();
    const controller = new AbortController();
    const failure = new DOMException('independent target abort', 'AbortError');
    target.callApi.mockRejectedValueOnce(failure);

    await expect(
      provider.callApi('start', context, { abortSignal: controller.signal }),
    ).rejects.toBe(failure);
    expect(controller.signal.aborted).toBe(false);
  });

  it('preserves the legacy participant call shapes when there is no cancellation signal', async () => {
    const { target, provider, context } = setup();
    const result = await provider.callApi('start', context);
    expect(result.output).toContain('target reply');
    expect(userCall.mock.calls.every((args) => args.length === 1)).toBe(true);
    expect(target.callApi.mock.calls.every((args) => args.length === 2)).toBe(true);
  });

  it('completes both turns when the supplied signal is not aborted', async () => {
    const { target, provider, context } = setup();
    const signal = new AbortController().signal;
    const result = await provider.callApi('start', context, { abortSignal: signal });
    expect(result.output).toContain('target reply');
    expect(userCall).toHaveBeenCalledTimes(2);
    expect(target.callApi).toHaveBeenCalledTimes(2);
    expect(userCall.mock.calls.every((args) => args[2]?.abortSignal === signal)).toBe(true);
    expect(target.callApi.mock.calls.every((args) => args[2]?.abortSignal === signal)).toBe(true);
    expect(result.tokenUsage?.numRequests).toBe(4);
  });
});
