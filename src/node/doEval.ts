import fs from 'fs/promises';
import * as path from 'path';

import chalk from 'chalk';
import chokidar from 'chokidar';
import dedent from 'dedent';
import ora from 'ora';
import { z } from 'zod';
import { disableCache } from '../cache';
import cliState from '../cliState';
import { DEFAULT_MAX_CONCURRENCY } from '../constants';
import { getEnvBool, getEnvFloat, getEnvInt, isCI } from '../envars';
import { clearCjsModuleCache } from '../esm';
import { evaluate, PromptSuggestionsRejectedError } from '../evaluator';
import { EvalRunError } from '../evaluator/errors';
import {
  checkEmailStatusAndMaybeExit,
  EmailValidationError,
  getAuthor,
  promptForEmailUnverified,
} from '../globalConfig/accounts';
import { cloudConfig } from '../globalConfig/cloud';
import logger, { getLogLevel } from '../logger';
import { runDbMigrations } from '../migrate';
import Eval from '../models/eval';
import { providerRegistry } from '../providers/providerRegistry';
import { neverGenerateRemote } from '../redteam/remoteGeneration';
import { createShareableUrl, isSharingEnabled } from '../share';
import { generateTable } from '../table';
import telemetry from '../telemetry';
import { flushOtel, shutdownOtel } from '../tracing/otelSdk';
import { EMAIL_OK_STATUS } from '../types/email';
import { isCliEventSource } from '../types/eventSource';
import { CommandLineOptionsSchema, MAX_SUGGESTIONS_COUNT, TestSuiteSchema } from '../types/index';
import { checkCloudPermissions, getEvalConfigFromCloud, getOrgContext } from '../util/cloud';
import { loadDefaultConfig } from '../util/config/default';
import { DEFAULT_CONFIG_EXTENSIONS } from '../util/config/extensions';
import {
  ConfigResolutionError,
  logConfigResolutionError,
  renderConfigEnvTemplates,
  resolveConfigs,
} from '../util/config/load';
import {
  filterProviders,
  getPersistedProviderFilterOptions,
  getProviderFilterRegexError,
} from '../util/eval/filterProviders';
import { filterTests, restoreTestPattern } from '../util/eval/filterTests';
import { InvalidResultsFileError } from '../util/eval/filterTestsUtil';
import { warnIfRedteamConfigHasNoTests } from '../util/eval/redteamWarning';
import { generateEvalSummary } from '../util/eval/summary';
import {
  getJsonlOutputPaths,
  printBorder,
  setupEnv,
  warnOnDegradedJsonlRecovery,
  writeMultipleOutputs,
} from '../util/index';
import { promptfooCommand } from '../util/promptfooCommand';
import { checkProviderApiKeys } from '../util/provider';
import { shouldShareResults } from '../util/sharing';
import { resolveTestsWatchPaths } from '../util/testCaseReader';
import { TokenUsageTracker } from '../util/tokenUsage';
import { isUuid } from '../util/uuid';
import { createEvalBar, lockedThresholdPercent, verifyEvalLock, writeEvalLock } from './evalLock';
import { deleteErrorResults, getErrorResultIds, recalculatePromptMetrics } from './retry';
import { notCloudEnabledShareInstructions } from './shareInstructions';
import type { FSWatcher } from 'chokidar';
import type { Command } from 'commander';

import type {
  CommandLineOptions,
  EnvOverrides,
  EvalRuntimeOptions,
  TestSuite,
  UnifiedConfig,
} from '../types/index';
import type { InternalEvaluateOptions } from '../types/internal';
import type { FilterOptions } from '../util/eval/filterTests';
import type { EvalLockFile } from './evalLock';

export const EvalCommandSchema = CommandLineOptionsSchema.extend({
  help: z.boolean().optional(),
  interactiveProviders: z.boolean().optional(),
  remote: z.boolean().optional(),
  noShare: z.boolean().optional(),
  retryErrors: z.boolean().optional(),
  // CLI alias preserved for the existing --suggest-prompts <n> flag; canonical key is suggestionsCount.
  suggestPrompts: z.coerce.number().int().positive().max(MAX_SUGGESTIONS_COUNT).optional(),
  extension: z.array(z.string()).optional(),
  lock: z.string().optional(),
  verify: z.string().optional(),
  // Allow --resume or --resume <id>
  resume: z.union([z.string(), z.boolean()]).optional(),
}).partial();

export type EvalCommandOptions = z.infer<typeof EvalCommandSchema>;

export function getFailedTestExitCode(): number {
  const code = getEnvInt('PROMPTFOO_FAILED_TEST_EXIT_CODE', 100);
  return Number.isSafeInteger(code) ? code : 100;
}

function runtimeTagsForEval(
  cmdObj: Partial<CommandLineOptions & Command>,
  commandLineOptions: Record<string, any> | undefined,
): Record<string, string> | undefined {
  const tags = {
    ...(commandLineOptions?.tags || {}),
    ...(cmdObj.tags || {}),
  };

  return Object.keys(tags).length > 0 ? tags : undefined;
}

async function resolveReplayConfigs(
  evalRecord: Eval,
  action: 'resuming' | 'retrying errors for',
): Promise<Awaited<ReturnType<typeof resolveConfigs>>> {
  const providerFilterOptions = getPersistedProviderFilterOptions(
    evalRecord.runtimeOptions?.providerFilter,
  );
  const providerFilter = providerFilterOptions.filterProviders;

  // Validate the stored pattern up front so a regex failure is attributed to the filter,
  // while unrelated resolution errors (missing prompt files, provider load failures)
  // propagate unchanged with their original class and stack.
  const regexError = providerFilter ? getProviderFilterRegexError(providerFilter) : undefined;
  if (providerFilter && regexError) {
    throw new ConfigResolutionError(
      `Could not apply stored provider filter "${providerFilter}" while ${action} evaluation ${evalRecord.id}: ${regexError}. The evaluation was not changed.`,
    );
  }

  let replayConfig = evalRecord.config;
  if (replayConfig.tracing?.provider) {
    const renderedReplayConfig = renderConfigEnvTemplates(replayConfig);
    replayConfig = {
      ...replayConfig,
      ...(renderedReplayConfig.env && { env: renderedReplayConfig.env }),
      tracing: renderedReplayConfig.tracing,
    };
  }

  const configs = await resolveConfigs(providerFilterOptions, replayConfig);
  await restoreTestPattern(configs.testSuite, evalRecord.runtimeOptions?.filterPattern);
  // The original run filtered twice: raw configs in resolveConfigs, then instantiated
  // providers by live id()/label below in doEval. Replay both stages so the resumed
  // provider set matches the original even when an instantiated id or label diverges
  // from its raw config reference.
  configs.testSuite.providers = filterProviders(configs.testSuite.providers, providerFilter);
  return configs;
}

// Compatibility export for existing source consumers.
export { EvalRunError } from '../evaluator/errors';

function failEvalRun(
  message: string,
  isCliInvocation: boolean,
  options: { logForCli?: () => void; cliFallback?: Eval; exitCode?: number } = {},
): Eval {
  const exitCode = options.exitCode ?? 1;
  if (isCliInvocation) {
    (options.logForCli ?? (() => logger.error(chalk.red(message))))();
    process.exitCode =
      Number.isInteger(exitCode) && exitCode >= 1 && exitCode <= 255 ? exitCode : 1;
    // Preserve a real Eval (e.g. a just-completed run flagged for a follow-up
    // failure like watch-mode setup) so downstream summaries don't misreport.
    return options.cliFallback ?? new Eval({}, { persisted: false });
  }

  throw new EvalRunError(message, exitCode);
}

