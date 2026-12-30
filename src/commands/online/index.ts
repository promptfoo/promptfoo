import logger from '../../logger';
import telemetry from '../../telemetry';
import { configureCapture, runCapture } from './capture';
import { onlineDirectory } from './store';
import { runOnlineWorker } from './worker';
import type { Command } from 'commander';

export function onlineCommand(program: Command) {
  const online = program.command('online').description('Evaluate captured live agent turns');
  // The shipped and local entrypoints dispatch capture before loading the main CLI.
  // Register it here as well so help and direct main.js invocations remain consistent.
  configureCapture(online.command('capture')).action(async (payload, options) => {
    await runCapture({ agent: options.agent, dir: options.dir, payload });
  });
  online
    .command('watch')
    .description('Grade queued turns with the assertions in defaultTest and save them as evals')
    .requiredOption('-c, --config <path>', 'Trusted configuration containing defaultTest.assert')
    .option('--dir <path>', 'Private local queue directory', onlineDirectory())
    .option('--once', 'Grade the turns that are queued now and exit', false)
    .option('--retry-errors', 'First queue again the turns that could not be graded', false)
    .option('--interval <ms>', 'Polling interval in milliseconds, 100 to 60000', '1000')
    .action(async (options) => {
      telemetry.record('command_used', { name: 'online watch' });
      const interval = Number(options.interval);
      if (!Number.isInteger(interval) || interval < 100 || interval > 60_000) {
        logger.error('--interval must be a whole number of milliseconds from 100 to 60000');
        process.exitCode = 1;
        return;
      }
      // A judge that is itself a hooked agent inherits this, and capture then ignores its turns.
      Object.assign(process.env, { PROMPTFOO_ONLINE_GRADING: 'true' });
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const failures = await runOnlineWorker({
          directory: options.dir,
          configPath: options.config,
          once: options.once,
          retryErrors: options.retryErrors,
          interval,
          signal: controller.signal,
        });
        if (options.once && failures > 0) {
          process.exitCode = 1;
        }
      } catch (error) {
        logger.error(
          `Online eval worker failed: ${error instanceof Error ? error.message : error}`,
        );
        process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    });
}
