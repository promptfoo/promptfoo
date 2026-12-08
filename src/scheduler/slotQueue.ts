import type { ParsedRateLimitHeaders } from './headerParser';

interface QueuedRequest {
  id: symbol;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface DequeNode<T> {
  value: T;
  prev: DequeNode<T> | null;
  next: DequeNode<T> | null;
}

/**
 * An O(1) Doubly Linked Deque with a Hash Map index by ID.
 *
 * Provides:
 * - O(1) push (enqueue to tail)
 * - O(1) shift (dequeue from head)
 * - O(1) remove (remove arbitrary node by ID, e.g. for timeouts/cancellations)
 * - O(1) length getter
 * - O(N) drain (empty all nodes into an array)
 */
export class IndexedDeque<T extends { id: string | symbol }> {
  private head: DequeNode<T> | null = null;
  private tail: DequeNode<T> | null = null;
  private nodeMap = new Map<T['id'], Set<DequeNode<T>>>();
  private _size = 0;

  get length(): number {
    return this._size;
  }

  /**
   * Push an item to the back of the queue (O(1)).
   */
  push(value: T): void {
    const node: DequeNode<T> = { value, prev: this.tail, next: null };
    if (this.tail) {
      this.tail.next = node;
      this.tail = node;
    } else {
      this.head = this.tail = node;
    }

    let nodeSet = this.nodeMap.get(value.id);
    if (!nodeSet) {
      nodeSet = new Set();
      this.nodeMap.set(value.id, nodeSet);
    }
    nodeSet.add(node);
    this._size++;
  }

  /**
   * Pop an item from the front of the queue (O(1)).
   */
  shift(): T | undefined {
    if (!this.head) {
      return undefined;
    }
    const node = this.head;
    this.head = node.next;
    if (this.head) {
      this.head.prev = null;
    } else {
      this.tail = null;
    }

    const nodeSet = this.nodeMap.get(node.value.id);
    if (nodeSet) {
      nodeSet.delete(node);
      if (nodeSet.size === 0) {
        this.nodeMap.delete(node.value.id);
      }
    }

    this._size--;
    return node.value;
  }

  /**
   * Remove an item by ID from anywhere in the queue (O(1)).
   * If multiple queued items share the same ID, removes the earliest queued item (FIFO).
   */
  remove(id: T['id']): T | undefined {
    const nodeSet = this.nodeMap.get(id);
    if (!nodeSet || nodeSet.size === 0) {
      return undefined;
    }

    // Get the earliest queued node with this ID
    const node = nodeSet.values().next().value!;
    nodeSet.delete(node);
    if (nodeSet.size === 0) {
      this.nodeMap.delete(id);
    }

    if (node.prev) {
      node.prev.next = node.next;
    } else {
      this.head = node.next;
    }

    if (node.next) {
      node.next.prev = node.prev;
    } else {
      this.tail = node.prev;
    }

    this._size--;
    return node.value;
  }

  /**
   * Drain and clear all items from the queue (O(N)).
   */
  drain(): T[] {
    const items: T[] = [];
    let curr = this.head;
    while (curr) {
      items.push(curr.value);
      curr = curr.next;
    }
    this.head = null;
    this.tail = null;
    this.nodeMap.clear();
    this._size = 0;
    return items;
  }
}

export interface SlotQueueOptions {
  maxConcurrency: number;
  minConcurrency: number;
  queueTimeoutMs?: number; // Optional timeout for queued requests
  onSlotAcquired?: (queueDepth: number) => void;
  onSlotReleased?: (queueDepth: number) => void;
}

const DEFAULT_QUEUE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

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
  private waiting = new IndexedDeque<QueuedRequest>();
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
        if (this.waiting.remove(request.id)) {
          request.reject(error);
          this.processQueue();
        }
      };
      const onAbort = () => removeAndReject(abortSignal?.reason);
      const request: QueuedRequest = {
        // Cancellation must address this acquisition even when callers reuse a request ID.
        id: Symbol(requestId),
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
    this.onSlotReleased?.(this.waiting.length);
    this.processQueue();
  }

  /**
   * Update rate limit state from parsed headers.
   */
  updateRateLimitState(parsed: ParsedRateLimitHeaders): void {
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
      this.resetAt = parsed.resetAt;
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
      const delay = Math.max(0, this.resetAt - Date.now());
      this.resetTimer = setTimeout(() => {
        this.resetTimer = null;
        // Clear exhausted state
        this.remainingRequests = null;
        this.remainingTokens = null;
        this.resetAt = null;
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
    const waiting = this.waiting.drain();
    for (const request of waiting) {
      request.reject(new Error('Queue disposed'));
    }
  }
}
