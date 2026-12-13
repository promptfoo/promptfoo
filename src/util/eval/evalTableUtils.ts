import { stringify as csvStringify } from 'csv-stringify/sync';
import { ResultFailureReason } from '../../types/index';
import { formatTableVariable } from '../exportToFile';

import type Eval from '../../models/eval';
import type { CompletedPrompt, EnvOverrides, EvaluateTableRow, Prompt } from '../../types/index';

/**
 * Type representing the table page result from eval.getTablePage().
 * This differs from EvaluateTable in that it uses Prompt[] instead of CompletedPrompt[].
 */
export type TablePageResult = {
  head: { prompts: Prompt[]; vars: string[] };
  body: EvaluateTableRow[];
};

/** Options shared by direct table-to-CSV exports. */
export interface EvalTableCsvOptions {
  /** Whether to include redteam metadata columns. */
  isRedteam?: boolean;
  /** Evaluation-level environment overrides, which take precedence over process.env. */
  env?: EnvOverrides;
}

/**
 * Keep this in its current order, as it is used to map the columns in the CSV, so it needs to be static.
 *
 * The keys are the names of the columns in the metadata object, and the values are the names of the columns in the CSV.
 *
 * This is imported by enterprise so it doesn't need to be copied.
 */
export const REDTEAM_METADATA_KEYS_TO_CSV_COLUMN_NAMES = {
  messages: 'Messages',
  redteamHistory: 'RedteamHistory',
  redteamTreeHistory: 'RedteamTreeHistory',
  pluginId: 'pluginId',
  strategyId: 'strategyId',
  sessionId: 'sessionId',
  sessionIds: 'sessionIds',
};

const REDTEAM_METADATA_COLUMNS = Object.values(REDTEAM_METADATA_KEYS_TO_CSV_COLUMN_NAMES);

/**
 * Get the status string for an output
 */
function getOutputStatus(
  output: NonNullable<CsvRow['outputs'][number]>,
): 'PASS' | 'FAIL' | 'ERROR' {
  if (output.pass) {
    return 'PASS';
  }
  return output.failureReason === ResultFailureReason.ASSERT ? 'FAIL' : 'ERROR';
}

/**
 * Format named scores for CSV output.
 * Returns empty string if no named scores, otherwise JSON string.
 */
function formatNamedScores(namedScores: Record<string, number> | undefined): string {
  if (!namedScores || Object.keys(namedScores).length === 0) {
    return '';
  }
  // Format as JSON for parseability, with scores rounded to 2 decimal places
  const rounded: Record<string, number> = {};
  for (const [key, value] of Object.entries(namedScores)) {
    if (typeof value === 'number' && !Number.isNaN(value)) {
      rounded[key] = Number(value.toFixed(2));
    }
  }
  if (Object.keys(rounded).length === 0) {
    return '';
  }
  return JSON.stringify(rounded);
}

function formatNamedScoreValue(value: number | undefined): string {
  return typeof value === 'number' && !Number.isNaN(value) ? value.toFixed(2) : '';
}

function compareMetricNames(a: string, b: string): number {
  return a.localeCompare(b);
}

function collectMetricNames(names: Set<string>, scores?: Record<string, number>) {
  if (!scores) {
    return;
  }
  for (const [name, value] of Object.entries(scores)) {
    if (typeof value === 'number' && !Number.isNaN(value)) {
      names.add(name);
    }
  }
}

type CsvColumnOptions = {
  hasDescriptions?: boolean;
  isRedteam?: boolean;
  namedScoreNamesByPrompt?: string[][];
};

type CsvRow = {
  vars: string[];
  outputs: Array<{
    text: string;
    pass: boolean;
    score?: number;
    namedScores?: Record<string, number>;
    failureReason?: ResultFailureReason;
    gradingResult?: { reason?: string; comment?: string } | null;
    metadata?: Record<string, unknown>;
  } | null>;
  test: { description?: string };
};

/**
 * Convert a batch of `EvalResult` rows (grouped by testIdx) into the table-row
 * shape that `tableRowToCsvValues` accepts. Used by `streamEvalCsv` to keep its
 * per-batch processing tight; the outputs array is pre-sized so columns line up
 * with prompts even when results arrive out of promptIdx order.
 */
