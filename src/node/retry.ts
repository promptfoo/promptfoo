import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import chalk from 'chalk';
import { and, eq, inArray } from 'drizzle-orm';
import cliState from '../cliState';
import { getDb } from '../database/index';
import { evalResultsTable } from '../database/tables';
import { evaluate } from '../evaluator';
import { hasTestsInRange } from '../evaluator/engine';
import logger from '../logger';
import Eval from '../models/eval';
import { notifyEvaluationChanged } from '../models/evalMutation';
import { createShareableUrl, isSharingEnabled } from '../share';
import { ResultFailureReason } from '../types/index';
import { ConfigResolutionError, resolveConfigs } from '../util/config/load';
import {
  filterProviders,
  getPersistedProviderFilterOptions,
  getProviderFilterRegexError,
} from '../util/eval/filterProviders';
import { createDefaultPromptMetrics, updatePromptResultCounts } from '../util/eval/promptMetrics';
import { accumulateNamedMetric } from '../util/namedMetrics';
import { writeMultipleOutputs } from '../util/output';
import { getJsonlOutputPaths } from '../util/outputFormats';
import { shouldShareResults } from '../util/sharing';
import { accumulateGradingTokenUsage, accumulateResponseTokenUsage } from '../util/tokenUsageUtils';

import type { PromptMetrics, UnifiedConfig } from '../types/index';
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

function normalizeRetryLayout(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new Error('Retry layout is not safely comparable');
  }
  const isArray = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!isArray && prototype !== Object.prototype && prototype !== null) {
    throw new Error('Retry layout is not plain data');
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (
      typeof key === 'symbol' ||
      !('value' in descriptor) ||
      (!descriptor.enumerable && !(isArray && key === 'length'))
    ) {
      throw new Error('Retry layout is not plain data');
    }
  }
  ancestors.add(value);
  try {
    return isArray
      ? value.map((item) => normalizeRetryLayout(item, ancestors))
      : Object.fromEntries(
          Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .map(([key, item]) => [key, normalizeRetryLayout(item, ancestors)]),
        );
  } finally {
    ancestors.delete(value);
  }
}

function normalizeRetryDefaultTest(
  value: unknown,
  metadata: unknown,
  fromSavedEval: boolean,
): unknown {
  const normalized = normalizeRetryLayout(value === undefined ? {} : value);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    return normalized;
  }
  // With no authored default metadata, resolveConfigs passes the top-level metadata to tests.
  // doEval adds generationAccounting to the saved config after resolving those tests.
  const inherited = normalizeRetryLayout(metadata ?? {});
  if (fromSavedEval && inherited && typeof inherited === 'object') {
    Reflect.deleteProperty(inherited, 'generationAccounting');
  }
  // Explicit config loading fills these fields; auto-discovery may leave them absent.
  return { vars: {}, assert: [], options: {}, metadata: inherited, ...normalized };
}

function hasRelativeFileReference(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.startsWith('file://') && !path.isAbsolute(value.slice(7));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasRelativeFileReference);
  }
  return false;
}

function assertRetryLayoutMatched(
  originalEval: Eval,
  config: Partial<UnifiedConfig>,
  filterRange: string | undefined,
): void {
  const savedRange = originalEval.runtimeOptions?.filterRange;
  const layout = (
    config: Partial<UnifiedConfig>,
    range: string | undefined,
    fromSavedEval: boolean,
  ) =>
    normalizeRetryLayout({
      tests: config.tests,
      scenarios: config.scenarios,
      defaultTest: normalizeRetryDefaultTest(config.defaultTest, config.metadata, fromSavedEval),
      filterRange: range,
    });
  let matches = false;
  try {
    const original = layout(
      originalEval.config,
      typeof savedRange === 'string'
        ? savedRange
        : originalEval.config.evaluateOptions?.filterRange,
      true,
    );
    const override = layout(config, filterRange, false);
    const usesRelativeFiles =
      hasRelativeFileReference(original) || hasRelativeFileReference(override);
    const originalBase = originalEval.config.basePath;
    const overrideBase = config.basePath;
    matches =
      isDeepStrictEqual(original, override) &&
      (!usesRelativeFiles ||
        (typeof originalBase === 'string' &&
          typeof overrideBase === 'string' &&
          path.isAbsolute(originalBase) &&
          path.isAbsolute(overrideBase) &&
          path.resolve(originalBase) === path.resolve(overrideBase)));
  } catch {
    // Functions, accessors, cycles, and other non-JSON layouts cannot establish index identity.
  }
  if (!matches) {
    throw new ConfigResolutionError(
      'The override config changes or cannot preserve the saved test layout. ' +
        'Existing ERROR results were preserved. Retry without --config to use the saved selection, ' +
        'or start a new evaluation for the changed selection.',
    );
  }
}

