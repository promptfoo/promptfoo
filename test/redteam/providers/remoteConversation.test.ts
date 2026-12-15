import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createEmptyTokenUsage,
  recordTargetUsage,
} from '../../../src/redteam/providers/remoteConversation';
import { createMockProvider } from '../../factories/provider';

it('paces fresh target responses but counts cached responses without waiting again', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const target = { ...createMockProvider(), delay: 100 };
  const usage = createEmptyTokenUsage();
  const response = { output: 'Answer', tokenUsage: { total: 7, prompt: 5, completion: 2 } };

  const fresh = recordTargetUsage(usage, target, response);
  await vi.advanceTimersByTimeAsync(99);
  expect(usage.total).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  await fresh;
  expect(usage).toMatchObject({ total: 7, numRequests: 1 });

  const cached = recordTargetUsage(usage, target, { ...response, cached: true });
  expect(vi.getTimerCount()).toBe(0);
  await cached;
  expect(usage).toMatchObject({ total: 14, cached: 7, numRequests: 2 });
});
