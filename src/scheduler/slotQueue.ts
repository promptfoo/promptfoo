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
  onSlotReleased?: (queueDepth: number) => void;
}

const DEFAULT_QUEUE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const MAX_TIMER_DELAY_MS = 2_147_483_647;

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
  private remainingRequests: number | null = null;
  private remainingTokens: number | null = null;
  private requestLimit: number | null = null;
  private tokenLimit: number | null = null;

  private onSlotAcquired?: (queueDepth: number) => void;
  private onSlotReleased?: (queueDepth: number) => void;

  constructor(options: SlotQueueOptions) {
    this.maxConcurrency = options.maxConcurrency;
    this.minConcurrency = options.minConcurrency;
    this.queueTimeoutMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    this.onSlotAcquired = options.onSlotAcquired;
    this.onSlotReleased = options.onSlotReleased;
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
  updateRateLimitState(parsed: ParsedRateLimitHeaders): void {
    // A reset-only update explicitly reschedules the timer. Concurrent quota
    // observations must also account for any limit that is still exhausted.
    const hasQuota = parsed.remainingRequests !== undefined || parsed.remainingTokens !== undefined;
    const activeReset = hasQuota && this.isQuotaExhausted() ? this.resetAt : null;
    if (parsed.remainingRequests !== undefined) {
      this.remainingRequests = parsed.remainingRequests;
    }
    if (parsed.limitRequests !== undefined) {
      this.requestLimit = parsed.limitRequests;
    }
    if (parsed.remainingTokens !== undefined) {
      this.remainingTokens = parsed.remainingTokens;
    }
    if (parsed.limitTokens !== undefined) {
      this.tokenLimit = parsed.limitTokens;
    }
    if (parsed.resetAt !== undefined) {
      // A token-only update cannot shorten an active request limit, or vice
      // versa. A fresh positive balance can still lift the corresponding limit.
      this.resetAt =
        activeReset !== null && (this.remainingRequests === 0 || this.remainingTokens === 0)
          ? Math.max(activeReset, parsed.resetAt)
          : parsed.resetAt;
      this.scheduleResetProcessing();
    }
  }

  /**
   * Mark that a rate limit was hit.
   * Only updates resetAt if we don't already have a later reset time.
   * A selected absolute deadline takes precedence over a relative retry delay.
   */
  markRateLimited(retryAfterMs?: number, selectedResetAt?: number): void {
    this.remainingRequests = 0;
    this.remainingTokens = 0;

    let newResetAt = selectedResetAt;
    if (newResetAt === undefined && retryAfterMs !== undefined && retryAfterMs >= 0) {
      newResetAt = Date.now() + retryAfterMs;
    }
    if (newResetAt !== undefined) {
      // Preserve explicit elapsed/zero deadlines and any later known reset.
      this.resetAt = Math.max(this.resetAt ?? newResetAt, newResetAt);
    } else if (this.resetAt === null) {
      // No retryAfter provided and no existing reset - use conservative default
      this.resetAt = Date.now() + 60000;
    }
    // If we have an existing resetAt and no retryAfterMs, keep existing

    this.scheduleResetProcessing();
  }

  /**
   * Adjust max concurrency (called by adaptive algorithm).
   */
  setMaxConcurrency(value: number): void {
    this.maxConcurrency = Math.max(this.minConcurrency, value);
    // If we now have capacity, process queue
    this.processQueue();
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
    return this.resetAt;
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
    const now = Date.now();

    // Check if reset time has passed - clear stale state if so
    if (this.resetAt && now >= this.resetAt) {
      this.remainingRequests = null;
      this.remainingTokens = null;
      this.resetAt = null;
      return false;
    }

    const quotaExhausted = (remaining: number | null) =>
      remaining !== null && remaining <= 0 && this.resetAt && now < this.resetAt;

    return !!(
      // Request quota exhausted
      quotaExhausted(this.remainingRequests) ||
      // Token quota exhausted
      quotaExhausted(this.remainingTokens)
    );
  }

  /**
   * Schedule queue processing when rate limit window resets.
   */
  private scheduleResetProcessing(): void {
    clearTimeout(this.resetTimer ?? undefined);
    this.resetTimer = null;

    if (this.resetAt && this.waiting.length > 0) {
      const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, this.resetAt - Date.now()));
      this.resetTimer = setTimeout(() => {
        this.resetTimer = null;
        // Recheck the absolute deadline: long windows need multiple timer chunks,
        // and a system-clock adjustment can leave the original deadline ahead.
        this.processQueue();
      }, delay);
    }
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
    let requestRatio: number | null = null;
    let tokenRatio: number | null = null;

    if (this.remainingRequests !== null && this.requestLimit !== null && this.requestLimit > 0) {
      requestRatio = this.remainingRequests / this.requestLimit;
    }

    if (this.remainingTokens !== null && this.tokenLimit !== null && this.tokenLimit > 0) {
      tokenRatio = this.remainingTokens / this.tokenLimit;
    }

    return { requests: requestRatio, tokens: tokenRatio };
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
