import { abortableDelay } from './abortableDelay';

export function getCurrentTimestamp() {
  return Math.floor(new Date().getTime() / 1000);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sleep that can be interrupted by an abort signal.
 * Throws 'cancelled by user' if signal is already aborted or aborts during sleep.
 */
export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return abortableDelay(ms, signal, () => new Error('cancelled by user'));
}