function batchToStreamRows(
  batchResults: Iterable<{
    testIdx: number;
    promptIdx: number;
    testCase?: { vars?: Record<string, unknown>; description?: string };
    response?: { output?: unknown };
    success: boolean;
    score?: number;
    namedScores?: Record<string, number>;
    failureReason?: ResultFailureReason;
    gradingResult?: { reason?: string; comment?: string } | null;
    metadata?: Record<string, unknown>;
  }>,
  varNames: string[],
  numPrompts: number,
): CsvRow[] {
  const rowsByTestIdx = new Map<number, CsvRow>();
  for (const result of batchResults) {
    let row = rowsByTestIdx.get(result.testIdx);
    if (!row) {
      row = {
        vars: varNames.map((name) => formatTableVariable(result.testCase?.vars?.[name])),
        outputs: new Array(numPrompts).fill(null),
        test: { description: result.testCase?.description },
      };
      rowsByTestIdx.set(result.testIdx, row);
    }
    const output = result.response?.output ?? '';
    row.outputs[result.promptIdx] = {
      text: typeof output === 'object' ? JSON.stringify(output) : String(output),
      pass: result.success,
      score: result.score,
      namedScores: result.namedScores,
      failureReason: result.failureReason,
      gradingResult: result.gradingResult,
      metadata: result.metadata,
    };
  }
  return Array.from(rowsByTestIdx.values());
}

/**
 * Build CSV headers for an evaluation table.
 *
 * @param vars - Variable names from the table head
 * @param prompts - Prompt definitions from the table head
 * @param options - Export options
 * @param options.namedScoreNamesByPrompt - Named metric names that should get
 *   dedicated `Metric: <name>` columns, one sorted list per prompt (aligned
 *   with `prompts`). Must match the value passed to `tableRowToCsvValues` so
 *   header and row column counts stay in sync.
 * @returns Array of header strings
 */
export function buildCsvHeaders(
  vars: string[],
  prompts: Prompt[],
  options: CsvColumnOptions = {},
): string[] {
  const headers: string[] = [
    ...(options.hasDescriptions ? ['Description'] : []),
    ...vars,
    ...prompts.flatMap((prompt, promptIndex) => {
      const provider = (prompt as CompletedPrompt).provider || '';
      const label = provider ? `[${provider}] ${prompt.label}` : prompt.label;
      const metricColumns = (options.namedScoreNamesByPrompt?.[promptIndex] || []).map(
        (name) => `Metric: ${name}`,
      );
      return [
        label,
        'Status',
        'Score',
        'Named Scores',
        ...metricColumns,
        'Grader Reason',
        'Comment',
      ];
    }),
  ];

  if (options.isRedteam) {
    headers.push(...REDTEAM_METADATA_COLUMNS);
  }

  return headers;
}

/**
 * Convert a single table row to CSV row values.
 *
 * @param row - The table row to convert
 * @param options - Export options (`namedScoreNamesByPrompt` must match the
 *   array passed to `buildCsvHeaders`)
 * @returns Array of values for the CSV row
 */
export function tableRowToCsvValues(
  row: CsvRow,
  options: CsvColumnOptions = {},
): (string | number | boolean)[] {
  // Outputs can be sparse when a test targets only some providers.
  const columns = options.namedScoreNamesByPrompt ?? Array.from(row.outputs, () => []);
  const rowValues: (string | number | boolean)[] = [
    ...(options.hasDescriptions ? [row.test.description || ''] : []),
    ...row.vars,
    ...columns.flatMap((namedScoreNames, index) => {
      const output = row.outputs[index];
      if (!output) {
        return ['', '', '', '', ...namedScoreNames.map(() => ''), '', ''];
      }

      const status = getOutputStatus(output);
      const score = output.score?.toFixed(2) ?? '';
      const namedScores = formatNamedScores(output.namedScores);
      const namedScoreValues = namedScoreNames.map((name) =>
        formatNamedScoreValue(output.namedScores?.[name]),
      );

      return [
        output.text || '',
        status,
        score,
        namedScores,
        ...namedScoreValues,
        output.gradingResult?.reason || '',
        output.gradingResult?.comment || '',
      ];
    }),
  ];

  // Add redteam metadata once per row (using first output's metadata)
  if (options.isRedteam) {
    const redteamKeys = Object.keys(REDTEAM_METADATA_KEYS_TO_CSV_COLUMN_NAMES);
    const firstOutputMetadata = row.outputs[0]?.metadata;
    for (const key of redteamKeys) {
      let value = firstOutputMetadata?.[key];
      if (key === 'strategyId' && (value === null || value === undefined)) {
        value = 'basic';
      }
      if (value === null || value === undefined) {
        rowValues.push('');
      } else if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      ) {
        rowValues.push(value.toString());
      } else {
        rowValues.push(JSON.stringify(value));
      }
    }
  }

  return rowValues;
}

