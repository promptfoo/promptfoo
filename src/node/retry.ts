import chalk from 'chalk';
import { inArray } from 'drizzle-orm';
import cliState from '../cliState';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import { evaluate } from '../evaluator';
import logger from '../logger';
import Eval from '../models/eval';
import { notifyEvaluationChanged } from '../models/evalMutation';
import EvalResult from '../models/evalResult';
import { createShareableUrl, isSharingEnabled } from '../share';
import { ConfigResolutionError, resolveConfigs } from '../util/config/load';
import {
  filterProviders,
  getPersistedProviderFilterOptions,
  getProviderFilterRegexError,
} from '../util/eval/filterProviders';
import { reapplyTestFilter, restoreTestPattern } from '../util/eval/filterTests';
import { createDefaultPromptMetrics, updatePromptResultCounts } from '../util/eval/promptMetrics';
import { accumulateNamedMetric } from '../util/namedMetrics';
import { writeMultipleOutputs } from '../util/output';
import { getJsonlOutputPaths } from '../util/outputFormats';
import { shouldShareResults } from '../util/sharing';
import { accumulateGradingTokenUsage, accumulateResponseTokenUsage } from '../util/tokenUsageUtils';

import type { PromptMetrics } from '../types/index';
import type { InternalEvaluateOptions } from '../types/internal';

export interface RetryCommandOptions {
  config?: string;
  verbose?: boolean;
  maxConcurrency?: number;
  delay?: number;
  share?: boolean;
}

function assertRetryProviderFilterMatched(
  providerFilter: string | undefined,
  providerCount: number,
  configPath?: string,
): void {
  if (!providerFilter || providerCount > 0) {
    return;
  }

  const configDescription = configPath ? `retry config "${configPath}"` : 'saved evaluation config';
  throw new ConfigResolutionError(
    `Stored provider filter "${providerFilter}" matched no providers in the ${configDescription}. Existing ERROR results were preserved.`,
  );
}

async function resolveRetryConfigs(
  originalEval: Eval,
  cmdObj: RetryCommandOptions,
): Promise<Awaited<ReturnType<typeof resolveConfigs>>> {
  const providerFilterOptions = getPersistedProviderFilterOptions(
    originalEval.runtimeOptions?.providerFilter,
  );
  const providerFilter = providerFilterOptions.filterProviders;

  // Validate the stored pattern up front so a regex failure is attributed to the filter,
  // while unrelated resolution errors (missing prompt files, provider load failures)
  // propagate unchanged with their original class and stack.
  const regexError = providerFilter ? getProviderFilterRegexError(providerFilter) : undefined;
  if (providerFilter && regexError) {
    const configDescription = cmdObj.config
      ? `retry config "${cmdObj.config}"`
      : 'saved evaluation config';
    throw new ConfigResolutionError(
      `Could not resolve the ${configDescription} using stored provider filter "${providerFilter}": ${regexError}. Existing ERROR results were preserved.`,
    );
  }

  const { filterFirstN, filterPattern, testFilter, configBasePath } =
    originalEval.runtimeOptions ?? {};
  const filters = testFilter
    ? providerFilterOptions
    : { ...providerFilterOptions, filterFirstN, filterPattern };
  const args = cmdObj.config ? { config: [cmdObj.config], ...filters } : providerFilterOptions;
  const config = cmdObj.config
    ? {}
    : configBasePath
      ? { ...originalEval.config, basePath: configBasePath }
      : originalEval.config;
  // Saved scenarios already reflect selection. With -c, reapply the original filter once.
  const configs = testFilter
    ? await resolveConfigs(args, config, 'Replay')
    : await resolveConfigs(args, config);
  if (testFilter) {
    await reapplyTestFilter(configs.testSuite, testFilter, Boolean(cmdObj.config));
  } else {
    await restoreTestPattern(configs.testSuite, filterPattern);
  }

  // The original run filtered twice: raw configs in resolveConfigs, then instantiated
  // providers by live id()/label in doEval. Replay both stages so the retried provider
  // set matches the original even when an instantiated id or label diverges from its
  // raw config reference.
  configs.testSuite.providers = filterProviders(configs.testSuite.providers, providerFilter);

  assertRetryProviderFilterMatched(
    providerFilter,
    configs.testSuite.providers.length,
    cmdObj.config,
  );
  return configs;
}

