/** Own the timer and listener together, leaving cancellation errors to the caller. */
export function abortableDelay(
  ms: number,
  signal: AbortSignal | undefined,
  abortReason: (signal: AbortSignal) => unknown,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
