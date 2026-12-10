import {
  type CompareSide,
  compareResults,
  doCompare,
  type EvalComparison,
  renderComparison,
} from '../node/compare';
import type { Command } from 'commander';

export type { CompareSide, EvalComparison };
export { compareResults, renderComparison };

export function compareCommand(program: Command) {
  program
    .command('compare <evalA> <evalB>')
    .description(
      'Compare two evals row by row. Each argument is an eval ID, "latest", or a JSON results file',
    )
    .option('--json', 'Output the comparison as JSON')
    .action(doCompare);
}
