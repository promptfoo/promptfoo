import { createDeferred } from '../util/deferred';
import { waitForPromiseWithAbort } from '../util/fetch/requestSignal';

export function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

// Native Map storage preserves provider serialization fallback output.
export class AgenticRunQueue<Key extends string | object = string> extends Map<Key, Promise<void>> {
  readonly #abortMessage: string;

  constructor(abortMessage: string) {
    super();
    this.#abortMessage = abortMessage;
  }

  async run<T>(
    queueKey: Key | undefined,
    abortSignal: AbortSignal | undefined,
    executeTurn: () => Promise<T>,
  ): Promise<T> {
    if (abortSignal?.aborted) {
      throw createAbortError(this.#abortMessage);
    }
    if (!queueKey) {
      return executeTurn();
    }

    const previousRun = this.get(queueKey) ?? Promise.resolve();
    const { promise: currentRun, resolve: releaseCurrentRun } = createDeferred<void>();
    const queuedRun = previousRun.catch(() => undefined).then(() => currentRun);
    this.set(queueKey, queuedRun);
    void queuedRun.finally(() => {
      if (this.get(queueKey) === queuedRun) {
        this.delete(queueKey);
      }
    });

    try {
      await this.wait(previousRun, abortSignal);
      // The predecessor can win the wait race just before cancellation. Check
      // again at the execution boundary before creating another agent turn.
      if (abortSignal?.aborted) {
        throw createAbortError(this.#abortMessage);
      }
      return await executeTurn();
    } finally {
      releaseCurrentRun();
    }
  }

  async wait(previousRun: Promise<void>, abortSignal: AbortSignal | undefined): Promise<void> {
    // A failed predecessor releases its slot. Cancellation only stops this waiter.
    try {
      await waitForPromiseWithAbort(
        previousRun.catch(() => undefined),
        abortSignal,
      );
    } catch (error) {
      throw abortSignal?.aborted ? createAbortError(this.#abortMessage) : error;
    }
  }
}