/**
 * Escape every cell of a CSV row matrix (headers + body) against spreadsheet
 * formula injection (CWE-1236), unless disabled via
 * `PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING`. Numbers and booleans pass through
 * untouched; only string cells are inspected. Applied at the `csvStringify`
 * boundary so `buildCsvHeaders`/`tableRowToCsvValues` stay pure and re-importable
 * CSVs are never produced from un-escaped data.
 */
function escapeCsvRowsForFormulaInjection(
  rows: (string | number | boolean)[][],
  env?: EnvOverrides,
): (string | number | boolean)[][] {
  // Resolve the persisted evaluation config before process.env, matching the
  // environment precedence used by the rest of promptfoo without importing the
  // legacy runtime environment module into this node-layer export path.
  const configuredValue =
    env?.PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING ??
    process.env.PROMPTFOO_DISABLE_CSV_FORMULA_ESCAPING;
  const disableEscaping = ['1', 'true', 'yes', 'yup', 'yeppers'].includes(
    configuredValue?.toLowerCase() ?? '',
  );
  if (disableEscaping) {
    return rows;
  }
  return rows.map((row) =>
    row.map((cell) => (typeof cell === 'string' ? escapeCsvFormula(cell) : cell)),
  );
}

function isNumericCell(value: string): boolean {
  return value.trim() !== '' && Number.isFinite(Number(value));
}

/**
 * Neutralize spreadsheet formula (CSV) injection at eval export time (CWE-1236).
 *
 * Spreadsheet applications execute cells beginning with `=`, `+`, `-`, or `@`
 * as formulas. Exported eval data can contain attacker-controlled model output,
 * variables, and grader comments, and CSV quoting alone does not neutralize
 * those formulas. Prefix dangerous values with the spreadsheet-native text
 * marker while preserving finite signed numbers.
 *
 * Leading whitespace and zero-width characters are ignored when identifying a
 * trigger because spreadsheet applications can strip them before evaluation.
 */
export function escapeCsvFormula(value: string): string {
  if (value.length === 0) {
    return value;
  }

  const unpadded = value.replace(/^[\s\u200B\u200C\u200D]+/, '');
  const firstChar = unpadded[0];
  if (firstChar === undefined) {
    return value;
  }

  const isFormulaTrigger =
    firstChar === '=' ||
    firstChar === '@' ||
    ((firstChar === '-' || firstChar === '+') && !isNumericCell(unpadded));
  return isFormulaTrigger ? `'${value}` : value;
}

/**
 * Generates CSV data from evaluation table data.
 *
 * Column structure per prompt:
 * - Output: Pure LLM output text (no pass/fail prefix)
 * - Status: PASS | FAIL | ERROR
 * - Score: Numeric score (e.g., "1.00")
 * - Named Scores: JSON object with per-assertion scores (e.g., {"clarity": 0.90, "accuracy": 0.85})
 * - Metric: <name>: One dedicated column per distinct per-row named score,
 *   sorted alphabetically by name. Empty when a row has no value for that
 *   metric. Derived metrics are intentionally omitted (they live on the
 *   aggregate prompt metrics, not on individual rows).
 * - Grader Reason: Explanation from the grader
 * - Comment: Additional grader comment
 *
 * This function is the single source of truth for CSV generation,
 * used by both the WebUI export and CLI export.
 *
 * @param table - The evaluation table data
 * @param options - Export options
 * @returns CSV formatted string
 */
export function evalTableToCsv(
  table: { head: { prompts: Prompt[]; vars: string[] }; body: EvaluateTableRow[] },
  options: EvalTableCsvOptions = {},
): string {
  const { env, isRedteam = false } = options;
  const hasDescriptions = table.body.some((row) => row.test.description);

  const namedScoreNamesByPrompt = table.head.prompts.map((_, promptIndex) => {
    const names = new Set<string>();
    for (const row of table.body) {
      collectMetricNames(names, row.outputs[promptIndex]?.namedScores);
    }
    return [...names].sort(compareMetricNames);
  });
  const columnOptions = { hasDescriptions, isRedteam, namedScoreNamesByPrompt };
  const headers = buildCsvHeaders(table.head.vars, table.head.prompts, columnOptions);
  const csvRows = [headers, ...table.body.map((row) => tableRowToCsvValues(row, columnOptions))];

  return csvStringify(escapeCsvRowsForFormulaInjection(csvRows, env));
}

/** Each table owns one column per prompt, even if the whole row is absent. */
function outputColumns(table: TablePageResult, row?: EvaluateTableRow) {
  const outputs = row?.outputs.slice() ?? [];
  outputs.length = table.head.prompts.length;
  return outputs;
}

