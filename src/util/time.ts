import { abortableDelay } from './abortableDelay';

export function getCurrentTimestamp() {
  return Math.floor(new Date().getTime() / 1000);
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sleep that can be interrupted by an abort signal.
 * Throws 'cancelled by user' if signal is already aborted or aborts during sleep.
 */
export async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  const reason = () => new Error('cancelled by user');
  // Reject before adopting another promise so cancelled polls can release their subscribers.
  if (signal.aborted) {
    throw reason();
  }
  return abortableDelay(ms, signal, reason);
}
