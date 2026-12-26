import { stringify as csvStringify } from 'csv-stringify/sync';
import { formatOutputText, sessionFromMetadata } from '../../presentation/evalTableCells';
import { ResultFailureReason } from '../../types/index';
import { buildTableRows } from '../exportToFile';

import type Eval from '../../models/eval';
import type {
  CompletedPrompt,
  EnvOverrides,
  EvalResultsFilterMode,
  EvalTableDTO,
  EvaluateTableRow,
  Prompt,
} from '../../types/index';

/**
 * Type representing the table page result from eval.getTablePage().
 * This differs from EvaluateTable in that it uses Prompt[] instead of CompletedPrompt[].
 */
export type TablePageResult = {
  head: { prompts: Prompt[]; vars: string[] };
  body: EvaluateTableRow[];
};

/**
 * Options for generating CSV from an evaluation.
 */
export interface GenerateEvalCsvOptions {
  /** Filter mode for results (all, passes, failures, errors, highlights) */
  filterMode?: EvalResultsFilterMode;
  /** Search query to filter results */
  searchQuery?: string;
  /** Additional filter conditions */
  filters?: string[];
  /** Comparison eval IDs for side-by-side comparison exports */
  comparisonEvalIds?: string[];
  /**
   * Function to find an eval by ID. Required for comparison exports.
   * Pass Eval.findById when calling from server routes.
   * If not provided, comparison exports will throw an error.
   */
  findEvalById?: (id: string) => Promise<Eval | null | undefined>;
}

/** Options shared by direct table-to-CSV exports. */
export interface EvalTableCsvOptions {
  /** Whether to include redteam metadata columns. */
  isRedteam?: boolean;
  /** Evaluation-level environment overrides, which take precedence over process.env. */
  env?: EnvOverrides;
}

/**
 * Error thrown when a comparison eval is not found.
 */
