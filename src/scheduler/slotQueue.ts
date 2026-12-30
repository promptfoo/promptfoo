import type { ParsedRateLimitHeaders } from './headerParser';

interface QueuedRequest {
  id: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export interface SlotQueueOptions {
  maxConcurrency: number;
  minConcurrency: number;
  queueTimeoutMs?: number; // Optional timeout for queued requests
  onSlotAcquired?: (queueDepth: number) => void;
  onQuotaUpdated?: () => void;
  onSlotReleased?: (queueDepth: number) => void;
}

const DEFAULT_QUEUE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface Quota {
  receivedAt?: number;
  remaining: number | null;
  limit: number | null;
  resetAt: number | null;
}

function updateQuota(
  quota: Quota,
  remaining: number | undefined,
  limit: number | undefined,
  resetAt: number | undefined,
  {
    genericReset,
    isRateLimited,
    receivedAt,
  }: {
    genericReset?: number;
    isRateLimited: boolean;
    receivedAt: number;
  },
) {
  // A slow response may finish after a newer response for this budget.
  // An observation about the other budget does not supersede this one.
  if (quota.receivedAt !== undefined && receivedAt < quota.receivedAt) {
    return;
  }
  if (remaining !== undefined || resetAt !== undefined) {
    quota.receivedAt = receivedAt;
  }
  // A generic clock attached to a balance belongs to that budget.
  const deadline = resetAt ?? (remaining === undefined ? undefined : genericReset);
  if (deadline !== undefined) {
    // A 429 cannot shorten an existing exhaustion without evidence of a refill.
    quota.resetAt =
      isRateLimited && quota.remaining === 0 && !remaining
        ? Math.max(quota.resetAt ?? 0, deadline)
        : deadline;
  }
  if (remaining !== undefined) {
    quota.remaining = remaining;
  } else if (isRateLimited && resetAt !== undefined) {
    // A reset-only 429 invalidates a previously positive balance. Infer
    // exhaustion on this budget so a later refill can still release the hold.
    quota.remaining = 0;
  }
  quota.limit = limit ?? quota.limit;
}

function remainingRatio(quota: Quota, blocked: boolean): number | null {
  if (!quota.limit) {
    return null;
  }
  if (quota.remaining === null) {
    return blocked ? 0 : null;
  }
  return quota.remaining / quota.limit;
}

/**
 * Manages concurrency slots with FIFO queue for waiting requests.
 *
 * Race condition prevention:
 * - All slot allocation goes through the queue
 * - processQueue() is synchronous and runs atomically
 * - No await between capacity check and increment
 */
export class SlotQueue {
  private activeCount = 0;
  private maxConcurrency: number;
  private minConcurrency: number;
  private waiting: QueuedRequest[] = [];
  private resetTimer: NodeJS.Timeout | null = null;
  private queueTimeoutMs: number;

  // Rate limit state
  private resetAt: number | null = null;
  private resetReceivedAt?: number;
  private rateLimitedUntil: number | null = null;
  private readonly requests: Quota = { remaining: null, limit: null, resetAt: null };
  private readonly tokens: Quota = { remaining: null, limit: null, resetAt: null };

  private onSlotAcquired?: (queueDepth: number) => void;
  private readonly onQuotaUpdated?: () => void;
  private onSlotReleased?: (queueDepth: number) => void;

  constructor(options: SlotQueueOptions) {
    this.maxConcurrency = options.maxConcurrency;
    this.minConcurrency = options.minConcurrency;
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    this.onSlotAcquired = options.onSlotAcquired;
    this.onSlotReleased = options.onSlotReleased;
    this.onQuotaUpdated = options.onQuotaUpdated;
  }

