import chalk from 'chalk';
import Table from 'cli-table3';
import { TERMINAL_MAX_WIDTH } from './constants';
import { type EvaluateTable, type GradingResult, ResultFailureReason } from './types/index';
import { ellipsize } from './util/text';

function formatAssertionGroups(
  result: GradingResult | null | undefined,
  varNames: string[],
  values: string[],
): string {
  const groups = (result?.componentResults ?? []).filter(
    (component) => component?.metadata?.assertionSet?.type === 'assert-set',
  );

  function metricLabel(metric?: string) {
    if (typeof metric !== 'string' || !metric.includes('{{')) {
      return metric;
    }
    // Match simple substitutions against recorded scores without evaluating
    // templates from saved results a second time.
    const label = metric.replace(
      /\{\{\s*([\w-]+)\s*\}\}/g,
      (token, key: string) => values[varNames.indexOf(key)] ?? token,
    );
    return Object.hasOwn(result?.namedScores ?? {}, label) ? label : metric;
  }

  function format(component: GradingResult, depth: number): string {
    const set = component.metadata?.assertionSet;
    const label =
      metricLabel(set?.metric || component.assertion?.metric) ||
      set?.type ||
      component.assertion?.type ||
      'assertion';
    const threshold = set?.threshold;
    const hasScore = typeof component.score === 'number' && Number.isFinite(component.score);
    let detail = hasScore ? `score ${component.score.toFixed(2)}` : 'score unavailable';
    if (set?.type === 'assert-set') {
      if (!Number.isFinite(threshold)) {
        detail += '; all assertions must pass';
      } else if (hasScore) {
        detail += ` ${component.score >= threshold ? '>=' : '<'} ${threshold}`;
      } else {
        detail += `; threshold ${threshold}`;
      }
    }
    return `${'  '.repeat(depth)}[${component.pass ? 'PASS' : 'FAIL'}] ${label} (${detail})`;
  }

  return groups
    .flatMap((group) => [
      format(group, 0),
      ...(group.componentResults ?? []).filter(Boolean).map((child) => format(child, 1)),
    ])
    .join('\n');
}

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
      ...row.outputs.map(({ pass, text, gradingResult, failureReason: failureType }) => {
        const groups = formatAssertionGroups(gradingResult, head.vars, row.vars);
        text = ellipsize(groups ? `\n${groups}\n---\n${text}` : text, tableCellMaxLength);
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
) {
  if (rows.length === 0) {
    return 'No data to display';
  }
  const head = Object.keys(rows[0]);

  // Calculate widths based on content and terminal width
  const defaultWidth = Math.floor(TERMINAL_MAX_WIDTH / head.length);
  const colWidths = head.map((column) => columnWidths?.[column] || defaultWidth);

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
