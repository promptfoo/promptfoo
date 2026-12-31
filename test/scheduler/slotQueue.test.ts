import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlotQueue } from '../../src/scheduler/slotQueue';

const now = 10_000;
describe('SlotQueue', () => {
  let queue: SlotQueue;
  beforeEach(() => {
    vi.useFakeTimers({ now });
    queue = new SlotQueue({ maxConcurrency: 2, minConcurrency: 1 });
  });
  afterEach(() => {
    queue.dispose();
    vi.useRealTimers();
  });

  it('grants the minimum free slot to a pre-aborted caller but rejects a wait with its reason', async () => {
    queue.setMaxConcurrency(0);
    const signal = AbortSignal.abort(new Error('stopped'));
    await queue.acquire('active', signal);
    await expect(queue.acquire('blocked', signal)).rejects.toBe(signal.reason);
    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueueDepth()).toBe(0);
  });

  it('keeps both budgets exhausted through overlapping throttles and clears them on expiry', async () => {
    queue.updateRateLimitState({ limitRequests: 10, limitTokens: 20 });
    queue.markRateLimited(50);
    const next = queue.acquire('next').then(() => Date.now());
    queue.markRateLimited(100);
    queue.markRateLimited(200, now + 80);
    queue.markRateLimited();
    expect(queue.getRemainingRatio()).toEqual({ requests: 0, tokens: 0 });
    await vi.advanceTimersByTimeAsync(100);
    expect(queue.getResetAt()).toBeNull();
    expect(queue.getRemainingRatio()).toEqual({ requests: null, tokens: null });
    await expect(next).resolves.toBe(now + 100);
  });

  it('does not shorten an exhausted request window on a token-only update', async () => {
    queue.updateRateLimitState({ remainingRequests: 0, resetAt: now + 2000 });
    queue.updateRateLimitState({ remainingTokens: 0, resetAt: now + 250 });
    expect(queue.getResetAt()).toBe(now + 2000);
    const next = queue.acquire('next').then(() => Date.now());
    await vi.advanceTimersByTimeAsync(2000);
    await expect(next).resolves.toBe(now + 2000);
  });

  it('clears an elapsed window even when no waiter scheduled a reset timer', async () => {
    queue.markRateLimited();
    expect(queue.getResetAt()).toBe(now + 60_000);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(now + 60_000);
    await queue.acquire('late');
    expect(queue.getResetAt()).toBeNull();
  });

  it.each([0, now - 1000, now, now + 5000])(
    'honors the original absolute deadline %i for a late observer',
    async (resetAt) => {
      vi.advanceTimersByTime(25);
      queue.markRateLimited(500, resetAt);
      expect(queue.getResetAt()).toBe(resetAt);
      const next = queue.acquire('late').then(() => Date.now());
      await vi.advanceTimersByTimeAsync(5000);
      await expect(next).resolves.toBe(Math.max(now + 25, resetAt));
    },
  );
});