  /**
   * Acquire a slot. All requests go through the queue to prevent race conditions.
   * Returns when a slot is available and quota is not exhausted. An aborted signal stops
   * the request from waiting, but a slot that is free immediately is still granted.
   */
  async acquire(requestId: string, abortSignal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let timeoutId: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        abortSignal?.removeEventListener('abort', onAbort);
      };
      const removeAndReject = (error: unknown) => {
        const index = this.waiting.indexOf(request);
        if (index !== -1) {
          this.waiting.splice(index, 1);
          request.reject(error);
          this.processQueue();
        }
      };
      const onAbort = () => removeAndReject(abortSignal?.reason);
      const request: QueuedRequest = {
        id: requestId,
        resolve: () => {
          cleanup();
          this.activeCount++;
          this.onSlotAcquired?.(this.waiting.length);
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };

      if (this.queueTimeoutMs > 0) {
        timeoutId = setTimeout(
          () =>
            removeAndReject(
              new Error(`Request ${requestId} timed out after ${this.queueTimeoutMs}ms in queue`),
            ),
          this.queueTimeoutMs,
        );
      }
      this.waiting.push(request);
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      // Immediately try to process queue (synchronous, no race)
      this.processQueue();
      if (abortSignal?.aborted) {
        onAbort();
      }
    });
  }

  /**
   * Release a slot and process next queued request.
   */
  release(): void {
    if (this.activeCount <= 0) {
      // Prevent negative activeCount from unpaired release() calls
      return;
    }
    this.activeCount--;
    try {
      this.onSlotReleased?.(this.waiting.length);
    } finally {
      this.processQueue();
    }
  }

  /**
   * Update rate limit state from parsed headers.
   */
  updateRateLimitState(
    parsed: ParsedRateLimitHeaders,
    isRateLimited = false,
    receivedAt = Date.now(),
  ): void {
    // No reset timer runs without waiters. Retire old balances before an
    // in-flight response updates one budget and triggers adaptive throttling.
    this.clearExpiredQuotaState(Date.now());
    const genericReset =
      parsed.resetAtRequests === undefined && parsed.resetAtTokens === undefined
        ? parsed.resetAt
        : undefined;
    const observation = { genericReset, isRateLimited, receivedAt };
    updateQuota(
      this.requests,
      parsed.remainingRequests,
      parsed.limitRequests,
      parsed.resetAtRequests,
      observation,
    );
    updateQuota(
      this.tokens,
      parsed.remainingTokens,
      parsed.limitTokens,
      parsed.resetAtTokens,
      observation,
    );
    // A reset already assigned to a balance must expire with that budget.
    // Only a standalone reset can back a later, otherwise unqualified 429.
    if (
      parsed.resetAt !== undefined &&
      (this.resetReceivedAt === undefined || receivedAt >= this.resetReceivedAt)
    ) {
      this.resetReceivedAt = receivedAt;
      this.resetAt =
        parsed.remainingRequests === undefined && parsed.remainingTokens === undefined
          ? (genericReset ?? null)
          : null;
    }
    this.onQuotaUpdated?.();
    if (isRateLimited) {
      // The caller applies the response-wide backoff after updating its headers.
      this.scheduleResetProcessing();
    } else {
      this.processQueue();
    }
  }

  /** Apply request-wide backoff without inventing exhaustion of an available quota. */
  markRateLimited(retryAfterMs?: number, selectedResetAt?: number): void {
    const now = Date.now();
    this.clearExpiredQuotaState(now);
    const genericReset =
      this.requests.resetAt === null && this.tokens.resetAt === null ? this.resetAt : null;
    const selectedDeadline =
      selectedResetAt !== undefined && Number.isFinite(selectedResetAt)
        ? selectedResetAt
        : undefined;
    // A provider can report headers through the observer alone and then
    // throw. Use cached reset-only observations as a last resort, never
    // alongside a clock already selected for this response.
    if (selectedDeadline === undefined && this.getQuotaResetTimes().length === 0) {
      for (const quota of [this.requests, this.tokens]) {
        if (quota.resetAt !== null && quota.remaining === null) {
          quota.remaining = 0;
        }
      }
    }
    const deadline =
      selectedDeadline ??
      (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
        ? now + retryAfterMs
        : undefined);
    // Known exhausted quotas already block admission. Copying their clocks into
    // request-wide backoff would defeat a later response restoring the balance.
    const backoff = Math.max(this.rateLimitedUntil ?? 0, genericReset ?? 0, deadline ?? 0);
    if (deadline !== undefined || backoff > now) {
      this.rateLimitedUntil = backoff;
    } else if (this.getQuotaResetTimes().length === 0) {
      this.rateLimitedUntil = now + 60000;
    }
    this.scheduleResetProcessing();
  }

  /**
   * Adjust max concurrency (called by adaptive algorithm).
   */
  setMaxConcurrency(value: number): void {
    const previous = this.maxConcurrency;
    this.maxConcurrency = Math.max(this.minConcurrency, value);
    if (this.maxConcurrency > previous) {
      this.processQueue();
    }
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getQueueDepth(): number {
    return this.waiting.length;
  }

  getResetAt(): number | null {
    const deadlines = [this.rateLimitedUntil, ...this.getQuotaResetTimes()].filter(
      (deadline): deadline is number => deadline !== null,
    );
    return deadlines.length > 0 ? Math.max(...deadlines) : null;
  }

  /**
   * Check if quota is exhausted (should wait for reset).
   * Checks BOTH request AND token quotas.
   *
   * NOTE: This method has intentional side effects - it clears stale quota state
   * when the reset time has passed. This ensures we don't block indefinitely on
   * outdated rate limit info.
   */
  private isQuotaExhausted(): boolean {
    this.clearExpiredQuotaState(Date.now());
    return this.rateLimitedUntil !== null || this.getQuotaResetTimes().length > 0;
  }

  private clearExpiredQuotaState(now: number): void {
    for (const quota of [this.requests, this.tokens]) {
      const resetAt = quota.resetAt ?? this.resetAt;
      if (resetAt !== null && now >= resetAt) {
        quota.remaining = null;
        quota.resetAt = null;
      }
    }
    if (this.resetAt !== null && now >= this.resetAt) {
      this.resetAt = null;
    }
    if (this.rateLimitedUntil !== null && now >= this.rateLimitedUntil) {
      this.rateLimitedUntil = null;
    }
  }

  /**
   * Schedule queue processing when rate limit window resets.
   */
  private scheduleResetProcessing(): void {
    clearTimeout(this.resetTimer ?? undefined);
    this.resetTimer = null;

    const nextResetAt = this.getNextQuotaResetAt();
    if (nextResetAt && this.waiting.length > 0) {
      const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, nextResetAt - Date.now()));
      this.resetTimer = setTimeout(() => {
        this.resetTimer = null;
        // Recheck the absolute deadline: long windows need multiple timer chunks,
        // and a system-clock adjustment can leave the original deadline ahead.
        this.processQueue();
      }, delay);
    }
  }

  private getQuotaResetTimes(): number[] {
    const resetTimes: number[] = [];
    for (const quota of [this.requests, this.tokens]) {
      const resetAt = quota.resetAt ?? this.resetAt;
      if (quota.remaining !== null && quota.remaining <= 0 && resetAt !== null) {
        resetTimes.push(resetAt);
      }
    }
    return resetTimes;
  }

  private getNextQuotaResetAt(): number | null {
    const resetTimes = this.getQuotaResetTimes();
    if (this.rateLimitedUntil !== null) {
      resetTimes.push(this.rateLimitedUntil);
    }
    return resetTimes.length > 0 ? Math.min(...resetTimes) : null;
  }

  /**
   * Process queued requests up to available capacity.
   * SYNCHRONOUS - no awaits, prevents race conditions.
   */
  private processQueue(): void {
    while (
      this.waiting.length > 0 &&
      this.activeCount < this.maxConcurrency &&
      !this.isQuotaExhausted()
    ) {
      const request = this.waiting.shift()!;
      request.resolve();
    }

    // If queue still has items and we're quota exhausted, ensure reset is scheduled
    if (this.waiting.length > 0 && this.isQuotaExhausted()) {
      this.scheduleResetProcessing();
    } else if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
  }

  /**
   * Check if approaching rate limit (for proactive throttling).
   * Returns ratio of remaining/limit, or null if unknown.
   */
  getRemainingRatio(): { requests: number | null; tokens: number | null } {
    // A request-wide throttle blocks unknown budgets without erasing known quotas.
    const blocked = this.rateLimitedUntil !== null && this.rateLimitedUntil > Date.now();
    return {
      requests: remainingRatio(this.requests, blocked),
      tokens: remainingRatio(this.tokens, blocked),
    };
  }

  /**
   * Cleanup resources.
   *
   * Rejects any pending acquire() promises with 'Queue disposed' error.
   * Callers should handle these rejections (e.g., via .catch() on acquire promises).
   */
  dispose(): void {
    clearTimeout(this.resetTimer ?? undefined);
    this.resetTimer = null;
    // Reject any waiting requests
    const waiting = this.waiting;
    this.waiting = [];
    for (const request of waiting) {
      request.reject(new Error('Queue disposed'));
    }
  }
}
