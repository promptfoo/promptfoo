import { abortableDelay } from '../util/abortableDelay';

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason;
  }
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableDelay(ms, signal, (aborted) => aborted.reason);
}
