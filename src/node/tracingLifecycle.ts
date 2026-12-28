import logger from '../logger';
import {
  isOtlpReceiverStarted,
  startOtlpReceiverIfNeeded,
  stopOtlpReceiverIfNeeded,
} from '../tracing/evaluatorTracing';
import { getDefaultOtelConfig } from '../tracing/otelConfig';
import { acquireOtel } from '../tracing/otelSdk';
import { sleep } from '../util/time';

import type { EvaluatorTracingLifecycle } from '../evaluator/runtime';
import type { TestSuite } from '../types/index';

/** Node hosting policy for one evaluation; row-level tracing remains in the engine. */
export function createNodeTracingLifecycle(
  testSuite: TestSuite,
  evaluationId: string,
): EvaluatorTracingLifecycle {
  let receiverAcquired = false;
  let releaseSdk: (() => Promise<void>) | undefined;
  let startPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

  return {
    start(signal) {
      if (closePromise) {
        return Promise.reject(new Error('Tracing lifecycle has closed'));
      }
      startPromise ??= (async () => {
        signal?.throwIfAborted();
        receiverAcquired = await startOtlpReceiverIfNeeded(testSuite, evaluationId);
        signal?.throwIfAborted();
        releaseSdk = await acquireOtel(getDefaultOtelConfig(), signal);
      })();
      return startPromise;
    },
    close() {
      closePromise ??= (async () => {
        // start reports its own failure. Wait for any partial acquisition before cleanup.
        await startPromise?.catch(() => {});
        const release = releaseSdk;
        releaseSdk = undefined;
        try {
          await release?.();
        } catch (error) {
          // Preserve diagnostics even if receiver shutdown also fails.
          logger.error('[Evaluator] SDK cleanup failed', { error });
          throw error;
        } finally {
          try {
            if (release && receiverAcquired && isOtlpReceiverStarted()) {
              logger.debug('[Evaluator] Waiting for span exports to complete...');
              await sleep(3000);
            }
            await stopOtlpReceiverIfNeeded(receiverAcquired, evaluationId);
          } catch (error) {
            closePromise = undefined; // Receiver shutdown can be retried.
            throw error;
          }
        }
      })();
      return closePromise;
    },
  };
}