function handleRecoverableWatchError(error: unknown): boolean {
  if (error instanceof ConfigResolutionError) {
    logConfigResolutionError(error);
    return true;
  }
  if (error instanceof EmailValidationError) {
    // Account helpers already render these user-facing failures.
    return true;
  }
  if (error instanceof EvalRunError || error instanceof PromptSuggestionsRejectedError) {
    logger.error(error.message);
    return true;
  }
  return false;
}

/**
 * Keep the CLI alive for as long as watch mode is watching.
 *
 * `main()` resolves as soon as the eval command's action handler returns, and its
 * `finally` then runs `shutdownGracefully()`, which closes the database and the HTTP
 * dispatcher and calls `process.exit()` 100ms later. Returning while a watcher is still
 * running therefore tore down everything a re-run needs and killed the process before
 * chokidar could report a single change. Long-running commands avoid this by not
 * resolving until they are done -- `startServer()` does exactly this -- so watch mode
 * does the same and settles only once the watcher is closed.
 *
 * Signal handlers are removed as soon as one fires, so a second Ctrl-C falls back to
 * Node's default behaviour and terminates immediately.
 */
function watchUntilTerminated(watcher: FSWatcher): Promise<void> {
  const signals = ['SIGINT', 'SIGTERM'] as const;
  return new Promise<void>((resolve) => {
    const onSignal = () => {
      for (const signal of signals) {
        process.removeListener(signal, onSignal);
      }
      logger.info('Stopping watch mode...');
      // Settle regardless: a watcher that fails to close must not wedge the CLI.
      watcher
        .close()
        .catch((error) =>
          logger.warn(
            `Error closing file watcher: ${error instanceof Error ? error.message : error}`,
          ),
        )
        .finally(resolve);
    };

    for (const signal of signals) {
      process.on(signal, onSignal);
    }
  });
}

/** How long a CLI eval waits for provider and tracing cleanup after SIGTERM before it ends. */
export const SIGTERM_CLEANUP_TIMEOUT_MS = 3_000;

async function cleanupOnSigterm(): Promise<void> {
  // Flush buffered spans first, then keep tracing open for calls that settle during the drain.
  await flushOtel();
  try {
    await providerRegistry.shutdownForProcess();
  } catch (error) {
    logger.debug('Provider cleanup failed during SIGTERM', { error });
  }
  await shutdownOtel();
}

/** CLI evals own process termination. Library hosts keep their own SIGTERM policy. */
export function terminateOnSigterm(): () => void {
  const onSigterm = async () => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SIGTERM_CLEANUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([cleanupOnSigterm(), timeout]);
    } finally {
      clearTimeout(timer);
      process.removeAllListeners('SIGTERM');
      process.kill(process.pid, 'SIGTERM');
    }
  };
  process.once('SIGTERM', onSigterm);
  return () => process.removeListener('SIGTERM', onSigterm);
}

function resolveSuggestionOptions(
  cmdObj: Partial<CommandLineOptions & Command>,
  commandLineOptions: Record<string, any> | undefined,
  evaluateOptions: InternalEvaluateOptions,
): Pick<InternalEvaluateOptions, 'generateSuggestions' | 'suggestionsCount'> {
  const { suggestPrompts } = cmdObj as EvalCommandOptions;

  // --suggest-prompts is itself an enable signal — passing a count opts in even
  // if some other source explicitly set generateSuggestions=false.
  if (suggestPrompts !== undefined) {
    return { generateSuggestions: true, suggestionsCount: suggestPrompts };
  }

  const explicitGenerate =
    cmdObj.generateSuggestions ??
    commandLineOptions?.generateSuggestions ??
    evaluateOptions.generateSuggestions;

  if (explicitGenerate !== true) {
    // Return explicit false so Object.assign clears any truthy default already on options.
    return explicitGenerate === false ? { generateSuggestions: false } : {};
  }

  // Read cmdObj.suggestionsCount too: doEval is exported and non-Commander
  // callers may pass the canonical key directly instead of the suggestPrompts CLI alias.
  const suggestionsCount =
    cmdObj.suggestionsCount ??
    commandLineOptions?.suggestionsCount ??
    evaluateOptions.suggestionsCount;
  return suggestionsCount === undefined
    ? { generateSuggestions: true }
    : { generateSuggestions: true, suggestionsCount };
}

export function showRedteamProviderLabelMissingWarning(testSuite: TestSuite) {
  const hasProviderWithoutLabel = testSuite.providers.some((p) => !p.label);
  if (hasProviderWithoutLabel) {
    logger.warn(
      dedent`
      ${chalk.bold.yellow('Warning')}: Your target (provider) does not have a label specified.

      Labels are used to uniquely identify redteam targets. Please set a meaningful and unique label (e.g., 'helpdesk-search-agent') for your targets/providers in your redteam config.

      Provider ID will be used as a fallback if no label is specified.
      `,
    );
  }
}

export async function doEval(
  cmdObj: Partial<CommandLineOptions & Command>,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
  evaluateOptions: InternalEvaluateOptions,
  useEnvironmentDelay = false,
): Promise<Eval> {
  const envFileOverrides = isCliEventSource(evaluateOptions) ? undefined : {};
  setupEnv(cmdObj.envPath, { processEnv: envFileOverrides });
  return cliState.withEnvFileOverrides(envFileOverrides, () =>
    doEvalWithEnv(
      cmdObj,
      defaultConfig,
      defaultConfigPath,
      evaluateOptions,
      envFileOverrides,
      useEnvironmentDelay,
    ),
  );
}

