import { describe, expect, it, vi } from 'vitest';
import { getTargetFetchObserver } from '../../src/providers/targetResponse';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';

import type { ApiProvider, ProviderResponse } from '../../src/types/index';

describe('completed target handoff', () => {
  const cases: [string, ProviderResponse, boolean][] = [
    [
      'incomplete reasoning',
      { error: 'Token limit', tokenUsage: { total: 5, completion: 5 } },
      true,
    ],
    ['reported cost', { error: 'No output', cost: 0.2 }, true],
    ['incurred cost', { error: 'No output', incurredCost: 0.2 }, true],
    [
      'incurred tokens',
      { error: 'No output', tokenUsage: { incurredTokenUsage: { prompt: 5 } } },
      true,
    ],
    [
      'request counters alone',
      { error: 'Retry', tokenUsage: { numRequests: 1, incurredTokenUsage: { numRequests: 1 } } },
      false,
    ],
    [
      'zero incurred amounts',
      { error: 'Retry', incurredCost: 0, tokenUsage: { incurredTokenUsage: { total: 0 } } },
      false,
    ],
    ['empty error', { error: 'Retry', cost: 0, tokenUsage: { total: 0 } }, false],
    ['successful empty string', { output: '' }, true],
  ];

  it.each(cases)('handles cancellation after delivery: %s', async (_, response, expected) => {
    const controller = new AbortController();
    const target: ApiProvider = { id: () => 'target', callApi: vi.fn<ApiProvider['callApi']>() };
    const onTargetResponse = vi.fn();
    await withProviderCallExecutionContext(
      { targetProvider: target, onTargetResponse },
      async () => {
        const observer = getTargetFetchObserver(target, controller.signal);
        expect(observer).toBeDefined();
        observer!.onPrepared({ data: {}, cached: false, status: 200, statusText: 'OK' });
        controller.abort(new Error('Paused after delivery'));
        await observer!.publishOnAbort(controller.signal.reason, 'question', () => response);
      },
    );
    expect(onTargetResponse).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) {
      expect(onTargetResponse).toHaveBeenCalledWith('question', response);
    }
  });
});
