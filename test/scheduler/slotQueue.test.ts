import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRateLimitHeaders } from '../../src/scheduler/headerParser';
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

  it.each([NaN, Infinity, -Infinity])(
    'falls back from a non-finite selected deadline %s and releases the queue',
    async (selectedResetAt) => {
      queue.markRateLimited(undefined, selectedResetAt);
      expect(queue.getResetAt()).toBe(Date.now() + 60000);
      const acquired = vi.fn();
      const pending = queue.acquire('invalid-deadline').then(acquired);
      await vi.advanceTimersByTimeAsync(59999);
      expect(acquired).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(acquired).toHaveBeenCalledOnce();
      queue.release();
      expect(queue.getActiveCount()).toBe(0);
    },
  );

  it('keeps a token-exhausted request queued until the token reset', () => {
    const now = Date.now();
    const parsed = parseRateLimitHeaders({
      'x-ratelimit-remaining-requests': '1',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-requests': '1s',
      'x-ratelimit-reset-tokens': '10s',
    });

    queue.updateRateLimitState(parsed);
    void queue.acquire('token-limited');

    expect(queue.getQueueDepth()).toBe(1);

    vi.advanceTimersByTime(1000);

    expect(Date.now()).toBe(now + 1000);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueDepth()).toBe(1);

    vi.advanceTimersByTime(9000);

    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueueDepth()).toBe(0);
  });

  it('does not let Retry-After be bypassed by shorter quota reset clocks', () => {
    const parsed = parseRateLimitHeaders({
      'x-ratelimit-remaining-requests': '1',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-requests': '1s',
      'x-ratelimit-reset-tokens': '10s',
    });

    queue.updateRateLimitState(parsed);
    queue.markRateLimited(30000);
    void queue.acquire('retry-after-limited');

    vi.advanceTimersByTime(10000);

    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueDepth()).toBe(1);

    vi.advanceTimersByTime(20000);

    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueueDepth()).toBe(0);
  });

  it('does not let Retry-After shorten a longer quota reset clock', () => {
    const resetAt = Date.now() + 60000;
    queue.updateRateLimitState({
      remainingTokens: 0,
      resetAt,
      resetAtTokens: resetAt,
    });
    queue.markRateLimited(30000);
    void queue.acquire('longer-quota-reset');

    vi.advanceTimersByTime(30000);

    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueueDepth()).toBe(1);

    vi.advanceTimersByTime(30000);

    expect(queue.getActiveCount()).toBe(1);
    expect(queue.getQueueDepth()).toBe(0);
  });
  describe('quota clocks and independent 429 backoff', () => {
    beforeEach(() => {
      queue.setMaxConcurrency(5);
    });

    it.each(['requests', 'tokens'] as const)(
      'wakes queued work when successful headers restore %s quota',
      async (dimension) => {
        const remaining = dimension === 'requests' ? 'remainingRequests' : 'remainingTokens';
        await queue.acquire('still-active');
        queue.updateRateLimitState({ [remaining]: 0, resetAt: Date.now() + 60000 });
        const waiting = queue.acquire('waiting');
        expect(queue.getQueueDepth()).toBe(1);

        queue.updateRateLimitState({ [remaining]: 10 });

        expect(queue.getQueueDepth()).toBe(0);
        expect(queue.getActiveCount()).toBe(2);
        await waiting;
      },
    );

    it('retires a superseded generic reset before a later headerless 429', () => {
      const now = Date.now();
      queue.updateRateLimitState({ remainingRequests: 100, resetAt: now + 600000 });
      queue.updateRateLimitState({ remainingRequests: 80, resetAtRequests: now + 1000 });
      vi.advanceTimersByTime(2000);
      queue.markRateLimited();
      void queue.acquire('headerless');
      expect(queue.getResetAt()).toBe(now + 62000);
      vi.advanceTimersByTime(60000);
      expect(queue.getActiveCount()).toBe(1);
    });

    it('uses a fresh generic request reset instead of its old specific reset', () => {
      const now = Date.now();
      queue.updateRateLimitState({ remainingRequests: 20, resetAtRequests: now + 60000 });
      queue.updateRateLimitState({ remainingRequests: 0, resetAt: now + 1000 }, true);
      queue.markRateLimited();
      void queue.acquire('generic-reset');
      expect(queue.getResetAt()).toBe(now + 1000);
      vi.advanceTimersByTime(1000);
      expect(queue.getActiveCount()).toBe(1);
    });

    it('uses a fresh generic deadline when a token quota replaces its specific clock', () => {
      const now = Date.now();
      queue.updateRateLimitState({ remainingTokens: 20, resetAtTokens: now + 60000 });
      queue.updateRateLimitState({ remainingTokens: 0, resetAt: now + 1000 }, true);
      queue.markRateLimited();
      void queue.acquire('generic-token-reset');
      expect(queue.getResetAt()).toBe(now + 1000);
      vi.advanceTimersByTime(1000);
      expect(queue.getActiveCount()).toBe(1);
    });

    it('releases an exhausted budget after a 429 without a separate backoff', () => {
      queue.updateRateLimitState({ remainingTokens: 0, resetAtTokens: now + 60000 }, true);
      queue.markRateLimited();
      void queue.acquire('waiting');
      expect(queue.getQueueDepth()).toBe(1);
      queue.updateRateLimitState({ remainingTokens: 10 });
      expect(queue.getActiveCount()).toBe(1);
      expect(queue.getResetAt()).toBeNull();
    });

    it('retains a request-wide backoff when successful headers restore quota', () => {
      queue.updateRateLimitState({ remainingRequests: 0, resetAtRequests: Date.now() + 60000 });
      queue.markRateLimited(5000);
      void queue.acquire('waiting');
      queue.updateRateLimitState({ remainingRequests: 10 });
      expect(queue.getQueueDepth()).toBe(1);
      vi.advanceTimersByTime(4999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });

    it('does not admit queued work before a 429 backoff is applied', () => {
      queue.updateRateLimitState({ remainingRequests: 0, resetAtRequests: Date.now() + 60000 });
      void queue.acquire('waiting');
      queue.updateRateLimitState({ remainingRequests: 10 }, true);
      expect(queue.getQueueDepth()).toBe(1);
      queue.markRateLimited(5000);
      vi.advanceTimersByTime(4999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });

    it.each(['requests', 'tokens'] as const)(
      'reports only the exhausted %s deadline when another quota has a longer reset',
      (dimension) => {
        const now = Date.now();
        queue.updateRateLimitState({
          remainingRequests: dimension === 'requests' ? 0 : 100,
          remainingTokens: dimension === 'tokens' ? 0 : 100,
          resetAt: now + 60000,
          resetAtRequests: now + (dimension === 'requests' ? 1000 : 60000),
          resetAtTokens: now + (dimension === 'tokens' ? 1000 : 60000),
        });
        expect(queue.getResetAt()).toBe(now + 1000);
      },
    );

    it('uses the conservative backoff after positive quota clocks have expired', () => {
      queue.updateRateLimitState({
        remainingRequests: 10,
        remainingTokens: 100,
        resetAt: Date.now() + 1000,
        resetAtRequests: Date.now() + 1000,
        resetAtTokens: Date.now() + 2000,
      });
      vi.advanceTimersByTime(3000);
      queue.markRateLimited();
      void queue.acquire('bare-429');
      vi.advanceTimersByTime(59999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });

    it.each(['requests', 'tokens'] as const)(
      'does not exhaust the available quota when %s are limited',
      (dimension) => {
        queue.updateRateLimitState({
          remainingRequests: dimension === 'requests' ? 0 : 100,
          remainingTokens: dimension === 'tokens' ? 0 : 100,
          resetAt: Date.now() + (dimension === 'requests' ? 1000 : 60000),
          resetAtRequests: Date.now() + (dimension === 'requests' ? 1000 : 60000),
          resetAtTokens: Date.now() + (dimension === 'tokens' ? 1000 : 60000),
        });
        queue.markRateLimited(1000);
        void queue.acquire('one-quota-429');
        vi.advanceTimersByTime(999);
        expect(queue.getActiveCount()).toBe(0);
        vi.advanceTimersByTime(1);
        expect(queue.getActiveCount()).toBe(1);
      },
    );

    it.each([
      ['requests', undefined],
      ['tokens', undefined],
      ['requests', 30000],
      ['tokens', 30000],
    ] as const)('honors reset-only %s headers with Retry-After %s', (dimension, retryAfter) => {
      const now = Date.now();
      queue.updateRateLimitState(
        parseRateLimitHeaders({
          [`x-ratelimit-reset-${dimension}`]: '2m',
        }),
      );
      queue.markRateLimited(retryAfter);
      void queue.acquire('reset-only-429');
      expect(queue.getResetAt()).toBe(now + 120000);
      vi.advanceTimersByTime(119999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });

    it.each(['requests', 'tokens'] as const)(
      'invalidates cached positive %s quota when a 429 supplies only its reset',
      (dimension) => {
        queue.updateRateLimitState({ remainingRequests: 50, remainingTokens: 50 });
        const now = Date.now();
        queue.updateRateLimitState(
          parseRateLimitHeaders({
            [`x-ratelimit-reset-${dimension}`]: '2m',
          }),
          true,
        );
        queue.markRateLimited(30000);
        void queue.acquire('cached-positive-reset-only');
        expect(queue.getResetAt()).toBe(now + 120000);
        vi.advanceTimersByTime(119999);
        expect(queue.getActiveCount()).toBe(0);
        vi.advanceTimersByTime(1);
        expect(queue.getActiveCount()).toBe(1);
      },
    );

    it.each(['requests', 'tokens'] as const)(
      'does not infer exhaustion of %s from an earlier successful reset',
      async (budget) => {
        const limited = budget === 'requests' ? 'tokens' : 'requests';
        queue.updateRateLimitState(
          parseRateLimitHeaders({ [`x-ratelimit-reset-${budget}`]: '60s' }),
        );
        queue.updateRateLimitState(
          parseRateLimitHeaders({
            [`x-ratelimit-remaining-${limited}`]: '0',
            [`x-ratelimit-reset-${limited}`]: '2s',
          }),
          true,
        );
        queue.markRateLimited();
        const next = queue.acquire('single-budget').then(() => Date.now());
        await vi.advanceTimersByTimeAsync(60000);
        expect(await next).toBe(now + 2000);
      },
    );

    it('retains cached positive quota for a successful reset-only response', () => {
      queue.updateRateLimitState({ remainingRequests: 50, limitRequests: 100 });
      queue.updateRateLimitState(parseRateLimitHeaders({ 'x-ratelimit-reset-requests': '2m' }));
      expect(queue.getRemainingRatio().requests).toBe(0.5);
      void queue.acquire('successful-reset-only');
      expect(queue.getActiveCount()).toBe(1);
    });

    it('uses an explicit reset-only deadline instead of the generic 60-second fallback', () => {
      const now = Date.now();
      queue.updateRateLimitState(parseRateLimitHeaders({ 'x-ratelimit-reset-tokens': '20s' }));
      queue.markRateLimited();
      void queue.acquire('short-reset-only-429');
      expect(queue.getResetAt()).toBe(now + 20000);
      vi.advanceTimersByTime(19999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });

    it('reports the longest active exhausted quota deadline', () => {
      const now = Date.now();
      queue.updateRateLimitState(
        parseRateLimitHeaders({
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '1s',
          'x-ratelimit-remaining-tokens': '0',
          'x-ratelimit-reset-tokens': '60s',
        }),
      );
      queue.markRateLimited(30000);
      expect(queue.getResetAt()).toBe(now + 60000);
    });

    it('keeps Retry-After active when an in-flight successful response updates quota headers', () => {
      queue.markRateLimited(30000);
      queue.updateRateLimitState({
        remainingRequests: 100,
        remainingTokens: 100,
        resetAt: Date.now() + 1000,
        resetAtRequests: Date.now() + 1000,
        resetAtTokens: Date.now() + 1000,
      });
      void queue.acquire('late-response');
      vi.advanceTimersByTime(29999);
      expect(queue.getActiveCount()).toBe(0);
      vi.advanceTimersByTime(1);
      expect(queue.getActiveCount()).toBe(1);
    });
  });
});
