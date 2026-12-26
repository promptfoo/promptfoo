import chalk from 'chalk';
import Table from 'cli-table3';
import { TERMINAL_MAX_WIDTH } from './constants';
import { type EvaluateTable, ResultFailureReason } from './types/index';
import { ellipsize } from './util/text';

export function generateTable(
  evaluateTable: EvaluateTable,
  tableCellMaxLength = 250,
  maxRows = 25,
): string {
  const head = evaluateTable.head;
  const headLength = head.prompts.length + head.vars.length;
  const table = new Table({
    head: [
      ...head.vars,
      ...head.prompts.map((prompt) => `[${prompt.provider}] ${prompt.label}`),
    ].map((h) => ellipsize(h, tableCellMaxLength)),
    colWidths: Array(headLength).fill(Math.floor(TERMINAL_MAX_WIDTH / headLength)),
    wordWrap: true,
    wrapOnWordBoundary: true, // if false, ansi colors break
    style: {
      head: ['blue', 'bold'],
    },
  });
  // Skip first row (header) and add the rest. Color PASS/FAIL
  for (const row of evaluateTable.body.slice(0, maxRows)) {
    table.push([
      ...row.vars.map((v) => ellipsize(v, tableCellMaxLength)),
      ...row.outputs.map(({ pass, text, failureReason: failureType }) => {
        text = ellipsize(text, tableCellMaxLength);
        if (pass) {
          return chalk.green('[PASS] ') + text;
        }

        // Color everything red up until '---'.
        return (
          chalk.red(failureType === ResultFailureReason.ASSERT ? '[FAIL] ' : '[ERROR] ') +
          text
            .split('---')
            .map((c, idx) => (idx === 0 ? chalk.red.bold(c) : c))
            .join('---')
        );
      }),
    ]);
  }
  return table.toString();
}

export function wrapTable(
  rows: Record<string, string | number>[],
  columnWidths?: Record<string, number>,
  minimumWidths?: Record<string, number>,
) {
  if (rows.length === 0) {
    return 'No data to display';
  }
  const head = Object.keys(rows[0]);

  const widths = head.map((column) => columnWidths?.[column] || 0);
  let remaining = TERMINAL_MAX_WIDTH - widths.reduce((sum, width) => sum + width, 0);
  let flexible = widths.filter((width) => !width).length;
  const defaultWidth = Math.floor(TERMINAL_MAX_WIDTH / head.length);
  // Leave room for a character and padding even on a narrow terminal.
  const share = () =>
    flexible ? Math.max(3, Math.min(defaultWidth, Math.floor(remaining / flexible))) : 0;

  // Reserve the widest minimum first. Each reservation reduces the share
  // available to the remaining columns, so smaller minimums may now apply.
  if (minimumWidths) {
    // TERMINAL_MAX_WIDTH already reserves ten characters for the frame.
    // A table needs one separator per column plus one at the end.
    remaining += 10 - (head.length + 1);
    for (const [column, minimum] of Object.entries(minimumWidths).sort((a, b) => b[1] - a[1])) {
      const index = head.indexOf(column);
      // Leave at least one visible cell in each other flexible column.
      const reserved = Math.min(minimum, remaining - 3 * (flexible - 1));
      if (index >= 0 && !widths[index] && reserved > share()) {
        widths[index] = reserved;
        remaining -= reserved;
        flexible--;
      }
    }
  }
  const colWidths = widths.map((width) => width || share());

  const table = new Table({
    head,
    colWidths,
    wordWrap: true,
    wrapOnWordBoundary: true,
  });
  for (const row of rows) {
    table.push(Object.values(row));
  }
  return table.toString();
}
