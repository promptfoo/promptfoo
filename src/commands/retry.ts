import logger from '../logger';
import { getFailedTestExitCode } from '../node/doEval';
import {
  deleteErrorResults,
  getErrorResultIds,
  type RetryCommandOptions,
  recalculatePromptMetrics,
  retryCommand,
} from '../node/retry';
import { ConfigResolutionError, logConfigResolutionError } from '../util/config/load';
import type { Command } from 'commander';

export function setupRetryCommand(program: Command) {
  program
    .command('retry <evalId>')
    .description('Retry errors in a saved evaluation')
    .option('-c, --config <path>', 'Override the saved configuration')
    .option('-v, --verbose', 'Verbose output')
    .option('--max-concurrency <number>', 'Maximum number of concurrent evaluations', parseInt)
    .option('--delay <number>', 'Delay between evaluations in milliseconds', parseInt)
    .option('--remote', 'Prefer remote inference for red team retries')
    .option('--share', 'Share results to cloud (auto-shares when cloud is configured)')
    .option('--no-share', 'Do not share results to cloud')
    .action(async (evalId: string, cmdObj: RetryCommandOptions) => {
      try {
        await retryCommand(evalId, cmdObj);
        // Cleanup can fail after replacements are saved, leaving prompt metrics stale.
        const remaining = (await getErrorResultIds(evalId)).length;
        if (remaining > 0) {
          logger.error(
            `${remaining} ${remaining === 1 ? 'error remains' : 'errors remain'}. Review the results before retrying.`,
          );
          process.exitCode = getFailedTestExitCode();
        } else {
          logger.info('No errors remain in this evaluation.');
        }
      } catch (error) {
        if (error instanceof ConfigResolutionError) {
          logConfigResolutionError(error);
        } else {
          logger.error('Failed to retry evaluation', { error, evalId });
        }
        process.exitCode = 1;
      }
    });
}

export type { RetryCommandOptions };
// Preserve established command-module imports while the implementation lives in the node layer.
export { deleteErrorResults, getErrorResultIds, recalculatePromptMetrics, retryCommand };
