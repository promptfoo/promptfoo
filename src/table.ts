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

// Usage lists contain at most ten rows of IDs and metrics. Size each column
// to its longest word so cli-table3 can wrap labels without cutting off numbers.
function usageWidths(head: string[], rows: Record<string, string | number>[]) {
  const terminalWidth = TERMINAL_MAX_WIDTH + 10;
  // Imported IDs can include spaces or double-width characters.
  if (
    rows.some((row) => {
      const id = String(row['Eval ID']);
      return id.length > terminalWidth || /[^!-~]/.test(id);
    })
  ) {
    return undefined;
  }
  const widths = head.map((key) => {
    let width = 0;
    for (const cell of [key, ...rows.map((row) => row[key])]) {
      for (const word of String(cell).split(' ')) {
        width = Math.max(width, word.length);
      }
    }
    return width;
  });
  // Restore the ten-column margin and subtract the actual frame.
  const available = terminalWidth - (head.length + 1);
  const spare = available - widths.reduce((sum, width) => sum + width, 0);
  if (spare < 0) {
    return undefined;
  }
  const extra = Math.max(0, Math.floor(spare / head.length));
  const padding = extra >= 2 ? 1 : 0;
  return {
    colWidths: widths.map((width) => width + extra),
    style: { 'padding-left': padding, 'padding-right': padding },
  };
}

export function wrapTable(
  rows: Record<string, string | number>[],
  columnWidths?: Record<string, number> | 'usage',
) {
  if (rows.length === 0) {
    return 'No data to display';
  }
  const head = Object.keys(rows[0]);
  const layout =
    columnWidths === 'usage'
      ? usageWidths(head, rows)
      : {
          colWidths: head.map(
            (column) => columnWidths?.[column] || Math.floor(TERMINAL_MAX_WIDTH / head.length),
          ),
        };
  if (!layout) {
    // Imported eval IDs can be much longer than native ones. Keep every label and value.
    const display = (key: string, value: string | number) => {
      const text = String(value);
      if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
        // Escaping control characters must not produce another valid eval ID.
        const escaped = JSON.stringify(text).replace(
          /[^ -~]/g,
          (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
        );
        return `${key} (JSON): ${escaped}`;
      }
      return `${key}: ${text}`;
    };
    return rows.map((row) => head.map((key) => display(key, row[key])).join('\n')).join('\n\n');
  }

  const table = new Table({
    head,
    ...layout,
    wordWrap: true,
    wrapOnWordBoundary: true,
  });
  for (const row of rows) {
    table.push(Object.values(row));
  }
  return table.toString();
}