export class ComparisonEvalNotFoundError extends Error {
  constructor(evalId: string) {
    super(`Comparison eval not found: ${evalId}`);
    this.name = 'ComparisonEvalNotFoundError';
  }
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

export const STRIPPED_TABLE_CELL_PROMPT = '';

export type EvalTableOutputPromptLocation = {
  rowIndex: number;
  outputIndex: number;
  length: number;
};

/**
 * Get the status string for an output
 */
function getOutputStatus(output: EvaluateTableRow['outputs'][0]): 'PASS' | 'FAIL' | 'ERROR' {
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

function addMetricNames(names: Set<string>, scores: Record<string, number> | undefined) {
  if (!scores) {
    return;
  }
  for (const [name, value] of Object.entries(scores)) {
    if (typeof value === 'number' && !Number.isNaN(value)) {
      names.add(name);
    }
  }
}

// Web downloads include only metrics present in the filtered rows.
function collectNamedScoreNamesByPrompt(table: TablePageResult): string[][] {
  return table.head.prompts.map((_, index) => {
    const names = new Set<string>();
    for (const row of table.body) {
      addMetricNames(names, row.outputs[index]?.namedScores);
    }
    return [...names].sort(compareMetricNames);
  });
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
  options: {
    hasDescriptions?: boolean;
    isRedteam?: boolean;
    namedScoreNamesByPrompt?: string[][];
  } = {},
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
  row: EvaluateTableRow,
  options: {
    hasDescriptions?: boolean;
    isRedteam?: boolean;
    namedScoreNamesByPrompt?: string[][];
  } = {},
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
        // The UI may display raw transport errors here. CSV should export only
        // the provider output and report failures in the status column.
        output.error ? formatOutputText(output.response?.output) : output.text || '',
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
    const firstOutputMetadata = row.outputs.find(Boolean)?.metadata;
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

  const namedScoreNamesByPrompt = collectNamedScoreNamesByPrompt(table);
  const columnOptions = { hasDescriptions, isRedteam, namedScoreNamesByPrompt };
  const headers = buildCsvHeaders(table.head.vars, table.head.prompts, columnOptions);
  const csvRows = [headers, ...table.body.map((row) => tableRowToCsvValues(row, columnOptions))];

  return csvStringify(escapeCsvRowsForFormulaInjection(csvRows, env));
}

/**
 * Generate JSON data from evaluation table
 * @param table Evaluation table data
 * @returns JSON object
 */
export function evalTableToJson(table: {
  head: { prompts: Prompt[]; vars: string[] };
  body: EvaluateTableRow[];
}): unknown {
  return table;
}

export function getEvalTableOutputPromptLocationsBySize(
  payload: EvalTableDTO,
): EvalTableOutputPromptLocation[] {
  return payload.table.body
    .flatMap((row, rowIndex) =>
      row.outputs.flatMap((output, outputIndex) =>
        output?.prompt
          ? [
              {
                rowIndex,
                outputIndex,
                length: output.prompt.length,
              },
            ]
          : [],
      ),
    )
    .sort((a, b) => b.length - a.length);
}

function stripEvalTableOutputPrompts(
  payload: EvalTableDTO,
  locationsToStrip: Set<string>,
): EvalTableDTO {
  return {
    ...payload,
    table: {
      ...payload.table,
      body: payload.table.body.map((row, rowIndex) => ({
        ...row,
        outputs: row.outputs.map((output, outputIndex) => {
          if (!output || !locationsToStrip.has(`${rowIndex}:${outputIndex}`)) {
            return output;
          }
          return { ...output, prompt: STRIPPED_TABLE_CELL_PROMPT };
        }),
      })),
    },
  } as EvalTableDTO;
}

export function getEvalTablePromptStrippedPayload(
  payload: EvalTableDTO,
  promptLocations: EvalTableOutputPromptLocation[],
  promptCountToStrip: number,
): EvalTableDTO {
  const locationsToStrip = new Set(
    promptLocations
      .slice(0, promptCountToStrip)
      .map(({ rowIndex, outputIndex }) => `${rowIndex}:${outputIndex}`),
  );
  return stripEvalTableOutputPrompts(payload, locationsToStrip);
}

/**
 * Merges comparison tables with the main table for side-by-side CSV export.
 *
 * @param mainEvalId - The ID of the main evaluation
 * @param mainTable - The main evaluation table
 * @param comparisonData - Array of comparison eval data (eval ID and table)
 * @returns Merged table with all prompts and outputs combined
 */
export function mergeComparisonTables(
  mainEvalId: string,
  mainTable: TablePageResult,
  comparisonData: Array<{ evalId: string; table: TablePageResult }>,
): TablePageResult {
  const tables = [{ evalId: mainEvalId, table: mainTable }, ...comparisonData];
  const prompts = tables.flatMap(({ evalId, table }) =>
    table.head.prompts.map((prompt) => ({ ...prompt, label: `[${evalId}] ${prompt.label || ''}` })),
  );

  // Index the first matching row once instead of searching each comparison for every row.
  const comparisons = comparisonData.map(({ table }) => {
    const rows = new Map<number, EvaluateTableRow>();
    for (const row of table.body) {
      if (!rows.has(row.testIdx)) {
        rows.set(row.testIdx, row);
      }
    }
    return rows;
  });

  return {
    head: { prompts, vars: mainTable.head.vars },
    body: mainTable.body.map((row) => ({
      ...row,
      // Use header widths even when a comparison or a trailing provider is missing.
      outputs: tables.flatMap(({ table }, i) => {
        const match = i === 0 ? row : comparisons[i - 1].get(row.testIdx);
        const cells = match?.outputs ?? [];
        return table.head.prompts.map((_, index) => cells[index]);
      }),
    })),
  };
}

/**
 * High-level function to generate CSV from an evaluation.
 *
 * Used by WebUI for CSV downloads (with or without comparison evals).
 * For CLI exports, use `streamEvalCsv` which is more memory-efficient
 * for large datasets.
 *
 * Both functions use the same underlying formatting (`evalTableToCsv`,
 * `buildCsvHeaders`, `tableRowToCsvValues`) to ensure consistent output.
 *
 * @param eval_ - The evaluation to export
 * @param options - Export options including filters and comparison eval IDs
 * @returns CSV formatted string
 * @throws ComparisonEvalNotFoundError if a comparison eval ID is not found
 * @throws Error if comparison exports requested without findEvalById callback
 */
export async function generateEvalCsv(
  eval_: Eval,
  options: GenerateEvalCsvOptions = {},
): Promise<string> {
  const UNLIMITED_RESULTS = Number.MAX_SAFE_INTEGER;

  // Fetch main table
  const mainTable = await eval_.getTablePage({
    offset: 0,
    limit: UNLIMITED_RESULTS,
    filterMode: options.filterMode,
    searchQuery: options.searchQuery,
    filters: options.filters,
  });

  let finalTable: TablePageResult = mainTable;

  // Handle comparison evals if provided
  if (options.comparisonEvalIds && options.comparisonEvalIds.length > 0) {
    if (!options.findEvalById) {
      throw new Error(
        'findEvalById callback is required for comparison exports. ' +
          'Pass Eval.findById when calling from server routes.',
      );
    }

    const indices = mainTable.body.map((row) => row.testIdx);

    // Fetch comparison evals and their tables
    const comparisonData = await Promise.all(
      options.comparisonEvalIds.map(async (comparisonEvalId) => {
        const comparisonEval = await options.findEvalById!(comparisonEvalId);
        if (!comparisonEval) {
          throw new ComparisonEvalNotFoundError(comparisonEvalId);
        }

        const table = await comparisonEval.getTablePage({
          offset: 0,
          limit: indices.length,
          filterMode: 'all',
          testIndices: indices,
          searchQuery: options.searchQuery,
          filters: options.filters,
        });

        return { evalId: comparisonEval.id, table };
      }),
    );

    // Merge tables for comparison export
    finalTable = mergeComparisonTables(eval_.id, mainTable, comparisonData);
  }

  return evalTableToCsv(finalTable, {
    env: eval_.config.env,
    isRedteam: Boolean(eval_.config.redteam),
  });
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
  const varNames = options.stripTestVars ? [] : [...eval_.vars];
  let needsSessionColumn = !options.stripTestVars && !varNames.includes('sessionId');
  const prompts = eval_.prompts;
  // Positive counts exclude derived metrics. Only legacy prompts without a
  // count map need to discover metric names from individual results.
  const legacyNames = new Map<number, Set<string>>();
  const namedScoreNamesByPrompt = prompts.map((prompt, index) => {
    const counts = prompt.metrics?.namedScoresCount;
    if (!counts) {
      legacyNames.set(index, new Set());
      return [];
    }
    return Object.keys(counts)
      .filter((name) => counts[name] > 0)
      .sort(compareMetricNames);
  });
  let hasDescriptions = false;
  for await (const batch of eval_.fetchResultsBatched()) {
    for (const result of batch) {
      hasDescriptions ||= Boolean(result.testCase?.description);
      if (needsSessionColumn && sessionFromMetadata(result)) {
        varNames.push('sessionId');
        needsSessionColumn = false;
      }
      const names = legacyNames.get(result.promptIdx);
      if (names) {
        addMetricNames(names, result.namedScores);
      }
    }
    if (hasDescriptions && !needsSessionColumn && !legacyNames.size) {
      break;
    }
  }
  for (const [index, names] of legacyNames) {
    namedScoreNamesByPrompt[index] = [...names].sort(compareMetricNames);
  }

  const columnOptions = { hasDescriptions, isRedteam, namedScoreNamesByPrompt };
  const headers = buildCsvHeaders(varNames, prompts, columnOptions);
  await write(csvStringify(escapeCsvRowsForFormulaInjection([headers], env)));

  for await (const batchResults of eval_.fetchResultsBatched(100, { groupByTest: true })) {
    const rows = buildTableRows(batchResults, varNames, prompts.length);
    const csvRows = Array.from(rows.values(), (row) => tableRowToCsvValues(row, columnOptions));

    if (csvRows.length > 0) {
      await write(csvStringify(escapeCsvRowsForFormulaInjection(csvRows, env)));
    }
  }
}
