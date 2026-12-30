import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import chalk from 'chalk';
import * as yaml from 'js-yaml';
import logger, { clearLogCallbackIfOwned, setLogCallback, setLogLevel } from '../logger';
import { doEval } from '../node/doEval';
import { isCliEventSource } from '../types/eventSource';
import { loadDefaultConfig } from '../util/config/default';
import { ConfigResolutionError } from '../util/config/load';
import { formatDuration } from '../util/formatDuration';
import { promptfooCommand } from '../util/promptfooCommand';
import { initVerboseToggle } from '../util/verboseToggle';
import { doGenerateRedteam } from './commands/generate';
import { PartialGenerationError } from './types';

import type Eval from '../models/eval';
import type { RedteamRunOptions } from './types';

/** Messages suitable for a scan's user-visible log. Keep provider errors private. */
export function getRedteamRunErrorMessage(error: unknown): string | undefined {
  if (error instanceof ConfigResolutionError) {
    return error.cliMessage;
  }
  return error instanceof PartialGenerationError ? error.message : undefined;
}

export async function doRedteamRun(options: RedteamRunOptions): Promise<Eval | undefined> {
  const isCliInvocation = isCliEventSource(options);

  if (options.verbose) {
    setLogLevel('debug');
  }
  if (options.logCallback) {
    setLogCallback(options.logCallback);
  }

  // Enable live verbose toggle (press 'v' to toggle debug logs)
  // Only works in interactive TTY mode, not in CI or web UI
  const verboseToggleCleanup =
    options.logCallback || !isCliInvocation
      ? null
      : initVerboseToggle({
          onInterrupt: () => process.kill(process.pid, 'SIGINT'),
        });

  let temporaryFile: string | undefined;
  try {
    let configPath = options.config ?? 'promptfooconfig.yaml';
    const suiteOutput =
      options.output && /\.ya?ml$/i.test(options.output) ? options.output : undefined;
    const live = options.liveRedteamConfig;
    // Keep a report destination untouched until evaluation. Resolve file
    // references from the input directory, even if the report lives elsewhere.
    if (live || (options.output && !suiteOutput)) {
      const directory = live
        ? options.loadedFromCloud
          ? '.'
          : os.tmpdir()
        : path.dirname(configPath);
      const file = path.join(directory, `redteam-${randomUUID()}.yaml`);
      await fs.writeFile(file, live ? yaml.dump(live) : '', { flag: 'wx', mode: 0o600 });
      temporaryFile = file;
      if (live) {
        configPath = file;
        logger.debug(`Using live config from ${file}`);
      }
    }
    const redteamPath =
      suiteOutput ?? temporaryFile ?? path.join(path.dirname(configPath), 'redteam.yaml');

    // Generate new test cases
    logger.info('Generating test cases...');
    // Strip run-specific tags from the generation options so they do not leak into the
    // reusable generated redteam.yaml (which feeds `doGenerateRedteam`). The tags still reach
    // the eval below via `evalOptions`, which is destructured from the untouched `options`
    // object (see the `doEval` call), where they are persisted onto the eval result.
    const { maxConcurrency, tags: _runtimeTags, ...passThroughOptions } = options;

    const generationRunId = randomUUID();
    const generationStartTime = Date.now();
    const redteamConfig = await doGenerateRedteam({
      ...passThroughOptions,
      ...(options.liveRedteamConfig?.commandLineOptions || {}),
      ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
      config: configPath,
      output: redteamPath,
      force: options.force,
      verbose: options.verbose,
      delay: options.delay,
      inRedteamRun: true,
      generationRunId,
      abortSignal: options.abortSignal,
      progressBar: options.progressBar,
    });

    const generationDurationMs = Date.now() - generationStartTime;

    try {
      await fs.access(redteamPath, fs.constants.R_OK);
    } catch {
      throw new ConfigResolutionError(`Cannot read the generated test file ${redteamPath}.`);
    }

    // Run evaluation
    logger.info('Running scan...');
    const { defaultConfig } = await loadDefaultConfig();
    // Exclude 'description' from options to avoid conflict with Commander's description method
    const { description: _description, ...evalOptions } = options;
    const generation = redteamConfig.metadata?.generation;
    const generatedDuringRun = generation?.id === generationRunId;
    const evalResult = await doEval(
      {
        ...evalOptions,
        config: [redteamPath],
        // A YAML path is the reusable suite. Never overwrite it with the evaluation report.
        output: options.output && !suiteOutput ? [options.output] : undefined,
        cache: options.cache ?? true,
        write: true,
        filterPrompts: options.filterPrompts,
        filterProviders: options.filterProviders,
        filterTargets: options.filterTargets,
      },
      defaultConfig,
      redteamPath,
      {
        showProgressBar: options.progressBar,
        abortSignal: options.abortSignal,
        progressCallback: options.progressCallback,
        eventSource: options.eventSource,
        ...(generatedDuringRun && generation.tokenUsage
          ? { generationEventId: generation.id, generationTokenUsage: generation.tokenUsage }
          : {}),
      },
    );

    // Set generation duration on the eval and save
    if (evalResult && generationDurationMs >= 0) {
      evalResult.setGenerationDurationMs(generationDurationMs);
      if (evalResult.persisted) {
        await evalResult.save();
      }

      const totalMs = evalResult.durationMs ?? 0;
      const evalMs = evalResult.evaluationDurationMs ?? 0;
      logger.info(
        chalk.gray(
          `Total scan time: ${formatDuration(totalMs / 1000)} (generation: ${formatDuration(generationDurationMs / 1000)}, evaluation: ${formatDuration(evalMs / 1000)})`,
        ),
      );
    }

    // Show appropriate completion message based on abort status
    // Note: Detailed abort information is already shown in the summary, so we just show a brief message here
    // Check if scan was aborted due to target error (efficient DB query, not loading all results)
    const hasTargetError = evalResult ? (await evalResult.findTargetErrorStatus()) != null : false;
    if (hasTargetError) {
      // Abort details already shown in summary - no need to repeat
    } else {
      logger.info(chalk.green('\nRed team scan complete!'));
    }
    if (!evalResult?.shared) {
      if (options.liveRedteamConfig) {
        logger.info(
          chalk.blue(
            `To view the results, click the ${chalk.bold('View Report')} button or run ${chalk.bold(promptfooCommand('redteam report'))} on the command line.`,
          ),
        );
      } else {
        logger.info(
          chalk.blue(`To view the results, run ${chalk.bold(promptfooCommand('redteam report'))}`),
        );
      }
    }

    return evalResult;
  } finally {
    clearLogCallbackIfOwned(options.logCallback ?? null);
    verboseToggleCleanup?.();
    if (temporaryFile) {
      await fs.rm(temporaryFile, { force: true });
    }
  }
}
