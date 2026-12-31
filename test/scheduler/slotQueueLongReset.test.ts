import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRateLimitHeaders } from '../../src/scheduler/headerParser';
import { SlotQueue } from '../../src/scheduler/slotQueue';

const MAX_TIMER_DELAY = 2_147_483_647;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

describe('distant rate-limit resets', () => {
  let queue: SlotQueue;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    queue?.dispose();
    vi.useRealTimers();
  });

  it('keeps a monthly quota closed until the normal queue timeout', async () => {
    queue = new SlotQueue({ maxConcurrency: 1, minConcurrency: 1 });
    const parsed = parseRateLimitHeaders({
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': new Date(Date.now() + MONTH_MS).toISOString(),
    });
    queue.updateRateLimitState(parsed);
    const pending = queue.acquire('monthly');
    const outcome = pending.then(
      () => undefined,
      (error: Error) => error,
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueDepth()).toBe(1);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(await outcome).toMatchObject({
      message: expect.stringContaining('timed out after 300000ms'),
    });
  });

  it('reschedules bounded timer chunks without opening the quota early', async () => {
    queue = new SlotQueue({ maxConcurrency: 1, minConcurrency: 1, queueTimeoutMs: 0 });
    queue.markRateLimited(MONTH_MS);
    const pending = queue.acquire('long-wait');
    pending.catch(() => {});

    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueDepth()).toBe(1);

    await vi.advanceTimersByTimeAsync(MONTH_MS - MAX_TIMER_DELAY - 1);
    expect(queue.getActiveCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();
    expect(queue.getActiveCount()).toBe(1);
  });

  it('rechecks an absolute deadline after the system clock moves backward', async () => {
    queue = new SlotQueue({ maxConcurrency: 1, minConcurrency: 1, queueTimeoutMs: 0 });
    queue.markRateLimited(1_000);
    const pending = queue.acquire('clock-adjustment');
    pending.catch(() => {});
    vi.setSystemTime(Date.now() - 500);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.getActiveCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBeUndefined();
  });
});