async function restoreJsonlOutputsAfterPersistenceFailure(
  jsonlOutputPaths: string[],
  evalRecord: Eval,
): Promise<void> {
  if (jsonlOutputPaths.length === 0) {
    return;
  }

  try {
    // A failed retry must restore the pre-retry database view, not union in
    // replacement rows that were streamed before persistence failed.
    evalRecord.resultPersistenceFailed = false;
    await writeMultipleOutputs(jsonlOutputPaths, evalRecord, null);
  } catch (error) {
    logger.warn('Retry results failed to persist, and restoring JSONL output failed.', {
      error,
      jsonlOutputPaths,
    });
  } finally {
    evalRecord.resultPersistenceFailed = true;
  }
}

/**
 * Gets all ERROR results from an evaluation and returns their IDs
 */
export async function getErrorResultIds(evalId: string): Promise<string[]> {
  const errorResults = await EvalResult.getErrorIndexRows(evalId);
  return errorResults.map((r) => r.id);
}

/** Delete prior errors, keeping rows whose replacements failed to persist. */
export async function deleteErrorResults(resultIds: string[], retried?: Eval): Promise<void> {
  if (resultIds.length === 0) {
    return;
  }

  const db = await getDb();
  if (retried?.resultPersistenceFailed) {
    const { id, testIdx, promptIdx } = evalResultsTable;
    const previous = await db
      .select({ id, testIdx, promptIdx })
      .from(evalResultsTable)
      .where(inArray(id, resultIds))
      .all();
    resultIds = previous
      .filter((row) => !retried.hasResultPersistenceFailure(row))
      .map((row) => row.id);
    if (!resultIds.length) {
      return;
    }
  }
  const affectedEvals = await db
    .selectDistinct({ evalId: evalResultsTable.evalId })
    .from(evalResultsTable)
    .where(inArray(evalResultsTable.id, resultIds))
    .all();

  await db.delete(evalResultsTable).where(inArray(evalResultsTable.id, resultIds)).run();

  for (const { evalId } of affectedEvals) {
    notifyEvaluationChanged(evalId);
  }

  logger.debug(`Deleted ${resultIds.length} error results from database`);
}

// Batch size of 1000 balances memory usage vs. database query overhead for large evals (40K+ results)
const RECALCULATE_BATCH_SIZE = 1000;

/**
 * Recalculates prompt metrics based on current results after ERROR results have been deleted.
 * Uses streaming batched iteration to avoid OOM with large evaluations (40K+ results).
 */
export async function recalculatePromptMetrics(evalRecord: Eval): Promise<void> {
  logger.debug('Recalculating prompt metrics after deleting ERROR results');

  const startTime = Date.now();
  let batchNumber = 0;
  let totalProcessed = 0;

  // Create a map to track metrics by promptIdx
  const promptMetricsMap = new Map<number, PromptMetrics>();
  for (const [promptIdx] of evalRecord.prompts.entries()) {
    promptMetricsMap.set(promptIdx, createDefaultPromptMetrics());
  }

  // Stream results in batches to avoid OOM with large evaluations
  let currentResultId: string | undefined;
  try {
    for await (const batch of evalRecord.fetchResultsBatched(RECALCULATE_BATCH_SIZE)) {
      batchNumber++;
      logger.debug(`Processing batch ${batchNumber} with ${batch.length} results`);

      for (const result of batch) {
        currentResultId = result.id;
        const metrics = promptMetricsMap.get(result.promptIdx);
        if (!metrics) {
          logger.debug(`Skipping result with invalid promptIdx: ${result.promptIdx}`, {
            resultId: result.id,
            evalId: evalRecord.id,
          });
          continue;
        }

        updatePromptResultCounts(metrics, result);

        // Update scores and other metrics
        metrics.score += result.score ?? 0;
        metrics.totalLatencyMs += result.latencyMs || 0;
        const incurredCost =
          result.response?.incurredCost ?? (result.response?.cached ? 0 : undefined);
        if (incurredCost !== undefined || metrics.incurredCost !== undefined) {
          metrics.incurredCost =
            (metrics.incurredCost ?? metrics.cost) + (incurredCost ?? result.cost ?? 0);
        }
        metrics.cost += result.cost || 0;

        for (const [key, value] of Object.entries(result.namedScores || {})) {
          accumulateNamedMetric(metrics, {
            metricName: key,
            metricValue: value,
            gradingResult: result.gradingResult,
            testVars: result.testCase?.vars || {},
          });
        }

        // Update assertion counts
        if (result.gradingResult?.componentResults) {
          metrics.assertPassCount += result.gradingResult.componentResults.filter(
            (r) => r.pass,
          ).length;
          metrics.assertFailCount += result.gradingResult.componentResults.filter(
            (r) => !r.pass,
          ).length;
        }

        // Update token usage
        if (result.response?.tokenUsage) {
          accumulateResponseTokenUsage(metrics.tokenUsage, result.response);
        }

        // Update assertion token usage
        if (result.gradingResult?.tokensUsed) {
          accumulateGradingTokenUsage(metrics.tokenUsage, result.gradingResult.tokensUsed, {
            cached: result.gradingResult.metadata?.cachedResponse,
          });
        }
      }

      totalProcessed += batch.length;
    }
  } catch (error) {
    logger.error('Error during batched metrics recalculation', {
      phase: 'calculation',
      batchNumber,
      totalProcessed,
      currentResultId,
      evalId: evalRecord.id,
      error,
    });
    throw error;
  }

  // Update prompt metrics with recalculated values
  for (const [promptIdx, newMetrics] of promptMetricsMap.entries()) {
    if (promptIdx < evalRecord.prompts.length) {
      evalRecord.prompts[promptIdx].metrics = newMetrics;
    }
  }

  // Save the updated prompt metrics
  if (evalRecord.persisted) {
    try {
      await evalRecord.addPrompts(evalRecord.prompts);
    } catch (error) {
      logger.error('Error saving recalculated prompt metrics', {
        phase: 'save',
        evalId: evalRecord.id,
        promptCount: evalRecord.prompts.length,
        error,
      });
      throw error;
    }
  }

  const durationMs = Date.now() - startTime;
  logger.debug('Prompt metrics recalculation completed', {
    totalBatches: batchNumber,
    totalResults: totalProcessed,
    durationMs,
  });
}