async function doEvalWithEnv(
  cmdObj: Partial<CommandLineOptions & Command>,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
  evaluateOptions: InternalEvaluateOptions,
  envFileOverrides: EnvOverrides | undefined,
  useEnvironmentDelay: boolean,
): Promise<Eval> {
  const isCliInvocation = isCliEventSource(evaluateOptions);
  const inputCommand = cmdObj;
  const initialEnvFileOverrides = envFileOverrides && { ...envFileOverrides };
  const { lock: evalLockPath, verify: verifyLockPath } = cmdObj as EvalCommandOptions;

  if (evalLockPath && verifyLockPath) {
    return failEvalRun('--lock and --verify cannot be used together', isCliInvocation);
  }
  if ((evalLockPath || verifyLockPath) && cmdObj.watch) {
    return failEvalRun('--lock and --verify cannot be used with --watch', isCliInvocation);
  }
  if (
    (evalLockPath || verifyLockPath) &&
    ((cmdObj as EvalCommandOptions).resume || cmdObj.retryErrors)
  ) {
    return failEvalRun(
      '--lock and --verify cannot be used with --resume or --retry-errors',
      isCliInvocation,
    );
  }

  const configArgs = Array.isArray(cmdObj.config)
    ? cmdObj.config
    : typeof cmdObj.config === 'string'
      ? [cmdObj.config]
      : [];
  const uuidConfigArgs = configArgs.filter((configArg) => isUuid(configArg));

  if (configArgs.length > 1 && uuidConfigArgs.length > 0) {
    throw new Error(
      'Cloud config UUID mode supports exactly one -c value. Use: promptfoo eval -c <cloud-config-uuid>',
    );
  }

  if (configArgs.length === 1 && uuidConfigArgs.length === 1) {
    const cloudConfigId = uuidConfigArgs[0];
    if (cmdObj.watch) {
      throw new Error(
        '--watch is not supported when using a cloud config UUID with -c. Use a local config file path for watch mode.',
      );
    }

    try {
      defaultConfig = await getEvalConfigFromCloud(cloudConfigId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to load cloud eval config "${cloudConfigId}". ${reason}. Cloud UUID inputs do not fall back to local file paths. Check authentication and that the UUID exists.`,
      );
    }

    cmdObj.config = undefined;
    defaultConfigPath = undefined;
  }

  // Set once watch mode starts watching; awaited before doEval returns so the CLI does
  // not shut down underneath the watcher.
  let watchTermination: Promise<void> | undefined;

  const runEvaluationWithEnv = async (
    runEnv: EnvOverrides,
    envFileOverrides: EnvOverrides | undefined,
    cmdObj: Partial<CommandLineOptions & Command>,
    defaultConfig: Partial<UnifiedConfig>,
    evaluateOptions: InternalEvaluateOptions,
    initialization?: boolean,
  ) => {
    const startTime = Date.now();
    let config: Partial<UnifiedConfig>;
    let testSuite: TestSuite;
    let _basePath: string | undefined;
    let commandLineOptions: Record<string, any> | undefined;
    let testSources: Awaited<ReturnType<typeof resolveConfigs>>['testSources'];
    let activeEvalLock: EvalLockFile | undefined;
    let lockIntegrity: InternalEvaluateOptions['lockIntegrity'];
    telemetry.record('command_used', {
      name: 'eval - started',
      watch: Boolean(cmdObj.watch),
      // Only set when redteam is enabled for sure, because we don't know if config is loaded yet
      ...(Boolean(defaultConfig.redteam) && { isRedteam: true }),
    });

    if (cmdObj.write) {
      await runDbMigrations();
    }

    // Reload default config - because it may have changed.
    if (defaultConfigPath) {
      const configDir = path.dirname(defaultConfigPath);
      const configName = path.basename(defaultConfigPath, path.extname(defaultConfigPath));
      const { defaultConfig: newDefaultConfig } = await loadDefaultConfig(configDir, configName);
      defaultConfig = newDefaultConfig;
    }

    if (cmdObj.config !== undefined) {
      // Normalize to an array up front (Commander's variadic --config already yields one) so
      // the directory resolution below — and the array operations on cmdObj.config later in
      // this function — stay safe regardless of the caller's input shape.
      const configPaths: string[] = Array.isArray(cmdObj.config) ? cmdObj.config : [cmdObj.config];
      // Rebuild the list in iteration order: combineConfigs() applies configs in array order
      // (later entries override earlier ones), so a directory entry must resolve in place
      // rather than be appended (e.g. `--config base.yaml dir/ override.yaml`).
      const resolvedConfigPaths: string[] = [];
      const configlessDirs: string[] = [];
      const noConfigHint = `Looked for promptfooconfig.{${DEFAULT_CONFIG_EXTENSIONS.join(',')}}. Run "${promptfooCommand('init')}" or pass --config path/to/promptfooconfig.yaml.`;
      for (const configPath of configPaths) {
        const configStats = await fs.stat(configPath).catch(() => undefined);
        if (!configStats?.isDirectory()) {
          resolvedConfigPaths.push(configPath);
          continue;
        }
        const { defaultConfig: dirConfig, defaultConfigPath: newConfigPath } =
          await loadDefaultConfig(configPath);
        if (newConfigPath) {
          resolvedConfigPaths.push(newConfigPath);
          defaultConfig = { ...defaultConfig, ...dirConfig };
        } else {
          // Drop the directory from the list: leaving it in would surface later as a
          // confusing "Unsupported configuration file format" error from readConfig().
          configlessDirs.push(configPath);
          logger.warn(`No configuration file found in directory: ${configPath}. ${noConfigHint}`);
        }
      }

      if (configlessDirs.length > 0 && resolvedConfigPaths.length === 0) {
        return failEvalRun(
          `No configuration file found in ${configlessDirs.join(', ')}. ${noConfigHint}`,
          isCliInvocation,
        );
      }
      cmdObj.config = resolvedConfigPaths;
      if (initialization) {
        inputCommand.config = resolvedConfigPaths;
      }
    }

    // Check for conflicting options
    const resumeRaw = (cmdObj as any).resume as string | boolean | undefined;
    const retryErrors = cmdObj.retryErrors;

    if (resumeRaw && retryErrors) {
      return failEvalRun(
        'Cannot use --resume and --retry-errors together. Please use one or the other.',
        isCliInvocation,
      );
    }

    const hasRuntimeTags = Boolean(cmdObj.tags && Object.keys(cmdObj.tags).length > 0);
    if (resumeRaw && hasRuntimeTags) {
      return failEvalRun(
        'Cannot use --tag with --resume. Resumed evaluations keep their original tags.',
        isCliInvocation,
      );
    }
    if (retryErrors && hasRuntimeTags) {
      return failEvalRun(
        'Cannot use --tag with --retry-errors. Retried evaluations keep their original tags.',
        isCliInvocation,
      );
    }

    // If resuming, load config from existing eval and avoid CLI filters that could change indices
    let resumeEval: Eval | undefined;
    let retryErrorResultIds: string[] | undefined;
    const resumeId =
      resumeRaw === true || resumeRaw === undefined ? 'latest' : (resumeRaw as string);
    if (resumeRaw) {
      // Check if --no-write is set with --resume
      if (cmdObj.write === false) {
        return failEvalRun(
          'Cannot use --resume with --no-write. Resume functionality requires database persistence.',
          isCliInvocation,
        );
      }
      resumeEval = resumeId === 'latest' ? await Eval.latest() : await Eval.findById(resumeId);
      if (!resumeEval) {
        const message = `Could not find evaluation to resume: ${resumeId}`;
        return failEvalRun(message, isCliInvocation, {
          logForCli: () => logger.error(message),
        });
      }
      logger.info(chalk.cyan(`Resuming evaluation ${resumeEval.id}...`));
      // Use the saved config as our base to ensure identical test ordering
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
      } = await resolveReplayConfigs(resumeEval, 'resuming'));
    } else if (retryErrors) {
      // Check if --no-write is set with --retry-errors
      if (cmdObj.write === false) {
        return failEvalRun(
          'Cannot use --retry-errors with --no-write. Retry functionality requires database persistence.',
          isCliInvocation,
        );
      }

      logger.info('🔄 Retrying ERROR results from latest evaluation...');

      // Find the latest evaluation
      const latestEval = await Eval.latest();
      if (!latestEval) {
        const message = 'No previous evaluation found to retry errors from';
        return failEvalRun(message, isCliInvocation, {
          logForCli: () => logger.error(message),
        });
      }

      // Get all ERROR result IDs - capture BEFORE retry so we know what to delete on success
      retryErrorResultIds = await getErrorResultIds(latestEval.id);
      if (retryErrorResultIds.length === 0) {
        logger.info('✅ No ERROR results found in the latest evaluation');
        return latestEval;
      }

      logger.info(`Found ${retryErrorResultIds.length} ERROR results to retry`);

      // Keep each old error until its replacement is saved.
      logger.info(
        `🔄 Running evaluation with resume mode to retry ${retryErrorResultIds.length} test cases...`,
      );

      // Set up for resume mode
      resumeEval = latestEval;

      // Use the saved config as our base to ensure identical test ordering
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
      } = await resolveReplayConfigs(resumeEval, 'retrying errors for'));
    } else {
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
        testSources,
      } = await resolveConfigs(cmdObj, defaultConfig));
    }

    // Clean up the providers this run loaded once no evaluation is using them.
    await providerRegistry.cleanupWhenIdle(testSuite.providers, evaluateOptions.abortSignal);
    if (!resumeEval && isCliInvocation && cmdObj.write === undefined) {
      cmdObj.write = commandLineOptions?.write ?? true;
      if (cmdObj.write) {
        await runDbMigrations();
      }
    }
    // Fill the active scope in place; replacing runEnv would leave it empty.
    Object.assign(runEnv, testSuite.env);
    cliState.basePath = _basePath;
    if (commandLineOptions?.safeMode) {
      cliState.safeMode = true;
    }

    const describeReplayAction = (isRetryErrors: boolean | undefined) =>
      isRetryErrors ? 'retrying errors for' : 'resuming';

    const persistedProviderFilterOptions = resumeEval
      ? getPersistedProviderFilterOptions(resumeEval.runtimeOptions?.providerFilter)
      : {};
    const persistedProviderFilter = persistedProviderFilterOptions.filterProviders;
    const cliProviderFilter = cmdObj.filterProviders || cmdObj.filterTargets;
    if (resumeEval && cliProviderFilter && cliProviderFilter !== persistedProviderFilter) {
      logger.warn(
        `Ignoring --filter-providers/--filter-targets "${cliProviderFilter}": ${describeReplayAction(retryErrors)} evaluation ${resumeEval.id} with stored provider filter ${persistedProviderFilter ? `"${persistedProviderFilter}"` : '(none)'} to preserve test indices.`,
      );
    }
    if (resumeEval && persistedProviderFilter && testSuite.providers.length === 0) {
      return failEvalRun(
        `Stored provider filter "${persistedProviderFilter}" matched no providers while ${describeReplayAction(retryErrors)} evaluation ${resumeEval.id}. The evaluation was not changed.`,
        isCliInvocation,
      );
    }

    // Phase 2: Load environment from config files if not already set via CLI
    if ((!cmdObj.envPath || cmdObj.envPath.length === 0) && commandLineOptions?.envPath) {
      logger.debug(`Loading additional environment from config: ${commandLineOptions.envPath}`);
      setupEnv(commandLineOptions.envPath, { processEnv: envFileOverrides });
    }

    warnIfRedteamConfigHasNoTests(config, testSuite);

    // TODO(faizan): Crazy condition to see when we run the example redteam config.
    // Remove this once we have a better way to track this.
    if (
      config.redteam &&
      Array.isArray(config.providers) &&
      config.providers.length > 0 &&
      typeof config.providers[0] === 'object' &&
      config.providers[0].id === 'http'
    ) {
      const maybeUrl: unknown = (config.providers[0] as any)?.config?.url;
      if (typeof maybeUrl === 'string' && maybeUrl.includes('promptfoo.app')) {
        telemetry.record('feature_used', {
          feature: 'redteam_run_with_example',
        });
      }
    }

    // Ensure evaluateOptions from the config file are applied. Pin eventSource
    // to the caller's value — a config file must not be able to flip a library
    // run into CLI semantics (process.exitCode mutation, SIGINT handlers).
    if (config.evaluateOptions) {
      evaluateOptions = {
        ...evaluateOptions,
        ...config.evaluateOptions,
        eventSource: evaluateOptions.eventSource,
        generationEventId: evaluateOptions.generationEventId,
        generationTokenUsage: evaluateOptions.generationTokenUsage,
      };
    }

    // Resume and error retries must preserve the original expansion and cache settings.
    let repeat: number;
    let cache: boolean | undefined;
    let maxConcurrency: number;
    let delay: number;
    if (resumeEval) {
      const persisted = (resumeEval?.runtimeOptions ||
        config.evaluateOptions ||
        {}) as InternalEvaluateOptions;
      repeat =
        Number.isSafeInteger(persisted.repeat || 0) && (persisted.repeat as number) > 0
          ? (persisted.repeat as number)
          : 1;
      cache = persisted.cache ?? true;
      maxConcurrency = (persisted.maxConcurrency as number | undefined) ?? DEFAULT_MAX_CONCURRENCY;
      delay = (persisted.delay as number | undefined) ?? 0;
    } else {
      // Misc settings with proper CLI vs config priority
      // CLI values explicitly provided by user should override config, but defaults should not
      const iterations =
        cmdObj.repeat ?? commandLineOptions?.repeat ?? evaluateOptions.repeat ?? Number.NaN;
      repeat = Number.isSafeInteger(iterations) && iterations > 0 ? iterations : 1;
      cache = cmdObj.cache ?? commandLineOptions?.cache ?? evaluateOptions.cache ?? true;
      maxConcurrency =
        cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency ??
        DEFAULT_MAX_CONCURRENCY;
      // Read the CLI default after the selected config and env files are in scope.
      delay =
        cmdObj.delay ??
        commandLineOptions?.delay ??
        evaluateOptions.delay ??
        (useEnvironmentDelay ? getEnvInt('PROMPTFOO_DELAY_MS', 0) : 0);
    }

    if (cache === false) {
      logger.info('Cache is disabled.');
      disableCache();
    }

    // Propagate maxConcurrency to cliState for providers (e.g., Python worker pool)
    // Check if maxConcurrency was explicitly set (not using DEFAULT_MAX_CONCURRENCY)
    // For resume mode, include persisted value as "explicit", with fallback to config when
    // runtimeOptions are missing (e.g., older evals that didn't persist runtimeOptions)
    const explicitMaxConcurrency = resumeEval
      ? ((resumeEval?.runtimeOptions as InternalEvaluateOptions | undefined)?.maxConcurrency ??
        cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency)
      : (cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency);

    if (delay > 0) {
      maxConcurrency = 1;
      // Also limit Python workers to 1 when delay is set (no point having more workers than concurrency)
      cliState.maxConcurrency = 1;
      logger.info(
        `Running at concurrency=1 because ${delay}ms delay was requested between API calls`,
      );
    } else if (explicitMaxConcurrency !== undefined) {
      cliState.maxConcurrency = explicitMaxConcurrency;
    }

    const hasScenarios = Boolean(testSuite.scenarios?.length);
    const canSynthesizeImplicitDefaultTest = testSuite.scenarios === undefined;
    const explicitTestCountBeforeFiltering = testSuite.tests?.length;
    const resumeRuntimeOptions = resumeEval?.runtimeOptions as InternalEvaluateOptions | undefined;
    const persistedFilterRange =
      typeof resumeRuntimeOptions?.filterRange === 'string'
        ? resumeRuntimeOptions.filterRange
        : undefined;
    const resumeConfigFilterRange = commandLineOptions?.filterRange ?? evaluateOptions.filterRange;
    const resumeFilterRange = persistedFilterRange ?? resumeConfigFilterRange;
    if (resumeEval && cmdObj.filterRange && cmdObj.filterRange !== resumeFilterRange) {
      logger.warn(
        `Ignoring --filter-range ${cmdObj.filterRange}: resuming ${resumeEval.id} with stored range ${resumeFilterRange ?? '(none)'} to preserve test indices.`,
      );
    }
    const filterRange = resumeEval
      ? resumeFilterRange
      : (cmdObj.filterRange ?? commandLineOptions?.filterRange ?? evaluateOptions.filterRange);
    const filterFirstN = cmdObj.filterFirstN ?? commandLineOptions?.filterFirstN;
    const filterSample = cmdObj.filterSample ?? commandLineOptions?.filterSample;
    const filterSampleSeed = cmdObj.filterSampleSeed ?? commandLineOptions?.filterSampleSeed;
    if (
      (evalLockPath || verifyLockPath) &&
      filterSample !== undefined &&
      filterSampleSeed === undefined
    ) {
      return failEvalRun(
        'Evaluation locks require --filter-sample-seed when sampling tests',
        isCliInvocation,
      );
    }
    const hasActiveTestFilter =
      filterRange !== undefined ||
      cmdObj.filterFailing !== undefined ||
      cmdObj.filterFailingOnly !== undefined ||
      cmdObj.filterErrorsOnly !== undefined ||
      filterFirstN !== undefined ||
      cmdObj.filterMetadata !== undefined ||
      cmdObj.filterPattern !== undefined ||
      filterSample !== undefined;
    const shouldApplyFiltersToImplicitDefaultTest =
      hasActiveTestFilter && canSynthesizeImplicitDefaultTest && !testSuite.tests?.length;

    // Apply filtering only when not resuming, to preserve test indices
    if (!resumeEval) {
      if (shouldApplyFiltersToImplicitDefaultTest) {
        const defaultMetadata =
          typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest?.metadata : undefined;
        testSuite.tests = defaultMetadata ? [{ metadata: defaultMetadata }] : [{}];
      }
      const filterOptions: FilterOptions = {
        failing: cmdObj.filterFailing,
        failingOnly: cmdObj.filterFailingOnly,
        errorsOnly: cmdObj.filterErrorsOnly,
        firstN: filterFirstN,
        metadata: cmdObj.filterMetadata,
        pattern: cmdObj.filterPattern,
        range: hasScenarios ? undefined : filterRange,
        sample: filterSample,
        sampleSeed: filterSampleSeed,
      };
      testSuite.tests = await filterTests(testSuite, filterOptions);
      const shouldSuppressImplicitDefaultTest =
        testSuite.tests.length === 0 &&
        ((explicitTestCountBeforeFiltering ?? 0) > 0 || shouldApplyFiltersToImplicitDefaultTest);
      if (!hasScenarios && shouldSuppressImplicitDefaultTest) {
        testSuite.scenarios = [];
      }
    }

    if (
      !neverGenerateRemote() &&
      config.redteam &&
      config.redteam.plugins &&
      config.redteam.plugins.length > 0 &&
      testSuite.tests &&
      testSuite.tests.length > 0
    ) {
      let hasValidEmail = false;
      while (!hasValidEmail) {
        const { emailNeedsValidation } = await promptForEmailUnverified();
        const res = await checkEmailStatusAndMaybeExit({ validate: emailNeedsValidation });
        hasValidEmail = res === EMAIL_OK_STATUS;
      }
    }

    if (!resumeEval) {
      testSuite.providers = filterProviders(
        testSuite.providers,
        cmdObj.filterProviders || cmdObj.filterTargets,
      );
    }

    // Check for missing API keys after provider filtering
    const missingApiKeys = checkProviderApiKeys(testSuite.providers, { useDescriptions: true });

    if (missingApiKeys.size > 0) {
      const missingKeysMessage = `Missing required API keys: ${Array.from(missingApiKeys.entries())
        .map(([envVar, providerDescriptions]) => `${envVar} (${providerDescriptions.join(', ')})`)
        .join('; ')}`;
      return failEvalRun(missingKeysMessage, isCliInvocation, {
        logForCli: () => {
          for (const [envVar, providerDescriptions] of missingApiKeys) {
            logger.error(chalk.red(`  ✗ Missing ${envVar} (${providerDescriptions.join(', ')})`));
          }
          logger.error('');
          logger.error(`To fix, set the environment variable or use ${chalk.bold('--env-file')}:`);
          for (const envVar of missingApiKeys.keys()) {
            logger.error(`    export ${envVar}=your-api-key-here`);
          }
          logger.error('');
        },
      });
    }

    await checkCloudPermissions(config as UnifiedConfig);

    const providerFilter = resumeEval ? persistedProviderFilter : cliProviderFilter;

    // Strip orchestration keys from config-supplied options. Only the normalized
    // provider filter is persisted; saved-column restoration is set at the call site.
    const {
      providerFilter: _ignoredProviderFilter,
      restorePromptColumns: _ignoredRestorePromptColumns,
      ...safeEvaluateOptions
    } = evaluateOptions as InternalEvaluateOptions & { providerFilter?: unknown };
    const options: InternalEvaluateOptions = {
      ...safeEvaluateOptions,
      showProgressBar:
        getLogLevel() === 'debug'
          ? false
          : cmdObj.progressBar === undefined
            ? evaluateOptions.showProgressBar === undefined
              ? true
              : evaluateOptions.showProgressBar
            : cmdObj.progressBar !== false,
      repeat,
      delay: !Number.isNaN(delay) && delay > 0 ? delay : undefined,
      filterRange,
      maxConcurrency,
      cache,
    };

    if (!resumeEval && cmdObj.grader) {
      if (typeof testSuite.defaultTest === 'string') {
        testSuite.defaultTest = {};
      }
      testSuite.defaultTest = testSuite.defaultTest || {};
      testSuite.defaultTest.options = testSuite.defaultTest.options || {};
      testSuite.defaultTest.options.provider = cmdObj.grader;
      // Also update cliState.config so redteam providers can access the grader
      if (cliState.config) {
        // Normalize string shorthand to object
        if (typeof cliState.config.defaultTest === 'string') {
          cliState.config.defaultTest = {};
        }
        cliState.config.defaultTest = cliState.config.defaultTest || {};
        cliState.config.defaultTest.options = cliState.config.defaultTest.options || {};
        cliState.config.defaultTest.options.provider = testSuite.defaultTest.options.provider;
      }
    }
    if (!resumeEval && cmdObj.var) {
      if (typeof testSuite.defaultTest === 'string') {
        testSuite.defaultTest = {};
      }
      testSuite.defaultTest = testSuite.defaultTest || {};
      testSuite.defaultTest.vars = { ...testSuite.defaultTest.vars, ...cmdObj.var };

      // Resume resolves the test suite again from the saved config.
      const savedDefaultTest =
        typeof config.defaultTest === 'object' ? config.defaultTest : undefined;
      config.defaultTest = {
        ...savedDefaultTest,
        vars: { ...savedDefaultTest?.vars, ...cmdObj.var },
      };
    }
    const runtimeTags = resumeEval ? undefined : runtimeTagsForEval(cmdObj, commandLineOptions);
    if (runtimeTags) {
      // config.tags is the persisted sink (Eval.create reads it); cliState.config
      // is the same object reference, and nothing reads testSuite.tags.
      config.tags = { ...(config.tags || {}), ...runtimeTags };
    }
    if (!resumeEval) {
      Object.assign(options, resolveSuggestionOptions(cmdObj, commandLineOptions, options));
    }

    const testSuiteSchema = TestSuiteSchema.safeParse(testSuite);
    if (!testSuiteSchema.success) {
      logger.warn(
        chalk.yellow(dedent`
      TestSuite Schema Validation Error:

        ${z.prettifyError(testSuiteSchema.error)}

      Please review your promptfooconfig.yaml configuration.`),
      );
    }

    if (evalLockPath || verifyLockPath) {
      const lockExecution = {
        repeat,
        filterRange,
        disableTemplating: getEnvBool('PROMPTFOO_DISABLE_TEMPLATING'),
        disableVarExpansion: getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION'),
        shortCircuitTestFailures: getEnvBool('PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES'),
      };
      if (evaluateOptions.progressCallback) {
        return failEvalRun(
          'Evaluation locks do not support progress callbacks because callbacks can mutate live result metrics',
          isCliInvocation,
        );
      }

      const activeLockPath = path.resolve(process.cwd(), evalLockPath ?? verifyLockPath!);
      const configuredOutputPaths = (
        Array.isArray(config.outputPath) ? config.outputPath : [config.outputPath]
      ).filter((outputPath): outputPath is string => typeof outputPath === 'string');
      if (
        configuredOutputPaths.some(
          (outputPath) => path.resolve(process.cwd(), outputPath) === activeLockPath,
        )
      ) {
        return failEvalRun(
          `Evaluation lock path ${activeLockPath} cannot also be used as an eval output path`,
          isCliInvocation,
        );
      }

      if (evalLockPath) {
        const threshold = getEnvFloat('PROMPTFOO_PASS_RATE_THRESHOLD');
        if (threshold === undefined) {
          return failEvalRun(
            'Set PROMPTFOO_PASS_RATE_THRESHOLD explicitly when creating an evaluation lock',
            isCliInvocation,
          );
        }
        try {
          const bar = createEvalBar(testSuite, lockExecution);
          activeEvalLock = await writeEvalLock(evalLockPath, bar, threshold);
          lockIntegrity = {
            disableTemplating: lockExecution.disableTemplating,
            disableVarExpansion: lockExecution.disableVarExpansion,
            shortCircuitTestFailures: lockExecution.shortCircuitTestFailures,
          };
          logger.info(
            chalk.green(
              `Locked resolved eval bar at ${path.resolve(process.cwd(), evalLockPath)} (sha256 ${activeEvalLock.manifest.dataset.hash})`,
            ),
          );
        } catch (error) {
          return failEvalRun(
            error instanceof Error ? error.message : `Could not create evaluation lock: ${error}`,
            isCliInvocation,
          );
        }
      } else if (verifyLockPath) {
        try {
          const bar = createEvalBar(testSuite, lockExecution);
          activeEvalLock = await verifyEvalLock(verifyLockPath, bar);
          lockIntegrity = {
            disableTemplating: lockExecution.disableTemplating,
            disableVarExpansion: lockExecution.disableVarExpansion,
            shortCircuitTestFailures: lockExecution.shortCircuitTestFailures,
          };
          logger.info(
            chalk.green(
              `Verified eval bar against ${path.resolve(process.cwd(), verifyLockPath)} before running`,
            ),
          );
        } catch (error) {
          return failEvalRun(
            `TAMPERED: ${error instanceof Error ? error.message : error}`,
            isCliInvocation,
            { exitCode: 3 },
          );
        }
      }
      if (configuredOutputPaths.length > 0) {
        try {
          const lockFile = await fs.stat(activeLockPath, { bigint: true });
          for (const outputPath of configuredOutputPaths) {
            const outputFile = await fs.stat(outputPath, { bigint: true }).catch((error) => {
              if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                return undefined;
              }
              throw error;
            });
            if (outputFile?.dev === lockFile.dev && outputFile.ino === lockFile.ino) {
              return failEvalRun(
                `Evaluation lock path ${activeLockPath} cannot also be used as an eval output path`,
                isCliInvocation,
              );
            }
          }
        } catch (error) {
          return failEvalRun(
            `Could not check evaluation lock output paths: ${error}`,
            isCliInvocation,
          );
        }
      }
    }

    const runtimeOptions: EvalRuntimeOptions = {
      ...options,
      filterFirstN,
      filterPattern: cmdObj.filterPattern || undefined,
      ...(providerFilter ? { providerFilter } : {}),
      providerSelectorMode: 'runtime-first',
    };

    if (!resumeEval && config.metadata && 'generationAccounting' in config.metadata) {
      const { generationAccounting: _staleGenerationAccounting, ...metadata } = config.metadata;
      config = { ...config, metadata };
    }

    if (!resumeEval && evaluateOptions.generationTokenUsage) {
      config = {
        ...config,
        metadata: {
          ...(config.metadata ?? {}),
          generationAccounting: {
            id: evaluateOptions.generationEventId,
            tokenUsage: evaluateOptions.generationTokenUsage,
          },
        },
      };
    }

    // Create or load eval record
    const author = getAuthor();
    const evalRecord = resumeEval
      ? resumeEval
      : cmdObj.write
        ? await Eval.create(config, testSuite.prompts, { author, runtimeOptions })
        : new Eval(config, { author, runtimeOptions });

    // Graceful pause support via Ctrl+C (only when writing to database)
    const abortController = new AbortController();

    let paused = false;
    let sigintHandler: NodeJS.SignalsListener | undefined;
    let forceExitTimeout: NodeJS.Timeout | undefined;

    const cleanupHandler = () => {
      if (sigintHandler) {
        process.removeListener('SIGINT', sigintHandler);
        sigintHandler = undefined;
      }
      if (forceExitTimeout) {
        clearTimeout(forceExitTimeout);
        forceExitTimeout = undefined;
      }
    };

    // Pause/resume SIGINT behavior is CLI policy. Reusable callers should own cancellation.
    if (isCliInvocation && cmdObj.write !== false) {
      sigintHandler = () => {
        // Atomic check-and-set to handle rapid successive SIGINTs safely
        const wasPaused = paused;
        paused = true;

        if (wasPaused) {
          // Second Ctrl+C: immediate force exit
          // Clear the timeout to avoid resource leak
          if (forceExitTimeout) {
            clearTimeout(forceExitTimeout);
            forceExitTimeout = undefined;
          }
          // Skip closeDbIfOpen() - it could block on WAL checkpoint, defeating the escape hatch
          // Database will recover on next run via WAL replay
          logger.warn('Force exiting...');
          process.exit(130);
        }

        logger.info(chalk.yellow('Pausing evaluation... Press Ctrl+C again to force exit.'));
        abortController.abort();

        // Set a timeout for force exit if evaluate() hangs after abort signal
        // Note: This covers the evaluation phase only. Shutdown (telemetry/logger)
        // is covered by main.ts signal handling.
        forceExitTimeout = setTimeout(() => {
          // Skip closeDbIfOpen() - could block, defeating the timeout
          logger.warn('Evaluation shutdown timed out, force exiting...');
          process.exit(130);
        }, 10000).unref();
      };

      // Use process.on instead of process.once to handle second Ctrl+C
      process.on('SIGINT', sigintHandler);
    }

    // Run the evaluation!!!!!!
    let ret;
    if (resumeEval) {
      cliState.resume = true;
      cliState.retryMode = Boolean(retryErrorResultIds);
      cliState._retryErrorResultIds = retryErrorResultIds;
    }
    try {
      if (resumeRaw && !evalRecord.useOldResults()) {
        // Older evals lack this counter. Recover it without recalculating other metrics.
        const missingCacheCounts = evalRecord.prompts.map(({ metrics }) =>
          metrics && metrics.testCacheHitCount === undefined ? { metrics, count: 0 } : undefined,
        );
        if (missingCacheCounts.some(Boolean)) {
          for await (const batch of evalRecord.fetchResultsBatched()) {
            for (const result of batch) {
              const pending = missingCacheCounts[result.promptIdx];
              if (pending && result.response?.cached) {
                pending.count++;
              }
            }
          }
          // Publish only after every batch succeeds; a failed read must not leave partial counts.
          for (const pending of missingCacheCounts) {
            if (pending) {
              pending.metrics.testCacheHitCount = pending.count;
            }
          }
        }
      }

      ret = await evaluate(testSuite, evalRecord, {
        ...options,
        restorePromptColumns: Boolean(resumeEval),
        isolateProviderContext: Boolean(activeEvalLock),
        filterRange: hasScenarios || resumeEval ? filterRange : undefined,
        abortSignal: evaluateOptions.abortSignal,
        pauseSignal: isCliInvocation && cmdObj.write !== false ? abortController.signal : undefined,
        isRedteam: Boolean(config.redteam),
        lockIntegrity,
      });

      // Paused retries still need their original error rows.
      if (retryErrors && cliState._retryErrorResultIds && !paused) {
        try {
          await deleteErrorResults(cliState._retryErrorResultIds, ret);
          await recalculatePromptMetrics(ret);
        } catch (cleanupError) {
          logger.warn('Could not finish retry cleanup', { error: cleanupError });
        }
      }
    } finally {
      cleanupHandler(); // Always cleanup, even if evaluate() throws
      if (resumeEval) {
        delete cliState._retryErrorResultIds;
        cliState.retryMode = false;
        cliState.resume = false;
      }
    }

    if (activeEvalLock && evaluateOptions.abortSignal?.aborted) {
      logger.error(chalk.red('Evaluation lock was not satisfied because the run was interrupted'));
      if (isCliInvocation) {
        process.exitCode = 130;
      } else {
        throw new Error('Evaluation lock was not satisfied because the run was interrupted');
      }
      return ret;
    }

    // If paused, print minimal guidance and skip the rest of the reporting
    if (paused && cmdObj.write !== false) {
      if (activeEvalLock) {
        logger.error(
          chalk.red('Evaluation lock was not satisfied because the run was interrupted'),
        );
        process.exitCode = 130;
      }
      printBorder();
      logger.info(`${chalk.yellow('⏸')} Evaluation paused. ID: ${chalk.cyan(evalRecord.id)}`);
      logger.info(`» Resume with: ${chalk.green.bold('promptfoo eval --resume ' + evalRecord.id)}`);
      printBorder();
      return ret;
    }

    // Persisted evals can reload results later. No-write evals only have the
    // in-memory results left for table and output rendering.
    if (evalRecord.persisted) {
      evalRecord.clearResults();
    }

    // Determine sharing using shared utility (DRY - same logic as retry command)
    const wantsToShare = shouldShareResults({
      cliShare: cmdObj.share,
      cliNoShare: cmdObj.noShare,
      configShare: commandLineOptions?.share,
      configSharing: config.sharing,
    });
    const hasExplicitDisable =
      cmdObj.share === false || cmdObj.noShare === true || getEnvBool('PROMPTFOO_DISABLE_SHARING');

    const canShareEval = isSharingEnabled(evalRecord);

    logger.debug(`Wants to share: ${wantsToShare}`);
    logger.debug(`Can share eval: ${canShareEval}`);

    // Start sharing in background (don't await yet) - this allows us to show results immediately
    const willShare = wantsToShare && canShareEval;
    let sharePromise: Promise<string | null> | null = null;
    if (willShare) {
      // Start the share operation in background with silent mode (no progress bar)
      sharePromise = createShareableUrl(evalRecord, { silent: true });
    }

    const { successes, failures, errors, cacheHits, tokenUsage } = evalRecord.getStats();
    const totalTests = successes + failures + errors;
    const passRate = (successes / totalTests) * 100;

    // Output results table immediately (before share completes)
    if (cmdObj.table && getLogLevel() !== 'debug' && totalTests < 500) {
      const table = await evalRecord.getTable();
      // Output CLI table
      const outputTable = generateTable(
        table,
        cmdObj.tableCellMaxLength ?? commandLineOptions?.tableCellMaxLength,
      );

      logger.info('\n' + outputTable);
      if (table.body.length > 25) {
        const rowsLeft = table.body.length - 25;
        logger.info(`... ${rowsLeft} more row${rowsLeft === 1 ? '' : 's'} not shown ...\n`);
      }
    } else if (failures !== 0) {
      logger.debug(
        `At least one evaluation failure occurred. This might be caused by the underlying call to the provider, or a test failure. Context: \n${JSON.stringify(
          evalRecord.prompts,
        )}`,
      );
    }

    if (totalTests >= 500) {
      logger.info('Skipping table output because there are more than 500 tests.');
    }

    // Replay can redirect reports, but existing JSONL streams also need final grading.
    const requested = resumeEval ? cmdObj.output?.filter(Boolean) : undefined;
    const paths = requested?.length
      ? [...new Set([...getJsonlOutputPaths(config.outputPath), ...requested])]
      : [config.outputPath]
          .flat()
          .filter((p): p is string => typeof p === 'string' && p.length > 0);

    const isRedteam = Boolean(config.redteam);
    const duration = Math.round((Date.now() - startTime) / 1000);
    const tracker = TokenUsageTracker.getInstance();

    // Check if scan was aborted due to target error (efficient DB query, not loading all results)
    const targetErrorStatus = await evalRecord.findTargetErrorStatus();
    const repeatStability = resumeEval
      ? await evalRecord.getRepeatStability()
      : await evalRecord.getObservedRepeatStability();

    // Generate and display summary immediately (before share completes)
    const summaryLines = generateEvalSummary({
      evalId: evalRecord.id,
      isRedteam,
      writeToDatabase: cmdObj.write !== false,
      shareableUrl: null, // Not available yet if sharing in background
      wantsToShare,
      hasExplicitDisable,
      cloudEnabled: cloudConfig.isEnabled(),
      activelySharing: willShare,
      tokenUsage,
      successes,
      failures,
      errors,
      cacheHits,
      duration,
      maxConcurrency,
      tracker,
      targetErrorStatus,
      repeatStability,
    });

    const showShareInstructions = cmdObj.write && wantsToShare && !canShareEval;
    for (const [index, line] of summaryLines.entries()) {
      logger.info(line);
      if (index === 0 && showShareInstructions) {
        notCloudEnabledShareInstructions();
      }
    }

    // Now wait for share to complete and show spinner (as the last output)
    let shareableUrl: string | null = null;
    if (sharePromise != null) {
      // Determine org context for spinner text
      const orgContext = await getOrgContext();
      const orgSuffix = orgContext
        ? ` to ${orgContext.organizationName}${orgContext.teamName ? ` > ${orgContext.teamName}` : ''}`
        : '';

      // Only show spinner in TTY (not CI)
      if (process.stdout.isTTY && !isCI()) {
        const spinner = ora({
          text: `Sharing${orgSuffix}...`,
          prefixText: chalk.dim('»'),
          spinner: 'dots',
        }).start();

        try {
          shareableUrl = await sharePromise;
          if (shareableUrl) {
            evalRecord.shared = true;
            spinner.succeed(shareableUrl);
          } else {
            spinner.fail(chalk.red('Share failed'));
          }
        } catch (error) {
          spinner.fail(chalk.red('Share failed'));
          logger.debug(`Share error: ${error}`);
        }
      } else {
        // CI mode - just await and log result
        try {
          shareableUrl = await sharePromise;
          if (shareableUrl) {
            evalRecord.shared = true;
            logger.info(`${chalk.dim('»')} ${chalk.green('✓')} ${shareableUrl}`);
          }
        } catch (error) {
          logger.debug(`Share error: ${error}`);
        }
      }
    }

    logger.debug(`Shareable URL: ${shareableUrl}`);

    // Write outputs after share completes (so we can include shareableUrl)
    warnOnDegradedJsonlRecovery(evalRecord, paths);
    if (paths.length) {
      await writeMultipleOutputs(paths, evalRecord, shareableUrl);
      logger.info(chalk.yellow(`Writing output to ${paths.join(', ')}`));
    }

    telemetry.record('command_used', {
      name: 'eval',
      watch: Boolean(cmdObj.watch),
      duration: Math.round((Date.now() - startTime) / 1000),
      isRedteam,
    });

    if (cmdObj.watch && !resumeEval) {
      if (initialization) {
        const configPaths = (cmdObj.config || [defaultConfigPath]).filter(Boolean) as string[];
        if (!configPaths.length) {
          const message = `Could not locate config file(s) to watch. Pass --config path/to/promptfooconfig.yaml or run from a directory containing promptfooconfig.{${DEFAULT_CONFIG_EXTENSIONS.join(
            ',',
          )}}.`;
          return failEvalRun(message, isCliInvocation, {
            logForCli: () => logger.error(message),
            cliFallback: ret,
          });
        }
        const basePath = config.basePath ?? path.dirname(configPaths[0]);
        const promptPaths = Array.isArray(config.prompts)
          ? (config.prompts
              .map((p) => {
                if (typeof p === 'string' && p.startsWith('file://')) {
                  return path.resolve(basePath, p.slice('file://'.length));
                } else if (typeof p === 'object' && p.id && p.id.startsWith('file://')) {
                  return path.resolve(basePath, p.id.slice('file://'.length));
                }
                return null;
              })
              .filter(Boolean) as string[])
          : [];
        const providerPaths = Array.isArray(config.providers)
          ? (config.providers
              .map((p) =>
                typeof p === 'string' && p.startsWith('file://')
                  ? path.resolve(basePath, p.slice('file://'.length))
                  : null,
              )
              .filter(Boolean) as string[])
          : [];
        // `--tests`, and its `--vars` alias, replace the config's own tests entirely
        // (see resolveConfigs), so `config.tests` already holds the command-line value.
        const cliTests = cmdObj.tests || cmdObj.vars;
        const varPaths: string[] = [];
        if (cliTests) {
          // Preserve the released path bases: --tests uses CWD, while --vars uses
          // the config directory. --tests takes precedence when both are supplied.
          varPaths.push(
            ...resolveTestsWatchPaths(cliTests, cmdObj.tests ? process.cwd() : basePath),
          );
        } else {
          varPaths.push(...resolveTestsWatchPaths(config.tests, basePath));
          for (const source of testSources ?? []) {
            varPaths.push(...resolveTestsWatchPaths(source.tests, source.basePath));
          }
        }
        const watchPaths = Array.from(
          new Set([...configPaths, ...promptPaths, ...providerPaths, ...varPaths]),
        );
        // Editor saves must produce a change event even when CHOKIDAR_USEPOLLING is set.
        const watcher = chokidar.watch(watchPaths, {
          atomic: true,
          ignored: /^\./,
          persistent: true,
        });
        // Library callers own their own process lifetime, so only the CLI blocks here.
        if (isCliInvocation) {
          watchTermination = watchUntilTerminated(watcher);
        }

        watcher
          .on('change', async (path) => {
            printBorder();
            logger.info(`File change detected: ${path}`);
            printBorder();
            // Watch reruns have always reloaded CommonJS .js default configurations.
            clearCjsModuleCache();
            try {
              await runEvaluation();
            } catch (error) {
              if (handleRecoverableWatchError(error)) {
                return;
              }
              throw error;
            }
          })
          .on('error', (error) => logger.error(`Watcher error: ${error}`))
          .on('ready', () =>
            watchPaths.forEach((watchPath) =>
              logger.info(`Watching for file changes on ${watchPath} ...`),
            ),
          );
      }
    } else {
      const configuredPassRateThreshold = getEnvFloat('PROMPTFOO_PASS_RATE_THRESHOLD');
      const passRateThreshold = activeEvalLock
        ? lockedThresholdPercent(activeEvalLock)
        : (configuredPassRateThreshold ?? 100);

      const invalidLockedPassRate = Boolean(
        activeEvalLock && (totalTests === 0 || !Number.isFinite(passRate)),
      );
      const belowThreshold = activeEvalLock
        ? invalidLockedPassRate || successes / totalTests < activeEvalLock.manifest.threshold
        : passRate < (Number.isFinite(passRateThreshold) ? passRateThreshold : 100);
      // An eval stopped because its target is unavailable did not run every test, so it
      // fails whatever the tests before the stop did.
      if (isCliInvocation && (belowThreshold || targetErrorStatus != null)) {
        if (invalidLockedPassRate) {
          logger.info(chalk.white('Evaluation lock failed: the run produced no completed results'));
        } else if (
          belowThreshold &&
          (activeEvalLock || configuredPassRateThreshold !== undefined)
        ) {
          logger.info(
            chalk.white(
              `Pass rate ${chalk.red.bold(passRate.toFixed(2))}${chalk.red('%')} is below the ${activeEvalLock ? 'locked ' : ''}threshold of ${chalk.red.bold(passRateThreshold)}${chalk.red('%')}`,
            ),
          );
        }
        const failedTestExitCode = getFailedTestExitCode();
        // Only 1..255 reliably signals a locked failure to the invoking CI process.
        process.exitCode =
          activeEvalLock && (failedTestExitCode < 1 || failedTestExitCode > 255)
            ? 100
            : failedTestExitCode;
        // A run that failed its tests returns here, as it always has. A run stopped by its
        // target goes on to clean up its providers, as it did when it still exited with 0.
        if (targetErrorStatus == null) {
          return ret;
        }
      }
      if (activeEvalLock && targetErrorStatus == null && !belowThreshold) {
        logger.info(
          chalk.green(`Evaluation lock passed: ${passRate.toFixed(2)}% >= ${passRateThreshold}%`),
        );
      }
    }
    if (testSuite.redteam) {
      showRedteamProviderLabelMissingWarning(testSuite);
    }

    return ret;
  };

  const runEvaluation = async (initialization?: boolean) => {
    // Each watch run keeps its inputs, resolved environment and providers through cleanup.
    const runEnv: EnvOverrides = {};
    const runEnvFileOverrides =
      initialization || !initialEnvFileOverrides
        ? envFileOverrides
        : { ...initialEnvFileOverrides };
    const runCommand = { ...cmdObj };
    const runDefaults = { ...defaultConfig };
    const runOptions = { ...evaluateOptions };
    // Ending the process on SIGTERM is CLI policy too; library hosts keep control of their own.
    // Keep it until the whole run settles, including sharing and output files after evaluate().
    const removeSigtermHandler = isCliInvocation ? terminateOnSigterm() : undefined;
    try {
      return await cliState.withSafeMode(
        Boolean(runCommand.safeMode || runDefaults.commandLineOptions?.safeMode),
        () =>
          cliState.withConfig(undefined, () =>
            cliState.withBasePath(undefined, () =>
              cliState.withEnvFileOverrides(runEnvFileOverrides, () =>
                cliState.withEnv(runEnv, () =>
                  providerRegistry.withEvaluation(() =>
                    runEvaluationWithEnv(
                      runEnv,
                      runEnvFileOverrides,
                      runCommand,
                      runDefaults,
                      runOptions,
                      initialization,
                    ),
                  ),
                ),
              ),
            ),
          ),
      );
    } catch (error) {
      // Scenario filters run during config resolution, before ordinary test filters.
      if (error instanceof InvalidResultsFileError) {
        throw new ConfigResolutionError(error.message);
      }
      throw error;
    } finally {
      removeSigtermHandler?.();
    }
  };

  const result = await runEvaluation(true /* initialization */);
  if (watchTermination) {
    await watchTermination;
  }
  return result;
}
