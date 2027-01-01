import { compareEvals, renderComparison } from '../node/compare';
import type { Command } from 'commander';

export function compareCommand(
  program: Command,
  logger: { info(text: string): void; error(text: string): void },
) {
  program
    .command('compare <evalA> <evalB>')
    .description(
      'Compare two evals row by row. Each argument is an eval ID, "latest", or a JSON results file',
    )
    .option('--json', 'Output the comparison as JSON')
    .action(async (a: string, b: string, { json }: { json?: boolean }) => {
      try {
        const comparison = await compareEvals(a, b);
        if (json) {
          // Finish writing before the CLI starts its shutdown timer.
          await new Promise<void>((resolve, reject) => {
            process.stdout.write(JSON.stringify(comparison, null, 2) + '\n', 'utf8', (error) => {
              if (error) {
                reject(error);
              } else {
                resolve();
              }
            });
          });
        } else {
          logger.info(renderComparison(comparison));
        }
      } catch (error) {
        logger.error(`Failed to compare evals: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 1;
      }
    });
}