export async function retryCommand(evalId: string, cmdObj: RetryCommandOptions) {
  const originalEval = await Eval.findById(evalId);
  if (!originalEval) {
    throw new Error(`Evaluation with ID ${evalId} not found`);
  }

  // Only delete these rows once their replacements have been saved.
  const errorResultIds = await getErrorResultIds(evalId);
  if (errorResultIds.length === 0) {
    return originalEval;
  }

  logger.info(
    `Retrying ${errorResultIds.length} error${errorResultIds.length === 1 ? '' : 's'} in evaluation ${chalk.cyan(evalId)}`,
  );
  const resolvedConfig = await resolveRetryConfigs(originalEval, cmdObj);
  return cliState.withConfig(
    resolvedConfig.config,
    () =>
      cliState.withEnv(resolvedConfig.testSuite.env, () =>
        retryWithConfig(originalEval, errorResultIds, cmdObj, resolvedConfig),
      ),
    resolvedConfig.selectedProviderConfigs,
  );
}

async function retryWithConfig(
  originalEval: Eval,
  errorResultIds: string[],
  cmdObj: RetryCommandOptions,
  {
    basePath,
    testSuite,
    commandLineOptions,
    config,
  }: Awaited<ReturnType<typeof resolveRetryConfigs>>,
) {
  const evalId = originalEval.id;

  // Retry only recorded errors that have no committed replacement.
  cliState.resume = true;
  cliState.retryMode = true;
  cliState._retryErrorResultIds = errorResultIds;

  // Calculate effective maxConcurrency from CLI or config (commandLineOptions)
  // Priority: CLI flag > config file's commandLineOptions
  // Use runtime validation to handle cases where config may contain wrong types (e.g., string "5" instead of number 5)
  const configMaxConcurrency = commandLineOptions?.maxConcurrency;
  const effectiveMaxConcurrency =
    cmdObj.maxConcurrency ??
    (typeof configMaxConcurrency === 'number' ? configMaxConcurrency : undefined);

  const configDelay = commandLineOptions?.delay;
  const effectiveDelay =
    cmdObj.delay ?? (typeof configDelay === 'number' ? configDelay : undefined);

  // Propagate maxConcurrency to cliState for providers (e.g., Python worker pool)
  // Handle delay mode: force concurrency to 1 when delay is set
  if (effectiveDelay && effectiveDelay > 0) {
    cliState.maxConcurrency = 1;
    logger.info(
      `Running at concurrency=1 because ${effectiveDelay}ms delay was requested between API calls`,
    );
  } else if (effectiveMaxConcurrency !== undefined) {
    cliState.maxConcurrency = effectiveMaxConcurrency;
  }

  // Set up evaluation options
  const evaluateOptions: InternalEvaluateOptions = {
    maxConcurrency: effectiveDelay && effectiveDelay > 0 ? 1 : effectiveMaxConcurrency,
    delay: effectiveDelay,
    eventSource: 'cli',
    restorePromptColumns: !cmdObj.config,
    ...getMatrixReplayOptions(originalEval, cmdObj, basePath),
    // Test indices include repetition and the saved range selection.
    repeat: originalEval.runtimeOptions?.repeat ?? originalEval.config.evaluateOptions?.repeat,
    filterRange: originalEval.runtimeOptions?.testFilter?.range
      ? undefined
      : (originalEval.runtimeOptions?.filterRange ??
        originalEval.config.evaluateOptions?.filterRange),
    showProgressBar: !cmdObj.verbose, // Show progress bar unless verbose mode
  };

  try {
    // Run the retry evaluation - this will only run ERROR test cases due to retry mode
    const retriedEval = await evaluate(testSuite, originalEval, evaluateOptions);
    const jsonlOutputPaths = getJsonlOutputPaths(originalEval.config.outputPath);

    if (retriedEval.resultPersistenceFailed) {
      await restoreJsonlOutputsAfterPersistenceFailure(jsonlOutputPaths, retriedEval);
      throw new Error('Retry results failed to persist. Existing ERROR rows were preserved.');
    }

    let errorRowsDeleted = false;
    try {
      await deleteErrorResults(errorResultIds);
      errorRowsDeleted = true;
      await recalculatePromptMetrics(retriedEval);
    } catch (cleanupError) {
      // Cleanup failure is non-fatal - retry itself succeeded
      logger.warn('Post-retry cleanup had issues. Retry results are saved.', {
        error: cleanupError,
      });
    }

    if (errorRowsDeleted && jsonlOutputPaths.length > 0) {
      try {
        await writeMultipleOutputs(jsonlOutputPaths, retriedEval, null);
      } catch (outputError) {
        logger.warn('Retry results were saved, but rewriting JSONL output failed.', {
          error: outputError,
          outputPaths: jsonlOutputPaths,
        });
      }
    }

    // Cloud sync: Determine if we should share results (same precedence as eval command)
    const wantsToShare = shouldShareResults({
      cliShare: cmdObj.share,
      configShare: commandLineOptions?.share,
      configSharing: config?.sharing,
    });

    const canShareEval = isSharingEnabled(retriedEval);
    const willShare = wantsToShare && canShareEval;

    logger.debug('Share decision', { wantsToShare, canShareEval, willShare });

    if (willShare) {
      try {
        const shareUrl = await createShareableUrl(retriedEval, { silent: false });
        if (shareUrl) {
          logger.info(
            `${chalk.dim('>>>')} ${chalk.green('View results:')} ${chalk.cyan(shareUrl)}`,
          );
        } else {
          logger.warn(
            `Cloud sync failed. Run ${chalk.cyan(`promptfoo share ${evalId}`)} to retry manually.`,
          );
        }
      } catch (shareError) {
        // Share failure is non-fatal - retry itself succeeded
        logger.debug('Cloud sync error', { error: shareError });
        logger.warn(
          `Cloud sync failed. Run ${chalk.cyan(`promptfoo share ${evalId}`)} to retry manually.`,
        );
      }
    }

    return retriedEval;
  } finally {
    // Always clear the state flags to prevent stale state
    cliState.resume = false;
    cliState.retryMode = false;
    delete cliState._retryErrorResultIds;
    cliState.maxConcurrency = undefined;
  }
}

function getMatrixReplayOptions(
  originalEval: Eval,
  cmdObj: RetryCommandOptions,
  resolvedBasePath: string,
): Pick<
  InternalEvaluateOptions,
  'expectedMatrixValuesFingerprint' | 'matrixValuesFingerprintError' | 'varValuesBasePath'
> {
  const expectedFingerprint = originalEval.runtimeOptions?.matrixValuesFingerprint;
  const varValuesBasePath = cmdObj.config
    ? resolvedBasePath
    : originalEval.runtimeOptions?.configBasePath || resolvedBasePath;
  return {
    expectedMatrixValuesFingerprint: expectedFingerprint ?? null,
    ...(expectedFingerprint === undefined
      ? {}
      : {
          matrixValuesFingerprintError: `The $values files used by evaluation ${originalEval.id} have changed. Restore the original files before retrying this evaluation. Existing ERROR results were preserved.`,
        }),
    varValuesBasePath: varValuesBasePath || process.cwd(),
  };
}
