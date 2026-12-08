import logger from '../../logger';

const signals = ['SIGINT', 'SIGTERM', 'SIGQUIT'] as const;

/** Abort this scan on termination signals. Unregister once the scan finishes. */
export function registerCleanupHandlers(abortController: AbortController) {
  const abort = (signal: NodeJS.Signals) => {
    logger.debug(`Received ${signal}, aborting scan...`);
    abortController.abort();
  };
  for (const signal of signals) {
    process.once(signal, abort);
  }
  return () => {
    for (const signal of signals) {
      process.off(signal, abort);
    }
  };
}
