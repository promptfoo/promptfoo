import logger from '../logger';
import { sanitizeProviderIdForLog } from '../util/provider';

import type {
  EvaluatorCiProgressReporter as CIProgressReporter,
  EvaluatorProgressBar as ProgressBarManager,
} from './runtime';

export type ProgressOutcome = 'complete' | 'interrupted' | { error: string };

export function updateComparisonReporterTotals({
  ciProgressReporter,
  compareRowsCount,
  progressBarManager,
  runEvalOptions,
}: {
  ciProgressReporter: CIProgressReporter | null;
  compareRowsCount: number;
  progressBarManager: ProgressBarManager | null;
  runEvalOptions: readonly unknown[];
}) {
  if (progressBarManager && compareRowsCount > 0) {
    progressBarManager.updateTotalCount(compareRowsCount);
  } else if (ciProgressReporter && compareRowsCount > 0) {
    ciProgressReporter.updateTotalTests(runEvalOptions.length + compareRowsCount);
  }
}

export function updateComparisonReporterProgress({
  ciProgressReporter,
  compareCount,
  isWebUI,
  label,
  progressBarManager,
  promptRaw,
  runEvalOptions,
}: {
  ciProgressReporter: CIProgressReporter | null;
  compareCount: number;
  isWebUI: boolean;
  label: string;
  progressBarManager: ProgressBarManager | null;
  promptRaw: string;
  runEvalOptions: readonly unknown[];
}) {
  if (progressBarManager) {
    progressBarManager.updateComparisonProgress(promptRaw);
  } else if (ciProgressReporter) {
    ciProgressReporter.update(runEvalOptions.length + compareCount);
  } else if (!isWebUI) {
    logger.debug(`${label} complete`);
  }
}

export function cleanupProgressAfterError(
  progressBarManager: ProgressBarManager | null,
  ciProgressReporter: CIProgressReporter | null,
  _error?: unknown,
) {
  cleanupProgressReporters(progressBarManager, ciProgressReporter, { error: 'Evaluation failed' });
}

export function logWebUiEvalStepStart(
  isWebUI: boolean,
  processingContext: { numComplete: number; runEvalOptionsLength: number },
  evalStep: { provider: { id(): string; label?: string } },
) {
  if (!isWebUI) {
    return;
  }
  const provider = sanitizeProviderIdForLog(evalStep.provider.label || evalStep.provider.id());
  logger.info(
    `[${processingContext.numComplete}/${processingContext.runEvalOptionsLength}] Running ${provider}`,
  );
}

export function cleanupProgressReporters(
  progressBarManager: ProgressBarManager | null,
  ciProgressReporter: CIProgressReporter | null,
  outcome: ProgressOutcome = 'complete',
) {
  if (!progressBarManager && !ciProgressReporter) {
    return;
  }
  // A failing custom reporter must not prevent the remaining cleanup.
  const actions = [
    () => progressBarManager?.removeLogInterceptor(),
    () => outcome === 'complete' && progressBarManager?.complete(),
    () => progressBarManager?.stop(),
    () =>
      typeof outcome === 'object'
        ? ciProgressReporter?.error(outcome.error)
        : ciProgressReporter?.finish(),
  ];
  let cleanupFailed = false;
  for (const action of actions) {
    try {
      action();
    } catch {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed) {
    // A reporter may have failed to remove its log interceptor.
    try {
      logger.warn('Error during progress reporter cleanup');
    } catch {
      // Logging must not replace the evaluation outcome.
    }
  }
}