async function resolveRetryConfigs(
  originalEval: Eval,
  cmdObj: RetryCommandOptions,
): Promise<Awaited<ReturnType<typeof resolveConfigs>> & { filterRange?: string }> {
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

  const configs = cmdObj.config
    ? await resolveConfigs({ config: [cmdObj.config], ...providerFilterOptions }, {}, 'Evaluation')
    : await resolveConfigs(providerFilterOptions, originalEval.config);
  // Saved tests are already selected; only their remaining global range needs replaying.
  const savedRange = originalEval.runtimeOptions?.filterRange;
  const configured = configs.commandLineOptions;
  let filterRange = cmdObj.config
    ? (configured?.filterRange ?? configs.config.evaluateOptions?.filterRange)
    : typeof savedRange === 'string'
      ? savedRange
      : originalEval.config.evaluateOptions?.filterRange;

  if (
    cmdObj.config &&
    (configured?.filterFirstN !== undefined || configured?.filterPattern !== undefined)
  ) {
    if (configured.filterSample !== undefined && configured.filterSampleSeed === undefined) {
      throw new ConfigResolutionError(
        'Cannot retry a configured sample without a seed from an override config. ' +
          'Existing ERROR results were preserved. Retry without --config to use the saved test order.',
      );
    }
    // doEval imports retry helpers, so load its shared filter only after module initialization.
    const { applyTestFilters } = await import('./doEval');
    const consumedTopLevelRange = await applyTestFilters(configs.testSuite, configs.config, {
      firstN: configured.filterFirstN,
      pattern: configured.filterPattern,
      range: filterRange,
      sample: configured.filterSample,
      sampleSeed: configured.filterSampleSeed,
    });
    if (consumedTopLevelRange) {
      filterRange = undefined;
    }
    if (!hasTestsInRange(configs.testSuite, filterRange)) {
      throw new ConfigResolutionError(
        'The override config selected no tests to retry. Existing ERROR results were preserved. ' +
          'Retry without --config to use the saved test selection.',
      );
    }
  }
  if (cmdObj.config) {
    assertRetryLayoutMatched(originalEval, configs.config, filterRange);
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
  return { ...configs, filterRange };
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
  const db = await getDb();

  const errorResults = await db
    .select({ id: evalResultsTable.id })
    .from(evalResultsTable)
    .where(
      and(
        eq(evalResultsTable.evalId, evalId),
        eq(evalResultsTable.failureReason, ResultFailureReason.ERROR),
      ),
    )
    .all();

  return errorResults.map((r) => r.id);
}

/** Find captured ERROR rows whose index pair has another persisted result. */
export async function getReplacedErrorResultIds(
  evalRecord: Eval,
  errorResultIds: string[],
): Promise<string[]> {
  if (errorResultIds.length === 0 || evalRecord.resultPersistenceFailed) {
    return [];
  }
  const originalIds = new Set(errorResultIds);
  const originalPairs = new Map<string, string>();
  const replacementPairs = new Set<string>();
  const db = await getDb();
  // Read only identities; response and test payloads can be large for long evaluations.
  const rows = await db
    .select({
      id: evalResultsTable.id,
      testIdx: evalResultsTable.testIdx,
      promptIdx: evalResultsTable.promptIdx,
      failureReason: evalResultsTable.failureReason,
    })
    .from(evalResultsTable)
    .where(eq(evalResultsTable.evalId, evalRecord.id))
    .all();
  for (const row of rows) {
    const pair = row.testIdx + ':' + row.promptIdx;
    if (originalIds.has(row.id)) {
      if (row.failureReason === ResultFailureReason.ERROR) {
        originalPairs.set(row.id, pair);
      }
    } else {
      replacementPairs.add(pair);
    }
  }
  return errorResultIds.filter((id) => {
    const pair = originalPairs.get(id);
    return pair !== undefined && replacementPairs.has(pair);
  });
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

/**
 * Main retry function
 */
export async function retryCommand(evalId: string, cmdObj: RetryCommandOptions) {
  logger.info(`🔄 Retrying failed tests for evaluation: ${chalk.cyan(evalId)}`);

  // Load the original evaluation
  const originalEval = await Eval.findById(evalId);
  if (!originalEval) {
    throw new Error(`Evaluation with ID ${evalId} not found`);
  }

  // Get all ERROR result IDs - capture these BEFORE retry so we know what to delete on success
  const errorResultIds = await getErrorResultIds(evalId);
  if (errorResultIds.length === 0) {
    logger.info('✅ No ERROR results found in this evaluation');
    return originalEval;
  }

  logger.info(`Found ${errorResultIds.length} ERROR results to retry`);

  // Load configuration - from provided config file or from original evaluation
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
    testSuite,
    commandLineOptions,
    config,
    filterRange,
  }: Awaited<ReturnType<typeof resolveRetryConfigs>>,
) {
  const evalId = originalEval.id;

  // CRITICAL: We do NOT delete ERROR results here anymore!
  // Previously (before this fix), deletion happened before evaluate(), which caused data loss:
  // - If retry failed (network error, API timeout, etc.), the ERROR results were already gone
  // - User could not re-retry because the original ERROR results were permanently deleted
  // Now we delete AFTER successful retry, so if retry fails, ERROR results are preserved
  // and the user can simply run the retry command again.

  logger.info(
    `🔄 Running evaluation with resume mode to retry ${errorResultIds.length} test cases...`,
  );

  // Enable resume mode so only the missing results will be evaluated
  // Enable retry mode so getCompletedIndexPairs excludes ERROR results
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
    showProgressBar: !cmdObj.verbose, // Show progress bar unless verbose mode
    ...(filterRange === undefined ? {} : { filterRange }),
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
      await deleteErrorResults(await getReplacedErrorResultIds(retriedEval, errorResultIds));
      errorRowsDeleted = true;
      await recalculatePromptMetrics(retriedEval);
    } catch (cleanupError) {
      // Cleanup failure is non-fatal - retry itself succeeded
      logger.warn('Post-retry cleanup had issues. Retry results are saved.', {
        error: cleanupError,
      });
    }

    if (errorRowsDeleted) {
      if (jsonlOutputPaths.length > 0) {
        try {
          await writeMultipleOutputs(jsonlOutputPaths, retriedEval, null);
        } catch (outputError) {
          logger.warn(
            'Retry succeeded and the database is up to date, but rewriting JSONL output failed.',
            {
              error: outputError,
              outputPaths: jsonlOutputPaths,
            },
          );
        }
      }
    }

    logger.info(`✅ Retry completed for evaluation: ${chalk.cyan(evalId)}`);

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