export function mergeComparisonTables(
  mainEvalId: string,
  mainTable: TablePageResult,
  comparisonData: Array<{ evalId: string; table: TablePageResult }>,
): TablePageResult {
  const promptsFor = (evalId: string, table: TablePageResult) =>
    table.head.prompts.map((prompt) => ({ ...prompt, label: `[${evalId}] ${prompt.label || ''}` }));
  const prompts = [
    ...promptsFor(mainEvalId, mainTable),
    ...comparisonData.flatMap(({ evalId, table }) => promptsFor(evalId, table)),
  ];
  const requested = new Set<number>();
  mainTable.body.forEach((row) => requested.add(row.testIdx));
  const comparisons = comparisonData.map(({ table }) => {
    const rows = new Map<number, EvaluateTableRow>();
    // Keep the first strict-equality match for each requested row. NaN never matches.
    for (let i = 0; i < table.body.length && rows.size < requested.size; i++) {
      const row = table.body[i];
      const testIdx = row.testIdx;
      if (requested.has(testIdx) && !Number.isNaN(testIdx) && !rows.has(testIdx)) {
        rows.set(testIdx, row);
      }
    }
    return { table, rows };
  });

  return {
    head: { prompts, vars: mainTable.head.vars },
    body: mainTable.body.map((row) => {
      const outputs = outputColumns(mainTable, row);
      for (const { table, rows } of comparisons) {
        outputs.push(...outputColumns(table, rows.get(row.testIdx)));
      }
      return { ...row, outputs };
    }),
  };
}

/**
 * Options for streaming CSV export.
 */
export interface StreamCsvOptions {
  /** Omit variable columns from the header and each row. */
  stripTestVars?: boolean;
  /** Whether this is a redteam eval */
  isRedteam?: boolean;
  /** Callback to write a chunk of CSV data */
  write: (data: string) => void | Promise<void>;
}

/**
 * Stream CSV data from an evaluation in batches.
 *
 * This is more memory-efficient for large evaluations as it processes
 * results in batches rather than loading everything into memory.
 *
 * Used by the CLI export (`promptfoo eval -o output.csv`) to maintain
 * consistent CSV format with WebUI exports while handling large datasets.
 *
 * @param eval_ - The evaluation to export
 * @param options - Streaming options including the write callback
 */
export async function streamEvalCsv(eval_: Eval, options: StreamCsvOptions): Promise<void> {
  const { isRedteam = false, write } = options;
  const env = eval_.config?.env;
  const varNames = options.stripTestVars ? [] : eval_.vars;
  const prompts = eval_.prompts;
  const numPrompts = prompts.length;
  // Counts exclude derived metrics. An empty count map is authoritative, but
  // legacy and imported prompts without counts need row-level discovery.
  const legacyMetrics = new Map<number, Set<string>>();
  const namedScoreNamesByPrompt = prompts.map((prompt, index) => {
    const counts = (prompt as CompletedPrompt).metrics?.namedScoresCount;
    if (!counts) {
      legacyMetrics.set(index, new Set());
      return [];
    }
    return Object.keys(counts)
      .filter((name) => (counts[name] ?? 0) > 0)
      .sort(compareMetricNames);
  });

  // A description or metric may appear in the last batch. Retain only names
  // before writing headers. Concurrent writes after this pass can add scores
  // to the JSON cell, but cannot create new columns.
  let hasDescriptions = false;
  for await (const batch of eval_.fetchResultsBatched()) {
    for (const result of batch) {
      if (!hasDescriptions && result.testCase?.description) {
        hasDescriptions = true;
      }
      const names = legacyMetrics.get(result.promptIdx);
      if (names) {
        collectMetricNames(names, result.namedScores);
      }
    }
    if (hasDescriptions && !legacyMetrics.size) {
      break;
    }
  }
  for (const [index, names] of legacyMetrics) {
    namedScoreNamesByPrompt[index] = [...names].sort(compareMetricNames);
  }

  const columnOptions = { hasDescriptions, isRedteam, namedScoreNamesByPrompt };
  const headers = buildCsvHeaders(varNames, prompts, columnOptions);
  await write(csvStringify(escapeCsvRowsForFormulaInjection([headers], env)));

  for await (const batchResults of eval_.fetchResultsBatched(100, { groupByTest: true })) {
    const rows = batchToStreamRows(batchResults, varNames, numPrompts);
    const csvRows = rows.map((row) => tableRowToCsvValues(row, columnOptions));

    if (csvRows.length > 0) {
      await write(csvStringify(escapeCsvRowsForFormulaInjection(csvRows, env)));
    }
  }
}
