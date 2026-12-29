import { toUSVString } from 'node:util';

import { and, desc, eq, or, type SQL, sql } from 'drizzle-orm';
import { DEFAULT_QUERY_LIMIT, HUMAN_ASSERTION_TYPE } from '../constants';
import { deleteEvalRecords } from '../database/evalDeletion';
import { getDb } from '../database/index';
import { selectEvalIds } from '../database/selectEvalIds';
import {
  datasetsTable,
  evalResultsTable,
  evalsTable,
  evalsToDatasetsTable,
  evalsToPromptsTable,
  evalsToTagsTable,
  promptsTable,
  tagsTable,
} from '../database/tables';
import { getAuthor } from '../globalConfig/accounts';
import logger from '../logger';
import { PLUGIN_CATEGORIES } from '../redteam/constants';
import { calculateAttackSuccessRate } from '../redteam/metrics';
import { getRiskCategorySeverityMap } from '../redteam/sharedFrontend';
import { getTraceStore } from '../tracing/store';
import {
  type AtomicTestCase,
  type CompletedPrompt,
  type EvalRuntimeOptions,
  type EvalSummary,
  type EvaluateResult,
  type EvaluateStats,
  type EvaluateSummaryV2,
  type EvaluateSummaryV3,
  type EvaluateTable,
  type EvaluateTableRow,
  type Prompt,
  type RepeatStabilitySummary,
  ResultFailureReason,
  type ResultsFile,
  type UnifiedConfig,
} from '../types/index';
import { calculateFilteredMetrics } from '../util/calculateFilteredMetrics';
import { convertResultsToTable } from '../util/convertEvalResultsToTable';
import { randomSequence, sha256 } from '../util/createHash';
import { calculateRepeatStability, RepeatStabilityCalculator } from '../util/eval/repeatStability';
import { convertTestResultsToTableRow } from '../util/exportToFile/index';
import { isNonTransientHttpStatus, NON_TRANSIENT_HTTP_STATUSES } from '../util/fetch/errors';
import invariant from '../util/invariant';
import {
  sanitizeConfigForOutput,
  sanitizeConfigForPersistence,
  sanitizeRuntimeOptions,
} from '../util/sanitizer';
import { getCurrentTimestamp } from '../util/time';
import {
  accumulateGenerationTokenUsage,
  accumulateTokenUsage,
  createEmptyTokenUsage,
} from '../util/tokenUsageUtils';
import {
  configHasCodingAgentVerifier,
  configRequiresTraceRedaction,
  sanitizeRedactionPrompt,
  sanitizeRedactionResult,
  TRACE_REDACTION_ASSERTIONS,
} from '../util/verifierPrivacy';
import {
  invalidateEvaluationCache,
  notifyEvaluationChanged,
  notifyEvaluationsDeleted,
} from './evalMutation';
import {
  getCachedResultsCount,
  getCachedResultsCounts,
  getTotalResultRowCount,
  queryTestIndicesOptimized,
} from './evalPerformance';
import EvalResult, {
  asEvaluateResult,
  getResultIndexKey,
  getStripFlags,
  PROMPTFOO_METADATA_KEY,
  persistRepeatMetadata,
  persistTraceMetadata,
  projectPrompt,
  projectTracesForOutput,
  sanitizeResultForJsonlArtifact,
  stripTraceLinkageFromMetadata,
} from './evalResult';
import { generateIdFromPrompt } from './prompt';

import type { EvalResultsFilterMode, TraceData } from '../types/index';

/**
 * Database query result type interfaces
 * These types ensure type safety for raw SQL queries that don't use Drizzle's query builder
 */

/** Result from COUNT queries using db.get() - count may be null if query fails */
interface FilteredCountRow {
  count: number | null;
}

/** Result from queries selecting test_idx column */
interface TestIndexRow {
  test_idx: number;
}

/** Result from queries selecting distinct metadata or variable keys */
interface MetadataKeyResult {
  key: string;
}

export function createEvalId(createdAt: Date = new Date()) {
  return `eval-${randomSequence(6)}-${createdAt.toISOString().slice(0, 19)}`;
}

type EvalInsertDb = Pick<Awaited<ReturnType<typeof getDb>>, 'insert'>;

export function prepareEvalPrompt(prompt: Prompt) {
  return { id: generateIdFromPrompt(prompt), prompt: prompt.label || prompt.display || prompt.raw };
}

const MAX_EVAL_ID_ATTEMPTS = 8;

export async function insertEval(
  db: EvalInsertDb,
  values: Omit<typeof evalsTable.$inferInsert, 'id'> & { id?: string; createdAt: number },
): Promise<string> {
  const insert = (id: string) => db.insert(evalsTable).values({ ...values, id });
  if (values.id) {
    await insert(values.id).run();
    return values.id;
  }

  const createdAt = new Date(values.createdAt);
  for (let attempt = 0; attempt < MAX_EVAL_ID_ATTEMPTS; attempt++) {
    const id = createEvalId(createdAt);
    const { rowsAffected } = await insert(id).onConflictDoNothing({ target: evalsTable.id });
    if (rowsAffected !== 0) {
      return id;
    }
  }
  throw new Error(
    `Could not generate a unique evaluation ID after ${MAX_EVAL_ID_ATTEMPTS} attempts`,
  );
}

export async function insertEvalPrompts(tx: EvalInsertDb, evalId: string, prompts: Prompt[]) {
  for (const prompt of prompts) {
    const row = prepareEvalPrompt(prompt);
    const promptId = row.id;
    await tx.insert(promptsTable).values(row).onConflictDoNothing().run();
    await tx.insert(evalsToPromptsTable).values({ evalId, promptId }).onConflictDoNothing().run();
    logger.debug(`Inserting prompt ${promptId}`);
  }
}

export async function insertEvalDatasetAndTags(
  tx: EvalInsertDb,
  evalId: string,
  dataset: typeof datasetsTable.$inferInsert,
  config: Partial<UnifiedConfig>,
) {
  const insert = tx.insert(datasetsTable).values(dataset);
  if (configHasCodingAgentVerifier(config)) {
    // Upgrade an older unsanitized copy in place without changing its identity or creation time.
    await insert
      .onConflictDoUpdate({ target: datasetsTable.id, set: { tests: sql`excluded.tests` } })
      .run();
  } else {
    await insert.onConflictDoNothing().run();
  }
  await tx
    .insert(evalsToDatasetsTable)
    .values({ evalId, datasetId: dataset.id })
    .onConflictDoNothing()
    .run();
  logger.debug(`Inserting dataset ${dataset.id}`);

  await insertEvalTags(tx, evalId, config.tags);
}

async function insertEvalTags(tx: EvalInsertDb, evalId: string, tags: UnifiedConfig['tags']) {
  for (const [name, value] of Object.entries(tags ?? {})) {
    const tagId = sha256(`${name}:${value}`);
    await tx.insert(tagsTable).values({ id: tagId, name, value }).onConflictDoNothing().run();
    await tx.insert(evalsToTagsTable).values({ evalId, tagId }).onConflictDoNothing().run();
    logger.debug(`Inserting tag ${tagId}`);
  }
}

/** Result from queries extracting variable keys with eval IDs */
export interface VarKeyWithEvalIdResult extends VarKeyResult {
  eval_id: string;
}

/** Result from queries extracting variable keys */
export interface VarKeyResult {
  key: string;
}

/**
 * Escapes a key for use in a JSON path expression.
 * Handles backslashes and double quotes which have special meaning in JSON paths.
 */
export function escapeJsonPathKey(key: string): string {
  return key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Builds a JSON path for use as a bound SQLite json_extract() parameter.
 *
 * The field name still needs JSON-path escaping so special characters remain
 * inside the quoted key. SQL safety comes from passing the returned path through
 * Drizzle's `sql` templates as a value, never as raw SQL.
 */
export function buildSafeJsonPath(field: string): string {
  return `$."${escapeJsonPathKey(field)}"`;
}

/**
 * Represents a filter condition with its associated logic operator.
 */
export interface FilterConditionWithOperator {
  condition: SQL<unknown>;
  logicOperator: string;
}

/**
 * Combines multiple filter conditions using their associated logic operators (AND/OR).
 *
 * @param filterConditions - Array of conditions with their logic operators
 * @returns A single SQL fragment combining all conditions, or null if empty
 */
export function combineFilterConditions(
  filterConditions: FilterConditionWithOperator[],
): SQL<unknown> | null {
  if (filterConditions.length === 0) {
    return null;
  }

  if (filterConditions.length === 1) {
    return filterConditions[0].condition;
  }

  return filterConditions.reduce((acc, { condition: cond, logicOperator }, idx) => {
    if (idx === 0) {
      return cond;
    }
    // Filters arrive as unvalidated JSON from the query string, and the UI sends
    // lowercase 'or'/'and'. Anything that isn't a recognized OR falls back to AND.
    const isOr = typeof logicOperator === 'string' && logicOperator.toUpperCase() === 'OR';
    return isOr ? sql`${acc} OR ${cond}` : sql`${acc} AND ${cond}`;
  }, filterConditions[0].condition);
}

// Legacy rows can contain private provider metadata. The filter menus query JSON
// directly, without passing through EvalResult's projection. Include nested assertions.
const privateTypes = sql.join(
  [...TRACE_REDACTION_ASSERTIONS].flatMap((id) => {
    const name = id.replace('promptfoo:redteam:', '');
    return [id, name, `not-${id}`, `not-${name}`].map((type) => sql`${type}`);
  }),
  sql`, `,
);
const publicTest = sql`
  CASE WHEN json_valid(eval_results.metadata) THEN
    coalesce(json_extract(eval_results.metadata, '$.privatePrompts'), 0) != 1
    AND coalesce(json_extract(eval_results.metadata, '$.pluginId'), '') NOT IN (${privateTypes})
  ELSE 1 END
  AND coalesce(json_extract(test_case, '$.metadata.privatePrompts'), 0) != 1
  AND coalesce(json_extract(test_case, '$.metadata.pluginId'), '') NOT IN (${privateTypes})
  AND NOT EXISTS (
    SELECT 1 FROM json_tree(test_case, '$.assert')
    WHERE key = 'type' AND atom IN (${privateTypes})
  )
  AND NOT EXISTS (
    SELECT 1 FROM json_tree(CASE WHEN json_valid(grading_result) THEN grading_result END)
    WHERE (key IN ('type', 'pluginId') AND atom IN (${privateTypes}))
      OR (key = 'privatePrompts' AND atom = 1)
  )
`;

// Legacy result rows may omit a verifier marker inherited from the suite.
// Trust the stored policy even when a caller supplies only an ID or partial config.
async function publicEvalIds(ids: string[]): Promise<SQL> {
  const db = await getDb();
  const rows = await db
    .select({ id: evalsTable.id, config: evalsTable.config })
    .from(evalsTable)
    .where(sql`${evalsTable.id} IN ${selectEvalIds(ids)}`)
    .all();
  return selectEvalIds(
    rows.filter((row) => !configRequiresTraceRedaction(row.config)).map((row) => row.id),
  );
}

export class EvalQueries {
  static async getVarsFromEvals(evals: readonly { id: string; config?: Partial<UnifiedConfig> }[]) {
    // Imports can use arbitrary IDs, including names such as 'constructor'.
    const vars: Record<string, string[]> = Object.create(null);
    if (evals.length === 0) {
      return vars;
    }

    const db = await getDb();
    const ids = await publicEvalIds(
      evals.filter((e) => !configRequiresTraceRedaction(e.config)).map((e) => e.id),
    );
    // Some imports contain file references or serialized objects under vars.
    // Flag 2 accepts the same JSON text (including JSON5) that json_each parses.
    const rows = await db.all<VarKeyWithEvalIdResult>(sql`
      WITH cases AS (
        SELECT eval_id, json_extract(test_case, '$.vars') AS vars
        FROM eval_results
        WHERE eval_id IN ${ids} AND ${publicTest}
      )
      SELECT DISTINCT cases.eval_id, j.key
      FROM cases, json_each(CASE WHEN json_valid(cases.vars, 2) THEN cases.vars END) AS j
      WHERE typeof(j.key) = 'text'
    `);
    for (const { eval_id, key } of rows) {
      (vars[eval_id] ??= []).push(key);
    }
    // Legacy evals have no persisted display order.
    for (const keys of Object.values(vars)) {
      keys.sort();
    }
    return vars;
  }

  static async getVarsFromEval(evalId: string) {
    const vars = await EvalQueries.getVarsFromEvals([{ id: evalId }]);
    return vars[toUSVString(evalId)] ?? [];
  }

  static async setVars(evalId: string, vars: string[]) {
    const db = await getDb();
    try {
      await db.update(evalsTable).set({ vars }).where(eq(evalsTable.id, evalId)).run();
    } catch (e) {
      logger.error(`Error setting vars: ${vars} for eval ${evalId}: ${e}`);
    }
  }

  static async getMetadataKeysFromEval(
    evalId: string,
    comparisonEvalIds: string[] = [],
  ): Promise<string[]> {
    const db = await getDb();
    try {
      // Combine primary eval ID with comparison eval IDs
      const allEvalIds = await publicEvalIds([evalId, ...comparisonEvalIds]);

      // Use json_valid() to filter out malformed JSON and add LIMIT for DoS protection
      const query = sql`
        SELECT DISTINCT j.key FROM (
          SELECT metadata FROM eval_results
          WHERE eval_id IN ${allEvalIds}
            AND ${publicTest}
            AND metadata IS NOT NULL
            AND metadata != '{}'
            AND json_valid(metadata)
          LIMIT 10000
        ) t, json_each(t.metadata) j
        ORDER BY j.key
        LIMIT 1000
      `;
      const results = await db.all<MetadataKeyResult>(query);
      // `__promptfoo` is a reserved internal namespace (e.g. trace linkage). Don't expose
      // it through the metadata-keys API — pair this with the value-side filter below.
      return results.map((r) => r.key).filter((key) => key !== PROMPTFOO_METADATA_KEY);
    } catch (error) {
      // Log error but return empty array to prevent breaking the UI
      logger.error(
        `Error fetching metadata keys for eval ${evalId} and comparisons [${comparisonEvalIds.join(', ')}]: ${error}`,
      );
      return [];
    }
  }

  /**
   * Queries all unique metadata values for a given metadata key.
   * @param evalId - The ID of the eval to get the metadata values from.
   * @param key - The key of the metadata to get the values from.
   * @returns An array of unique metadata values.
   */
  static async getMetadataValuesFromEval(evalId: string, key: string): Promise<string[]> {
    const db = await getDb();
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      return [];
    }
    // `__promptfoo` is a reserved internal namespace (e.g. trace linkage). Don't expose
    // it through the metadata-values API even though it lives in the same JSON column.
    if (
      trimmedKey === PROMPTFOO_METADATA_KEY ||
      trimmedKey.startsWith(`${PROMPTFOO_METADATA_KEY}.`)
    ) {
      return [];
    }

    try {
      const jsonPath = buildSafeJsonPath(trimmedKey);

      const query = sql`
        SELECT DISTINCT
          json_extract(${evalResultsTable.metadata}, ${jsonPath}) AS value
        FROM ${evalResultsTable}
        WHERE ${evalResultsTable.evalId} IN ${await publicEvalIds([evalId])}
          AND ${publicTest}
          AND ${evalResultsTable.metadata} IS NOT NULL
          AND ${evalResultsTable.metadata} != '{}'
          AND json_valid(${evalResultsTable.metadata})
          AND json_extract(${evalResultsTable.metadata}, ${jsonPath}) IS NOT NULL
        ORDER BY value
        LIMIT 1000
      `;

      const rows = await db.all<{ value: string }>(query);
      const values = rows
        .map(({ value }) => String(value).trim())
        .filter((value) => value.length > 0);

      return Array.from(new Set(values));
    } catch (error) {
      logger.error(
        `Error fetching metadata values for eval ${evalId} and key ${trimmedKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}

// Older imports may record the privacy assertion only on the suite or its test catalog.
function inheritsPrivacy(testCase: AtomicTestCase, config: Partial<UnifiedConfig>): boolean {
  return (
    (!testCase?.options?.disableDefaultAsserts &&
      configRequiresTraceRedaction(config.defaultTest)) ||
    (!testCase?.assert?.length && configRequiresTraceRedaction([config.tests, config.scenarios]))
  );
}

function projectRow<T extends { testIdx: number; testCase: AtomicTestCase }>(
  result: T,
  config: Partial<UnifiedConfig>,
): T {
  const { testCase } = result;
  if (inheritsPrivacy(testCase, config)) {
    result = {
      ...result,
      testCase: {
        ...testCase,
        metadata: { ...testCase?.metadata, privatePrompts: true },
      },
    };
  }
  return sanitizeRedactionResult(result);
}

export function projectEvalResult(row: EvalResult, config: Partial<UnifiedConfig>): EvalResult {
  const projected = projectRow(row, config);
  return projected === row
    ? row
    : new EvalResult({
        ...projected,
        response: projected.response ?? null,
        evalId: row.evalId,
        persisted: row.persisted,
      });
}

function importedRow(row: EvalResult, config: Partial<UnifiedConfig>, evalId: string) {
  const result = projectRow(row, config);
  return {
    ...result,
    evalId,
    metadata: persistTraceMetadata(
      persistRepeatMetadata(result.metadata, result.repeatIndex, result.repeatGroupId),
      result.traceId,
      result.evaluationId,
    ),
  };
}

function count(value: number) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Catalog metrics can contain copies of provider-reported numbers and grader-defined labels.
function redactCatalogPrompt<T extends Prompt>(prompt: T): T {
  const projected = sanitizeRedactionPrompt(prompt);
  const metrics = (prompt as Partial<CompletedPrompt>).metrics;
  if (!metrics) {
    return projected;
  }
  const testPassCount = count(metrics.testPassCount);
  return {
    ...projected,
    metrics: {
      score: testPassCount,
      testPassCount,
      testFailCount: count(metrics.testFailCount),
      testErrorCount: count(metrics.testErrorCount),
      assertPassCount: count(metrics.assertPassCount),
      assertFailCount: count(metrics.assertFailCount),
      namedScores: {},
      namedScoresCount: {},
      cost: 0,
      totalLatencyMs: 0,
      tokenUsage: createEmptyTokenUsage(),
    },
  };
}

/**
 * A result index counts expanded tests. It cannot identify an input in the
 * original catalog after repeats, filters, variable expansion or scenarios.
 * Keep the source tests for dataset identity and project their inputs on save.
 */
export function configForLegacyResults(
  config: Partial<UnifiedConfig>,
  summary: { results?: readonly unknown[]; table?: EvaluateSummaryV2['table'] },
): Partial<UnifiedConfig> {
  if (
    configRequiresTraceRedaction(config) ||
    (Array.isArray(summary.results)
      ? summary.results.some(configRequiresTraceRedaction)
      : configRequiresTraceRedaction(summary.results)) ||
    summary.table?.body?.some(configRequiresTraceRedaction)
  ) {
    return {
      ...config,
      // Never open external defaults from imports. Their checks may apply to
      // every row that did not explicitly disable inherited assertions.
      ...(typeof config.defaultTest === 'string' && {
        defaultTest: { metadata: { privatePrompts: true } },
      }),
      metadata: { ...config.metadata, privatePrompts: true, privateTestCatalog: true },
    };
  }
  return config;
}

/** Legacy summaries duplicate results in table cells; redact both public copies together. */
export function sanitizeLegacyResults(
  summary: EvaluateSummaryV2,
  config: Partial<UnifiedConfig> = {},
): EvaluateSummaryV2 {
  const table = summary.table;
  const promptCount = table?.head?.prompts?.length || 1;
  const verifierTests = new Map<number, AtomicTestCase>();
  const privateTestCatalog = configRequiresTraceRedaction([config.tests, config.scenarios]);
  const declaredRows = new Map<number, boolean>();
  const disabledDefaults = new Set<number>();
  const defaults = typeof config.defaultTest === 'object' ? config.defaultTest : undefined;
  let defaultTest = configHasCodingAgentVerifier(defaults) ? defaults : undefined;
  const remember = (testIdx: number, test?: AtomicTestCase, row?: unknown) => {
    if (privateTestCatalog) {
      declaredRows.set(testIdx, declaredRows.get(testIdx) || Boolean(test?.assert?.length));
    }
    if (row && !configRequiresTraceRedaction(test) && configRequiresTraceRedaction(row)) {
      test = { ...test, metadata: { ...test?.metadata, privatePrompts: true } };
    }
    if (test?.options?.disableDefaultAsserts === true) {
      disabledDefaults.add(testIdx);
    }
    if (
      test &&
      configHasCodingAgentVerifier(test) &&
      (!configRequiresTraceRedaction(verifierTests.get(testIdx)) ||
        configRequiresTraceRedaction(test))
    ) {
      verifierTests.set(testIdx, test);
    }
  };
  if (!privateTestCatalog && Array.isArray(config.tests)) {
    config.tests.forEach((test, index) => {
      if (test && typeof test === 'object' && !('path' in test)) {
        remember(index, test as AtomicTestCase);
      }
    });
  }
  for (const [index, row] of (table?.body ?? []).entries()) {
    const testIdx = row.testIdx ?? index;
    remember(testIdx, row.test);
    for (const output of row.outputs ?? []) {
      // Legacy tables keep empty cells so prompt indices stay aligned.
      if (output != null) {
        remember(testIdx, output.testCase, output);
      }
    }
  }
  const rows = Array.isArray(summary.results) ? summary.results : [];
  for (const [index, result] of rows.entries()) {
    remember(result.testIdx ?? Math.floor(index / promptCount), result.testCase, result);
  }
  // Expanded indices cannot recover ownership from the source catalog. If none of a
  // row's copies declares assertions, omit its content rather than guess its owner.
  for (const [testIdx, declared] of declaredRows) {
    if (!declared) {
      const test = verifierTests.get(testIdx);
      verifierTests.set(testIdx, {
        ...test,
        metadata: { ...test?.metadata, privatePrompts: true },
      });
    }
  }
  // Catalogs can be populated before any row succeeds, including unused prompt columns.
  const privateCatalog =
    configRequiresTraceRedaction(config) ||
    [...verifierTests.values()].some(configRequiresTraceRedaction);
  if (!defaultTest && verifierTests.size === 0) {
    // Older imports sometimes retain only the suite marker, with no row ownership.
    if (!privateCatalog) {
      return summary;
    }
    defaultTest = { metadata: { privatePrompts: true } };
  }
  const redact = <T extends { testCase?: AtomicTestCase }>(value: T, testIdx: number): T => {
    const rowTest = verifierTests.get(testIdx);
    const rowDefault = disabledDefaults.has(testIdx) ? undefined : defaultTest;
    const inherited = configRequiresTraceRedaction(rowDefault)
      ? rowDefault
      : (rowTest ?? rowDefault);
    const testCase = value.testCase;
    if (!inherited) {
      return value;
    }
    return sanitizeResultForJsonlArtifact({
      ...value,
      testCase: {
        ...inherited,
        ...testCase,
        ...(configRequiresTraceRedaction(inherited) && {
          metadata: { ...testCase?.metadata, privatePrompts: true },
        }),
        assert:
          configHasCodingAgentVerifier(testCase) &&
          (configRequiresTraceRedaction(testCase) || !configRequiresTraceRedaction(inherited))
            ? testCase!.assert
            : [...(inherited.assert ?? []), ...(testCase?.assert ?? [])],
      },
    });
  };
  const results = rows.map((result, index) =>
    redact(result, result.testIdx ?? Math.floor(index / promptCount)),
  );
  const body = table?.body?.map((row, index) => {
    const testIdx = row.testIdx ?? index;
    if ((!defaultTest || disabledDefaults.has(testIdx)) && !verifierTests.has(testIdx)) {
      return row;
    }
    const projected = redact(
      {
        testCase: row.test,
        vars: Object.fromEntries((table.head?.vars ?? []).map((name, i) => [name, row.vars?.[i]])),
      },
      testIdx,
    );
    return {
      ...(configRequiresTraceRedaction(projected.testCase) ? { testIdx } : row),
      test: projected.testCase,
      vars: row.vars?.map((_, i) => projected.vars[table.head?.vars?.[i]] ?? ''),
      outputs: row.outputs?.map((output) => {
        if (output == null) {
          return output;
        }
        const redacted = redact({ ...output, prompt: { raw: output.prompt } }, testIdx);
        const privateResponse = configRequiresTraceRedaction(redacted.testCase);
        return {
          ...redacted,
          prompt: redacted.prompt.raw,
          ...(privateResponse && {
            pass: output.pass,
            provider: '[provider omitted]',
            text: '[Response omitted for trace/artifact redaction.]',
            audio: undefined,
            video: undefined,
            images: undefined,
          }),
        };
      }),
    };
  });
  if (!privateCatalog) {
    return { ...summary, results, table: table && { ...table, body } };
  }
  // Legacy summaries may include unowned traces, metadata or future fields.
  // Build the private envelope from public fields only.
  const timestamp = Date.parse(summary.timestamp);
  return {
    version: count(summary.version),
    timestamp: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '',
    stats: {
      successes: count(summary.stats?.successes),
      failures: count(summary.stats?.failures),
      errors: count(summary.stats?.errors),
      tokenUsage: createEmptyTokenUsage(),
    },
    ...('prompts' in summary &&
      Array.isArray(summary.prompts) && {
        prompts: summary.prompts.map(redactCatalogPrompt),
      }),
    results,
    table: table && {
      head: {
        prompts: table.head?.prompts?.map(redactCatalogPrompt),
        vars: (table.head?.vars ?? []).map((_, i) => `Variable ${i + 1}`),
      },
      body,
    },
  };
}

export default class Eval {
  id: string;
  createdAt: number;
  author: string | null;
  config: Partial<UnifiedConfig>;
  // If these are empty, you need to call loadResults(). We don't load them by default to save memory.
  results: EvalResult[];
  datasetId?: string;
  prompts: CompletedPrompt[];
  #oldResults?: EvaluateSummaryV2;

  get oldResults() {
    return this.#oldResults;
  }

  set oldResults(results: EvaluateSummaryV2 | undefined) {
    if (results) {
      this.config = configForLegacyResults(this.config, results);
    }
    this.#oldResults = results && sanitizeLegacyResults(results, this.config);
  }

  persisted: boolean;
  #vars: string[] = [];

  // Keys supplied by imported results can themselves reproduce private values.
  get vars() {
    return configRequiresTraceRedaction(this.config) ? [] : this.#vars;
  }

  set vars(names: string[]) {
    this.#vars = configRequiresTraceRedaction(this.config) ? [] : names;
  }

  _resultsLoaded: boolean = false;
  runtimeOptions?: EvalRuntimeOptions;
  _shared: boolean = false;
  resultPersistenceFailed: boolean = false;
  /**
   * The first non-transient HTTP status among the rows added in this run. It stands in for
   * the database when that cannot be queried afterwards.
   */
  private observedTargetErrorStatus?: number;
  private failedResults = new Map<string, EvaluateResult>();
  // Reconstructed EvalResults for rows that failed to persist, cached so comparison
  // assertions reuse the SAME instance across passes (select-best then max-score).
  // Persisted rows compose successive comparison grading via the DB round-trip
  // (mutate -> save -> re-fetch); failed rows have no DB copy, so the shared in-memory
  // instance is what lets later grading build on earlier grading instead of a stale row.
  private failedEvalResults = new Map<string, EvalResult>();
  private finalJsonlResults = new Map<string, EvaluateResult>();
  private observedRepeatedResults = false;
  /** Total wall-clock duration. For redteam evals: generationDurationMs + evaluationDurationMs.
   *  For non-redteam evals: equals evaluationDurationMs (generation phase is N/A). */
  durationMs?: number;
  /** Time spent generating adversarial test cases (redteam only). */
  generationDurationMs?: number;
  /** Time spent running the evaluation phase. */
  evaluationDurationMs?: number;

  /**
   * The shareable URL for this evaluation, if it has been shared.
   * Set by the evaluate() function when sharing is enabled.
   */
  shareableUrl?: string;

  static async latest() {
    const db = await getDb();
    const db_results = await db
      .select({
        id: evalsTable.id,
      })
      .from(evalsTable)
      .orderBy(desc(evalsTable.createdAt))
      .limit(1);

    if (db_results.length === 0) {
      return undefined;
    }

    return await Eval.findById(db_results[0].id);
  }

  static async findById(id: string) {
    const db = await getDb();

    const evalData = await db.select().from(evalsTable).where(eq(evalsTable.id, id)).all();

    if (evalData.length === 0) {
      return undefined;
    }

    const datasetResults = await db
      .select({
        datasetId: evalsToDatasetsTable.datasetId,
      })
      .from(evalsToDatasetsTable)
      .where(eq(evalsToDatasetsTable.evalId, id))
      .limit(1)
      .all();

    const eval_ = evalData[0];
    const datasetId = datasetResults[0]?.datasetId;

    // Extract duration fields from results column (for V4 evals)
    // Validate that values are finite non-negative numbers to guard against corrupted data
    const resultsObj = eval_.results as Record<string, unknown> | undefined;

    const validateDuration = (raw: unknown): number | undefined =>
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;

    const rawDurationMs = validateDuration(resultsObj?.['durationMs']);
    const generationDurationMs = validateDuration(resultsObj?.['generationDurationMs']);
    const evaluationDurationMs = validateDuration(resultsObj?.['evaluationDurationMs']);
    // Recompute total if only split fields exist (defensive against partial writes)
    const durationMs =
      rawDurationMs ??
      (generationDurationMs != null || evaluationDurationMs != null
        ? (generationDurationMs ?? 0) + (evaluationDurationMs ?? 0)
        : undefined);

    const evalInstance = new Eval(eval_.config, {
      id: eval_.id,
      createdAt: new Date(eval_.createdAt),
      author: eval_.author,
      description: eval_.description || undefined,
      prompts: eval_.prompts || [],
      datasetId,
      persisted: true,
      vars: eval_.vars || [],
      runtimeOptions: eval_.runtimeOptions ?? undefined,
      durationMs,
      generationDurationMs,
      evaluationDurationMs,
    });
    if (eval_.results && 'table' in eval_.results) {
      evalInstance.oldResults = eval_.results as EvaluateSummaryV2;
    }

    // backfill vars
    if (!eval_.vars?.length && !configRequiresTraceRedaction(evalInstance.config)) {
      const vars = await EvalQueries.getVarsFromEval(id);
      evalInstance.setVars(vars);
      await EvalQueries.setVars(id, vars);
    }

    return evalInstance;
  }

  static async getMany(limit: number = DEFAULT_QUERY_LIMIT): Promise<Eval[]> {
    const db = await getDb();
    const evals = await db
      .select({
        id: evalsTable.id,
        createdAt: evalsTable.createdAt,
        author: evalsTable.author,
        description: evalsTable.description,
        config: evalsTable.config,
        prompts: evalsTable.prompts,
        datasetId: evalsToDatasetsTable.datasetId,
      })
      .from(evalsTable)
      .leftJoin(evalsToDatasetsTable, eq(evalsToDatasetsTable.evalId, evalsTable.id))
      .limit(limit)
      .orderBy(desc(evalsTable.createdAt))
      .all();
    return evals.map(
      (e) =>
        new Eval(e.config, {
          id: e.id,
          createdAt: new Date(e.createdAt),
          author: e.author,
          description: e.description || undefined,
          datasetId: e.datasetId ?? undefined,
          prompts: e.prompts || [],
          persisted: true,
        }),
    );
  }

  static async create(
    config: Partial<UnifiedConfig>,
    renderedPrompts: Prompt[], // The config doesn't contain the actual prompts, so we need to pass them in separately
    opts?: {
      id?: string;
      createdAt?: Date;
      author?: string | null;
      // Be wary, this is EvalResult[] and not EvaluateResult[]
      results?: EvalResult[];
      vars?: string[];
      runtimeOptions?: EvalRuntimeOptions;
      completedPrompts?: CompletedPrompt[];
      /** Resolved tests may require privacy even when config.tests only references a file. */
      privatePrompts?: boolean;
      durationMs?: number;
      generationDurationMs?: number;
      evaluationDurationMs?: number;
    },
  ): Promise<Eval> {
    const createdAt = opts?.createdAt || new Date();
    // Callers that resolve the author themselves (CLI/programmatic eval, import)
    // pass it explicitly — honor that value. Only fall back to the global
    // resolution chain when the caller did not provide one at all.
    const author = opts && 'author' in opts ? (opts.author ?? null) : getAuthor();
    const db = await getDb();

    const datasetId = sha256(JSON.stringify(config.tests || []));
    if (opts?.results?.length) {
      config = configForLegacyResults(config, { results: opts.results });
    }
    if (opts?.privatePrompts) {
      config = { ...config, metadata: { ...config.metadata, privatePrompts: true } };
    }
    const privatePrompts = configRequiresTraceRedaction(config);
    const persistedConfig = sanitizeConfigForPersistence(config);

    const durationResults = {
      ...(opts?.durationMs !== undefined && { durationMs: opts.durationMs }),
      ...(opts?.generationDurationMs !== undefined && {
        generationDurationMs: opts.generationDurationMs,
      }),
      ...(opts?.evaluationDurationMs !== undefined && {
        evaluationDurationMs: opts.evaluationDurationMs,
      }),
    };

    const evalId = await db.transaction(async (tx) => {
      const id = await insertEval(tx, {
        id: opts?.id,
        createdAt: createdAt.getTime(),
        author,
        description: persistedConfig.description,
        config: persistedConfig,
        results: durationResults,
        vars: privatePrompts ? [] : opts?.vars || [],
        runtimeOptions: sanitizeRuntimeOptions(opts?.runtimeOptions),
        prompts: privatePrompts
          ? (opts?.completedPrompts?.map(redactCatalogPrompt) ?? [])
          : (opts?.completedPrompts ?? []),
        isRedteam: config.redteam !== undefined,
      });

      await insertEvalPrompts(
        tx,
        id,
        privatePrompts ? renderedPrompts.map(redactCatalogPrompt) : renderedPrompts,
      );

      if (opts?.results && opts.results.length > 0) {
        const res = await tx
          .insert(evalResultsTable)
          .values(
            opts.results.map((row) => ({
              ...importedRow(row, config, id),
              id: crypto.randomUUID(),
            })),
          )
          .run();
        logger.debug(`Inserted ${res.rowsAffected} eval results`);
      }

      await insertEvalDatasetAndTags(
        tx,
        id,
        { id: datasetId, tests: persistedConfig.tests },
        persistedConfig,
      );
      return id;
    });

    invalidateEvaluationCache(evalId);

    return new Eval(config, {
      id: evalId,
      author,
      createdAt,
      persisted: true,
      runtimeOptions: sanitizeRuntimeOptions(opts?.runtimeOptions),
      durationMs: opts?.durationMs,
      generationDurationMs: opts?.generationDurationMs,
      evaluationDurationMs: opts?.evaluationDurationMs,
    });
  }

  constructor(
    config: Partial<UnifiedConfig>,
    opts?: {
      id?: string;
      createdAt?: Date;
      author?: string | null;
      description?: string;
      prompts?: CompletedPrompt[];
      datasetId?: string;
      persisted?: boolean;
      vars?: string[];
      runtimeOptions?: EvalRuntimeOptions;
      durationMs?: number;
      generationDurationMs?: number;
      evaluationDurationMs?: number;
    },
  ) {
    const createdAt = opts?.createdAt || new Date();
    this.createdAt = createdAt.getTime();
    this.id = opts?.id || createEvalId(createdAt);
    this.author = opts?.author ?? null;
    this.config = config;
    if (opts?.description !== undefined && config?.description == null) {
      this.description = opts.description;
    }
    this.results = [];
    this.prompts = opts?.prompts || [];
    if (configRequiresTraceRedaction(config)) {
      this.prompts = this.prompts.map(redactCatalogPrompt);
    }
    this.datasetId = opts?.datasetId;
    this.persisted = opts?.persisted || false;
    this._resultsLoaded = false;
    this.vars = opts?.vars || [];
    this.runtimeOptions = opts?.runtimeOptions;
    this.durationMs = opts?.durationMs;
    this.generationDurationMs = opts?.generationDurationMs;
    this.evaluationDurationMs = opts?.evaluationDurationMs;
  }

  get description(): string | undefined {
    return this.config?.description;
  }

  set description(value: string | undefined) {
    this.config = { ...this.config, description: value };
  }

  version() {
    /**
     * Version 3 is the denormalized version of where the table and results are stored on the eval object.
     * Version 4 is the normalized version where the results are stored in another database table and the table for visualization is generated by the app.
     */
    return this.oldResults && 'table' in this.oldResults ? 3 : 4;
  }

  useOldResults() {
    return this.version() < 4;
  }

  setTable(table: EvaluateTable) {
    invariant(this.version() < 4, 'Eval is not version 3');
    invariant(this.oldResults, 'Old results not found');
    this.oldResults = { ...this.oldResults, table };
  }

  async save() {
    const db = await getDb();
    const config = sanitizeConfigForPersistence(this.config);
    const updateObj: Record<string, unknown> = {
      config,
      isRedteam: this.config.redteam !== undefined,
      prompts: this.useOldResults() ? this.prompts : this.getPrompts(),
      description: config.description ?? null,
      author: this.author,
      updatedAt: getCurrentTimestamp(),
      vars: Array.from(this.vars),
      runtimeOptions: sanitizeRuntimeOptions(this.runtimeOptions),
    };

    if (this.useOldResults()) {
      invariant(this.oldResults, 'Old results not found');
      const legacy = sanitizeLegacyResults(this.oldResults, this.config);
      updateObj.results = legacy;
      // Ordinary legacy runs resume from their saved provider columns. For
      // verifier runs only persist the sanitized table's catalog.
      if (legacy !== this.oldResults) {
        updateObj.prompts = legacy.table?.head.prompts || [];
      }
    } else if (
      this.durationMs !== undefined ||
      this.generationDurationMs !== undefined ||
      this.evaluationDurationMs !== undefined
    ) {
      // For V4 evals, atomically merge duration fields into the results column
      // using json_set so concurrent save() calls don't clobber each other's keys.
      // Guard against malformed or non-object JSON (arrays, strings, null) in legacy rows.
      let expr: SQL = sql`CASE WHEN json_valid(${evalsTable.results}) AND json_type(${evalsTable.results}) = 'object' THEN ${evalsTable.results} ELSE '{}' END`;
      if (this.durationMs !== undefined) {
        expr = sql`json_set(${expr}, '$.durationMs', ${this.durationMs})`;
      }
      if (this.generationDurationMs !== undefined) {
        expr = sql`json_set(${expr}, '$.generationDurationMs', ${this.generationDurationMs})`;
      }
      if (this.evaluationDurationMs !== undefined) {
        expr = sql`json_set(${expr}, '$.evaluationDurationMs', ${this.evaluationDurationMs})`;
      }
      updateObj.results = expr;
    }
    await db.update(evalsTable).set(updateObj).where(eq(evalsTable.id, this.id)).run();
    notifyEvaluationChanged(this.id);
    this.persisted = true;
  }

  setVars(vars: string[]) {
    this.vars = vars;
  }

  addVar(varName: string) {
    this.vars.push(varName);
  }

  /** Sets the evaluation phase duration and recomputes the total. Called by the evaluator. */
  setDurationMs(durationMs: number) {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    this.evaluationDurationMs = durationMs;
    this.durationMs = (this.generationDurationMs ?? 0) + durationMs;
  }

  /** Sets the generation phase duration and recomputes the total. Called by doRedteamRun. */
  setGenerationDurationMs(durationMs: number) {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    this.generationDurationMs = durationMs;
    this.durationMs = durationMs + (this.evaluationDurationMs ?? 0);
  }

  getPrompts() {
    if (this.useOldResults()) {
      invariant(this.oldResults, 'Old results not found');
      return sanitizeLegacyResults(this.oldResults, this.config).table?.head.prompts || [];
    }
    return configRequiresTraceRedaction(this.config)
      ? this.prompts.map(redactCatalogPrompt)
      : this.prompts;
  }

  async getTable(): Promise<EvaluateTable> {
    if (this.useOldResults()) {
      return (
        (this.oldResults && sanitizeLegacyResults(this.oldResults, this.config).table) || {
          head: { prompts: [], vars: [] },
          body: [],
        }
      );
    }
    return convertResultsToTable(await this.toResultsFile());
  }

  async addResult(result: EvaluateResult) {
    result = projectRow(result, this.config);
    if (result.repeatGroupId !== undefined) {
      this.observedRepeatedResults = true;
    }
    const httpStatus = result.response?.metadata?.http?.status;
    if (
      this.observedTargetErrorStatus === undefined &&
      typeof httpStatus === 'number' &&
      isNonTransientHttpStatus(httpStatus)
    ) {
      this.observedTargetErrorStatus = httpStatus;
    }
    const newResult = await EvalResult.createFromEvaluateResult(this.id, result, {
      persist: this.persisted,
    });
    if (!this.persisted) {
      // We're only going to keep results in memory if the eval isn't persisted in the database
      // This is to avoid memory issues when running large evaluations
      this.results.push(newResult);
    }
    if (this.persisted) {
      // Notify watchers that new results are available, passing the eval ID
      notifyEvaluationChanged(this.id);
    }
  }

  recordFinalJsonlResult(result: EvaluateResult) {
    result = projectRow(result, this.config);
    this.finalJsonlResults.set(getResultIndexKey(result), result);
    if (result.repeatGroupId !== undefined) {
      this.observedRepeatedResults = true;
    }
  }

  // A redirected report may have no prior stream. Comparison grading and
  // final updates take precedence over the original row that failed to save.
  private getRecoveredResults() {
    return new Map<string, EvalResult | EvaluateResult>([
      ...this.failedResults,
      ...this.failedEvalResults,
      ...this.finalJsonlResults,
    ]);
  }

  getFinalJsonlResults() {
    const flags = getStripFlags(this.config.env);
    return Array.from(this.getRecoveredResults().values(), (row) => asEvaluateResult(row, flags));
  }

  async getObservedRepeatStability(): Promise<RepeatStabilitySummary | undefined> {
    // Read final grading from the existing result store. Retaining each raw response
    // here both defeats persisted-eval batching and reports stale comparison verdicts.
    return this.observedRepeatedResults ? this.getRepeatStability() : undefined;
  }

  recordResultPersistenceFailure(result: EvaluateResult) {
    result = projectRow(result, this.config);
    this.resultPersistenceFailed = true;
    const key = getResultIndexKey(result);
    // Keep the row so comparison assertions (max-score / select-best) can still grade the
    // full output set — the DB is missing this row — and the failed row receives canonical
    // grading rather than being emitted in its stale, pre-comparison state.
    this.failedResults.set(key, result);
    // Drop any cached reconstruction so the next comparison rehydrates from this raw row.
    this.failedEvalResults.delete(key);
  }

  hasResultPersistenceFailure(result: Pick<EvaluateResult, 'testIdx' | 'promptIdx'>) {
    return this.failedResults.has(getResultIndexKey(result));
  }

  // Reconstruct in-memory EvalResults for rows that failed to persist for the given test,
  // so the comparison input (which otherwise reads only the database) sees the full set.
  // The reconstruction is cached and reused: when a test has both select-best and max-score,
  // select-best mutates the instance and max-score must build on that mutation rather than
  // re-reading the stale pre-comparison row (which would erase the earlier grading from the
  // finalized artifact). This mirrors how persisted rows compose grading via save() + re-fetch.
  async getFailedResultsByTestIdx(testIdx: number): Promise<EvalResult[]> {
    const reconstructed: EvalResult[] = [];
    for (const [key, row] of this.failedResults) {
      if (row.testIdx !== testIdx) {
        continue;
      }
      let evalResult = this.failedEvalResults.get(key);
      if (!evalResult) {
        evalResult = await EvalResult.createFromEvaluateResult(this.id, row, { persist: false });
        this.failedEvalResults.set(key, evalResult);
      }
      reconstructed.push(evalResult);
    }
    return reconstructed;
  }

  async *fetchResultsBatched(batchSize = 100, { groupByTest = false } = {}) {
    if (!this.persisted) {
      // CSV needs whole tests. Other consumers can stream in completion order.
      const results = groupByTest
        ? [...this.results].sort((a, b) => a.testIdx - b.testIdx)
        : this.results;
      let start = 0;
      while (start < results.length) {
        let end = start + batchSize;
        while (
          groupByTest &&
          end < results.length &&
          results[end].testIdx === results[end - 1].testIdx
        ) {
          end++;
        }
        yield this.projectResults(results.slice(start, end));
        start = end;
      }
      return;
    }

    for await (const batch of EvalResult.findManyByEvalIdBatched(this.id, { batchSize })) {
      yield this.projectResults(batch);
    }
  }

  async getResultsCount(): Promise<number> {
    // Returns distinct test count (unique test cases) - used for UI display
    const rows = this.oldResults?.table?.body;
    return Array.isArray(rows) ? rows.length : getCachedResultsCount(this.id);
  }

  /**
   * Get the total count of all result rows for this eval.
   * Use this when iterating over all results (e.g., for sharing progress).
   * This may be higher than getResultsCount() when there are multiple prompts/providers.
   */
  async getTotalResultRowCount(): Promise<number> {
    return this.persisted ? getTotalResultRowCount(this.id) : this.results.length;
  }

  /**
   * Find a non-transient HTTP error status from evaluation results.
   * Returns the first non-transient status (401, 403, 404, 500, 501) found, or undefined.
   *
   * For persisted evals: Uses efficient O(1) database query with LIMIT 1, and also scans
   * the rows that could not be saved, which the database does not have.
   * For non-persisted evals: Falls back to scanning in-memory results.
   */
  async findTargetErrorStatus(): Promise<number | undefined> {
    // Helper to scan results held in memory
    const scan = (results: Iterable<Pick<EvaluateResult, 'response'>>): number | undefined => {
      for (const result of results) {
        const status = result.response?.metadata?.http?.status;
        if (typeof status === 'number' && isNonTransientHttpStatus(status)) {
          return status;
        }
      }
      return undefined;
    };
    const scanInMemory = () => scan(this.results);

    // For non-persisted evals, scan in-memory results
    if (!this.persisted) {
      return scanInMemory();
    }

    // A row that could not be saved is kept in memory instead. The row that stopped the eval
    // can be one of them, and the query below would not find it.
    const unsavedStatus = scan(this.failedResults.values());

    // For persisted evals, use efficient database query
    try {
      const db = await getDb();

      // Query for any result with a non-transient HTTP status
      // Uses json_extract to access nested metadata.http.status field
      const result = await db
        .select({
          httpStatus: sql<number>`CAST(json_extract(${evalResultsTable.response}, '$.metadata.http.status') AS INTEGER)`,
        })
        .from(evalResultsTable)
        .where(
          and(
            eq(evalResultsTable.evalId, this.id),
            sql`json_extract(${evalResultsTable.response}, '$.metadata.http.status') IN (${sql.join(
              NON_TRANSIENT_HTTP_STATUSES.map((s) => sql`${s}`),
              sql`, `,
            )})`,
          ),
        )
        .limit(1)
        .get();

      return result?.httpStatus ?? unsavedStatus;
    } catch {
      // Fall back to what is held in memory if the database query fails: loaded results,
      // rows that could not be saved, and what the rows added in this run showed.
      return scanInMemory() ?? unsavedStatus ?? this.observedTargetErrorStatus;
    }
  }

  async fetchResultsByTestIdx(testIdx: number) {
    return this.projectResults(await EvalResult.findManyByEvalId(this.id, { testIdx }));
  }

  /**
   * CRITICAL: Builds the WHERE SQL clause for filtering results.
   * This is the single source of truth for all filtering logic.
   * Used by both queryTestIndices() (pagination) and getFilteredMetrics().
   *
   * SECURITY: This method uses Drizzle's sql template strings for parameterized queries
   * to prevent SQL injection. All user-provided values are passed as parameters,
   * not interpolated into the SQL string.
   *
   * Any changes to filter logic MUST be made here to ensure consistency
   * between displayed rows and calculated metrics.
   *
   * @returns SQL fragment (without "WHERE" keyword) that can be used in queries
   */
  private buildFilterWhereSql(opts: {
    filterMode?: EvalResultsFilterMode;
    searchQuery?: string;
    filters?: string[];
  }): SQL<unknown> {
    const mode: EvalResultsFilterMode = opts.filterMode ?? 'all';

    // Build filter conditions as SQL fragments
    const conditions: SQL<unknown>[] = [sql`eval_id = ${this.id}`];

    if (mode === 'errors') {
      conditions.push(sql`failure_reason = ${ResultFailureReason.ERROR}`);
    } else if (mode === 'failures') {
      conditions.push(sql`success = 0 AND failure_reason != ${ResultFailureReason.ERROR}`);
    } else if (mode === 'passes') {
      conditions.push(sql`success = 1`);
    } else if (mode === 'highlights') {
      conditions.push(sql`json_extract(grading_result, '$.comment') LIKE ${'!highlight%'}`);
    } else if (mode === 'user-rated') {
      // Check if componentResults array contains an entry with assertion.type = 'human'
      // Uses EXISTS + json_each for accurate JSON querying (avoids false positives from LIKE)
      conditions.push(sql`
        EXISTS (
          SELECT 1
          FROM json_each(grading_result, '$.componentResults')
          WHERE json_extract(value, '$.assertion.type') = ${HUMAN_ASSERTION_TYPE}
        )
      `);
    }

    // Add filters
    if (opts.filters && opts.filters.length > 0) {
      const filterConditions: FilterConditionWithOperator[] = [];

      opts.filters.forEach((filter) => {
        let parsedFilter: unknown;
        try {
          parsedFilter = JSON.parse(filter);
        } catch {
          logger.warn('Ignoring malformed eval filter JSON');
          return;
        }
        if (!parsedFilter || typeof parsedFilter !== 'object' || Array.isArray(parsedFilter)) {
          logger.warn('Ignoring invalid eval filter');
          return;
        }
        const { logicOperator, type, operator, value, field } = parsedFilter as Record<
          string,
          unknown
        >;
        if (
          typeof type !== 'string' ||
          typeof operator !== 'string' ||
          (logicOperator !== undefined && typeof logicOperator !== 'string') ||
          (field !== undefined && typeof field !== 'string') ||
          (value !== undefined && typeof value !== 'string' && typeof value !== 'number')
        ) {
          logger.warn('Ignoring invalid eval filter fields');
          return;
        }
        let condition: SQL<unknown> | null = null;

        if (type === 'metric') {
          // For backward compatibility: old filters use 'value' for metric name with 'equals' operator
          // New filters use 'field' for metric name with comparison operators
          const metricKey = field || value;
          if (!metricKey) {
            logger.warn('Invalid metric filter: missing field and value', { filter });
            return;
          }

          // Value must be a number
          const numericValue = typeof value === 'number' ? value : Number.parseFloat(String(value));

          if (operator === 'is_defined' || (operator === 'equals' && !field)) {
            // 'is_defined': new operator that checks if metric exists
            // 'equals' without field: old format for backward compatibility
            condition = sql`EXISTS (
              SELECT 1
              FROM json_each(named_scores)
              WHERE json_each.key = ${metricKey}
            )`;
          }
          // For the numeric operators, validate that the value is a number
          else if (Number.isFinite(numericValue)) {
            if (operator === 'eq') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) = ${numericValue}
              )`;
            } else if (operator === 'neq') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) != ${numericValue}
              )`;
            } else if (operator === 'gt') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) > ${numericValue}
              )`;
            } else if (operator === 'gte') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) >= ${numericValue}
              )`;
            } else if (operator === 'lt') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) < ${numericValue}
              )`;
            } else if (operator === 'lte') {
              condition = sql`EXISTS (
                SELECT 1
                FROM json_each(named_scores)
                WHERE json_each.key = ${metricKey}
                  AND CAST(json_each.value AS REAL) <= ${numericValue}
              )`;
            }
          } else {
            // Invalid numeric value (NaN, Infinity, etc.)
            logger.warn('Invalid numeric value in metric filter', {
              metricKey,
              value,
              numericValue,
              operator,
            });
            return;
          }
        } else if (type === 'metadata' && field) {
          if (operator === 'equals') {
            condition = sql`EXISTS (
              SELECT 1
              FROM json_each(metadata)
              WHERE json_each.key = ${field}
                AND json_each.value = ${value}
            )`;
          } else if (operator === 'contains' || operator === 'not_contains') {
            const contains = sql`EXISTS (
              SELECT 1
              FROM json_each(metadata)
              WHERE json_each.key = ${field}
                AND instr(lower(json_each.value), lower(${String(value)})) > 0
            )`;
            condition = operator === 'contains' ? contains : sql`NOT ${contains}`;
          } else if (operator === 'exists') {
            // For exists, check if the field is present AND not empty
            condition = sql`EXISTS (
              SELECT 1
              FROM json_each(metadata)
              WHERE json_each.key = ${field}
                AND LENGTH(TRIM(COALESCE(json_each.value, ''))) > 0
            )`;
          }
        } else if (type === 'plugin' && typeof value === 'string') {
          const isCategory = Object.keys(PLUGIN_CATEGORIES).includes(value);

          if (operator === 'equals') {
            if (isCategory) {
              condition = sql`json_extract(metadata, '$.pluginId') LIKE ${`${value}:%`}`;
            } else {
              condition = sql`json_extract(metadata, '$.pluginId') = ${value}`;
            }
          } else if (operator === 'not_equals') {
            if (isCategory) {
              condition = sql`(json_extract(metadata, '$.pluginId') IS NULL OR (json_extract(metadata, '$.pluginId') != ${value} AND json_extract(metadata, '$.pluginId') NOT LIKE ${`${value}:%`}))`;
            } else {
              condition = sql`(json_extract(metadata, '$.pluginId') IS NULL OR json_extract(metadata, '$.pluginId') != ${value})`;
            }
          }
        } else if (type === 'strategy' && operator === 'equals') {
          if (value === 'basic') {
            // Basic is represented by NULL in the metadata.strategyId field
            condition = sql`(json_extract(metadata, '$.strategyId') IS NULL OR json_extract(metadata, '$.strategyId') = '')`;
          } else {
            condition = sql`json_extract(metadata, '$.strategyId') = ${value}`;
          }
        } else if (type === 'severity' && operator === 'equals') {
          // Severity can be explicit (metadata.severity) or implied by pluginId.
          const explicit = sql`json_extract(metadata, '$.severity') = ${value}`;

          // Get the severity map for all plugins
          const severityMap = getRiskCategorySeverityMap(this.config?.redteam?.plugins);

          // Find all plugin IDs that match the requested severity
          const matchingPluginIds = Object.entries(severityMap)
            .filter(([, severity]) => severity === value)
            .map(([pluginId]) => pluginId);

          // Build pluginId match conditions for this severity
          const pluginConditions: SQL<unknown>[] = matchingPluginIds.map((pluginId) => {
            return pluginId.includes(':')
              ? sql`json_extract(metadata, '$.pluginId') = ${pluginId}`
              : sql`json_extract(metadata, '$.pluginId') LIKE ${`${pluginId}:%`}`;
          });

          // Final condition: explicit OR (plugin match AND no conflicting override)
          if (pluginConditions.length > 0) {
            const pluginMatch = sql.join(pluginConditions, sql` OR `);
            const overrideOk = sql`(json_extract(metadata, '$.severity') IS NULL OR json_extract(metadata, '$.severity') = ${value})`;
            condition = sql`(${explicit} OR ((${pluginMatch}) AND ${overrideOk}))`;
          } else {
            condition = sql`(${explicit})`;
          }
        } else if (type === 'policy' && operator === 'equals') {
          condition = sql`(named_scores LIKE '%PolicyViolation:%' AND named_scores LIKE ${`%${value}%`})`;
        }

        if (condition) {
          filterConditions.push({
            condition,
            logicOperator: logicOperator || 'AND',
          });
        }
      });

      // Combine filter conditions with logic operators
      const filterClause = combineFilterConditions(filterConditions);
      if (filterClause) {
        conditions.push(sql`(${filterClause})`);
      }
    }

    // Add search condition if searchQuery is provided
    if (opts.searchQuery && opts.searchQuery.trim() !== '') {
      const searchPattern = `%${opts.searchQuery}%`;

      const searchConditions = [
        sql`response LIKE ${searchPattern}`,
        sql`json_extract(grading_result, '$.reason') LIKE ${searchPattern}`,
        sql`json_extract(grading_result, '$.comment') LIKE ${searchPattern}`,
        sql`json_extract(named_scores, '$') LIKE ${searchPattern}`,
        // Search user-visible metadata only — drop the reserved `__promptfoo` namespace
        // (trace linkage) so a query can't match on internal data the UI never shows.
        sql`json_remove(metadata, ${`$.${PROMPTFOO_METADATA_KEY}`}) LIKE ${searchPattern}`,
        sql`json_extract(test_case, '$.vars') LIKE ${searchPattern}`,
        sql`json_extract(test_case, '$.metadata') LIKE ${searchPattern}`,
      ];

      const searchClause = sql.join(searchConditions, sql` OR `);
      conditions.push(sql`(${searchClause})`);
    }

    // Build final WHERE clause by joining conditions with AND
    return sql.join(conditions, sql` AND `);
  }

  /**
   * Private helper method to build filter conditions and query for test indices.
   *
   * SECURITY: Uses parameterized queries via Drizzle's sql template strings
   * to prevent SQL injection attacks.
   */
  private async queryTestIndices(opts: {
    offset?: number;
    limit?: number;
    filterMode?: EvalResultsFilterMode;
    searchQuery?: string;
    filters?: string[];
  }): Promise<{ testIndices: number[]; filteredCount: number }> {
    const db = await getDb();
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 50;

    // CRITICAL: Use single source of truth for WHERE clause (now returns SQL fragment)
    const whereSql = this.buildFilterWhereSql({
      filterMode: opts.filterMode,
      searchQuery: opts.searchQuery,
      filters: opts.filters,
    });

    // Get filtered count using parameterized query
    const filteredCountQuery = sql`
      SELECT COUNT(DISTINCT test_idx) as count
      FROM eval_results
      WHERE ${whereSql}
    `;
    const countStart = Date.now();
    const countResult = await db.get<FilteredCountRow>(filteredCountQuery);
    const countEnd = Date.now();
    logger.debug(`Count query took ${countEnd - countStart}ms`);
    const filteredCount = countResult?.count || 0;

    // Query for test indices based on filters using parameterized query
    const idxQuery = sql`
      SELECT DISTINCT test_idx
      FROM eval_results
      WHERE ${whereSql}
      ORDER BY test_idx
      LIMIT ${limit}
      OFFSET ${offset}
    `;
    const idxStart = Date.now();
    const rows = await db.all<TestIndexRow>(idxQuery);
    const idxEnd = Date.now();
    logger.debug(`Index query took ${idxEnd - idxStart}ms`);

    // Get all test indices from the rows
    const testIndices = rows.map((row) => row.test_idx);

    return { testIndices, filteredCount };
  }

  /**
   * CRITICAL: Calculates metrics for filtered results.
   * Uses the SAME WHERE clause as queryTestIndices() to ensure consistency.
   *
   * SECURITY: Uses parameterized SQL queries to prevent SQL injection.
   *
   * This method is called from the API route when filters are active to provide
   * metrics that accurately reflect the filtered dataset.
   *
   * @returns Array of PromptMetrics, one per prompt
   */
  async getFilteredMetrics(opts: {
    filterMode?: EvalResultsFilterMode;
    searchQuery?: string;
    filters?: string[];
  }): Promise<import('../types').PromptMetrics[]> {
    // CRITICAL: Use the SAME WHERE clause as queryTestIndices (now returns SQL fragment)
    const whereSql = this.buildFilterWhereSql(opts);

    return calculateFilteredMetrics({
      evalId: this.id,
      numPrompts: this.prompts.length,
      whereSql,
    });
  }

  async getTablePage(opts: {
    offset?: number;
    limit?: number;
    filterMode?: EvalResultsFilterMode;
    testIndices?: number[];
    searchQuery?: string;
    filters?: string[];
  }): Promise<{
    head: { prompts: Prompt[]; vars: string[] };
    body: EvaluateTableRow[];
    totalCount: number;
    filteredCount: number;
    id: string;
  }> {
    // Get total count of tests for this eval
    const totalCount = await this.getResultsCount();

    // Determine test indices to use
    let testIndices: number[];
    let filteredCount: number;

    if (opts.testIndices && opts.testIndices.length > 0) {
      // Use the provided test indices directly
      testIndices = opts.testIndices;
      filteredCount = testIndices.length;
    } else {
      // Use optimized query for simple cases, fall back to original for complex filters
      const hasComplexFilters = opts.filters && opts.filters.length > 0;

      let queryResult;
      if (hasComplexFilters) {
        // Fall back to original query for complex filters
        logger.debug('Using original query for complex filters');
        queryResult = await this.queryTestIndices({
          offset: opts.offset,
          limit: opts.limit,
          filterMode: opts.filterMode,
          searchQuery: opts.searchQuery,
          filters: opts.filters,
        });
      } else {
        // Use optimized query for better performance
        logger.debug('Using optimized query for table page');
        queryResult = await queryTestIndicesOptimized(this.id, {
          offset: opts.offset,
          limit: opts.limit,
          filterMode: opts.filterMode,
          searchQuery: opts.searchQuery,
          filters: opts.filters,
        });
      }

      testIndices = queryResult.testIndices;
      filteredCount = queryResult.filteredCount;
    }

    // Get vars for this eval
    const varsStart = Date.now();
    const vars = Array.from(this.vars);
    const varsEnd = Date.now();
    logger.debug(`Vars query took ${varsEnd - varsStart}ms`);

    // Initialize the body array that will hold table rows
    const body: EvaluateTableRow[] = [];
    const bodyStart = Date.now();

    // Early return if no test indices found
    if (testIndices.length === 0) {
      const bodyEnd = Date.now();
      logger.debug(`Body query took ${bodyEnd - bodyStart}ms`);
      return {
        head: { prompts: this.getPrompts(), vars },
        body,
        totalCount,
        filteredCount,
        id: this.id,
      };
    }

    // Fetch all results for these test indices in a single query
    const allResults = this.projectResults(
      await EvalResult.findManyByEvalIdAndTestIndices(this.id, testIndices),
    );

    // Check if any result has metadata.sessionId or metadata.sessionIds and add to vars header if not present
    // Multi-turn strategies (IterativeMeta, Crescendo, etc.) store multiple sessionIds in metadata.sessionIds array
    // Single-turn strategies store a single sessionId in metadata.sessionId
    const hasSessionIdInMetadata = allResults.some((result) => {
      const hasSessionIds =
        Array.isArray(result.metadata?.sessionIds) && result.metadata.sessionIds.length > 0;
      const hasSessionId = Boolean(result.metadata?.sessionId);
      const notInVars = !result.testCase?.vars?.sessionId;
      return (hasSessionIds || hasSessionId) && notInVars;
    });
    if (hasSessionIdInMetadata && !vars.includes('sessionId')) {
      // Append sessionId instead of re-sorting so we preserve the variable
      // order the user defined in their config. See #244, #1320.
      vars.push('sessionId');
    }

    // Group results by test index
    const resultsByTestIdx = new Map<number, EvalResult[]>();
    for (const result of allResults) {
      if (!resultsByTestIdx.has(result.testIdx)) {
        resultsByTestIdx.set(result.testIdx, []);
      }
      resultsByTestIdx.get(result.testIdx)!.push(result);
    }

    // Create table rows in the same order as the original query
    for (const testIdx of testIndices) {
      const results = resultsByTestIdx.get(testIdx) || [];
      if (results.length > 0) {
        body.push(convertTestResultsToTableRow(results, vars));
      }
    }

    const bodyEnd = Date.now();
    logger.debug(`Body query took ${bodyEnd - bodyStart}ms`);

    return {
      head: { prompts: this.getPrompts(), vars },
      body,
      totalCount,
      filteredCount,
      id: this.id,
    };
  }

  async addPrompts(prompts: CompletedPrompt[]) {
    this.prompts = configRequiresTraceRedaction(this.config)
      ? prompts.map(redactCatalogPrompt)
      : prompts;
    if (this.persisted) {
      const db = await getDb();
      await db
        .update(evalsTable)
        .set({ prompts: this.prompts })
        .where(eq(evalsTable.id, this.id))
        .run();
      // Notify the view server after prompt metadata changes so cached /api/prompts
      // responses and socket listeners can pick up prompts added after eval creation.
      notifyEvaluationChanged(this.id);
    }
  }

  async setResults(results: EvalResult[]) {
    if (this.persisted && results.length > 0) {
      const db = await getDb();
      await db
        .insert(evalResultsTable)
        .values(results.map((row) => importedRow(row, this.config, this.id)))
        .run();
      notifyEvaluationChanged(this.id);
    }
    if (this.persisted) {
      // Upload chunks append in storage; reload the complete set on the next read.
      this.clearResults();
    } else {
      this.results = results;
      this._resultsLoaded = true;
    }
  }

  private projectResults(results: EvalResult[]): EvalResult[] {
    if (!configRequiresTraceRedaction(this.config)) {
      return results;
    }
    return results.map((row) => projectEvalResult(row, this.config));
  }

  async loadResults() {
    if (this.persisted) {
      this.results = await EvalResult.findManyByEvalId(this.id);
    }
    this.results = this.projectResults(this.results);
    this._resultsLoaded = true;
  }

  async getResults(): Promise<EvaluateResult[] | EvalResult[]> {
    if (this.useOldResults()) {
      invariant(this.oldResults, 'Old results not found');
      return sanitizeLegacyResults(this.oldResults, this.config).results;
    }
    await this.loadResults();
    this._resultsLoaded = true;
    return this.results;
  }

  clearResults() {
    this.results = [];
    this._resultsLoaded = false;
  }

  getStats(): EvaluateStats {
    const stats: EvaluateStats = {
      successes: 0,
      failures: 0,
      errors: 0,
      tokenUsage: createEmptyTokenUsage(),
      durationMs: this.durationMs,
      generationDurationMs: this.generationDurationMs,
      evaluationDurationMs: this.evaluationDurationMs,
    };

    for (const prompt of this.getPrompts()) {
      stats.successes += prompt.metrics?.testPassCount ?? 0;
      stats.failures += prompt.metrics?.testFailCount ?? 0;
      stats.errors += prompt.metrics?.testErrorCount ?? 0;
      if (prompt.metrics?.testCacheHitCount) {
        stats.cacheHits = (stats.cacheHits ?? 0) + prompt.metrics.testCacheHitCount;
      }

      accumulateTokenUsage(stats.tokenUsage, prompt.metrics?.tokenUsage);
    }

    accumulateGenerationTokenUsage(
      stats.tokenUsage,
      configRequiresTraceRedaction(this.config)
        ? undefined
        : this.config.metadata?.generationAccounting?.tokenUsage,
    );

    return stats;
  }

  async getRepeatStability(): Promise<RepeatStabilitySummary | undefined> {
    if (this.useOldResults()) {
      return calculateRepeatStability(await this.getResults());
    }

    const calculator = new RepeatStabilityCalculator();
    const recovered = this.getRecoveredResults();
    for await (const batch of this.fetchResultsBatched()) {
      for (const result of batch) {
        const key = getResultIndexKey(result);
        calculator.addResult(recovered.get(key) ?? result);
        recovered.delete(key);
      }
    }
    calculator.addResults(recovered.values());
    return calculator.getSummary();
  }

  async toEvaluateSummary(): Promise<EvaluateSummaryV3 | EvaluateSummaryV2> {
    if (this.useOldResults()) {
      invariant(this.oldResults, 'Old results not found');
      return {
        ...sanitizeLegacyResults(this.oldResults, this.config),
        version: 2,
        timestamp: new Date(this.createdAt).toISOString(),
      };
    }
    if (this.results.length === 0) {
      await this.loadResults();
    }

    const stats = await this.getStats();
    const stripFlags = getStripFlags(this.config.env);

    const prompts = this.getPrompts().map((p) =>
      projectPrompt(p, stripFlags.shouldStripPromptText),
    );

    const calculator = new RepeatStabilityCalculator();
    const results = this.projectResults(this.results).map((result) => {
      const exported = result.toEvaluateResult(stripFlags, { forExport: true });
      // Output stripping must not turn cached grading into independent samples.
      // Keep projected labels in the summary while using the original cache evidence.
      calculator.addResult({ ...exported, gradingResult: result.gradingResult });
      return exported;
    });
    const repeatStability = calculator.getSummary();

    return {
      version: 3,
      timestamp: new Date(this.createdAt).toISOString(),
      prompts,
      results,
      stats,
      ...(repeatStability && { repeatStability }),
    };
  }

  private async privateTraceFilter(trace?: TraceData) {
    // Earlier versions could store unmarked spans linked by row indices, IDs or metadata.
    const requireLinkedTrace = configRequiresTraceRedaction(this.config);
    const publicTraceIds = new Set<string>();
    const privateTraceIds = new Set<string>();
    const privateTestCaseIds = new Set<string>();
    const excludePrivateTrace = (
      result: Pick<EvaluateResult, 'testCase' | 'testIdx' | 'promptIdx'> & {
        privateRow?: number;
        traceId?: string | null;
      },
    ) => {
      if (
        !result.privateRow &&
        !configRequiresTraceRedaction(result) &&
        !(requireLinkedTrace && inheritsPrivacy(result.testCase, this.config))
      ) {
        if (result.traceId) {
          publicTraceIds.add(result.traceId);
        }
        return;
      }
      if (result.traceId) {
        privateTraceIds.add(result.traceId);
      }
      privateTestCaseIds.add(`${result.testIdx}-${result.promptIdx}`);
      const testCaseId = result.testCase.metadata?.testCaseId;
      if (typeof testCaseId === 'string') {
        privateTestCaseIds.add(testCaseId);
      }
      if ('id' in result.testCase && typeof result.testCase.id === 'string') {
        privateTestCaseIds.add(result.testCase.id);
      }
    };
    for (const result of this.failedResults.values()) {
      excludePrivateTrace(result);
    }
    if (this.useOldResults() || !this.persisted) {
      const results = this.useOldResults() ? await this.getResults() : this.results;
      results.forEach(excludePrivateTrace);
    } else {
      // Fetch only linkage and ownership, never the response or grading payloads.
      const db = await getDb();
      const traceIdColumn = sql<string | null>`CASE WHEN json_valid(${evalResultsTable.metadata})
        THEN json_extract(${evalResultsTable.metadata}, '$.__promptfoo.traceLinkage.traceId') END`;
      const matching =
        trace &&
        or(
          eq(traceIdColumn, trace.traceId),
          sql`${evalResultsTable.testIdx} || '-' || ${evalResultsTable.promptIdx} = ${trace.testCaseId}`,
          sql`json_extract(${evalResultsTable.testCase}, '$.metadata.testCaseId') = ${trace.testCaseId}`,
          sql`json_extract(${evalResultsTable.testCase}, '$.id') = ${trace.testCaseId}`,
        );
      for (let offset = 0; ; offset += 250) {
        const rows = await db
          .select({
            testCase: evalResultsTable.testCase,
            traceId: traceIdColumn,
            privateRow: requireLinkedTrace ? sql<number>`NOT (${publicTest})` : sql<number>`1`,
            testIdx: evalResultsTable.testIdx,
            promptIdx: evalResultsTable.promptIdx,
          })
          .from(evalResultsTable)
          .where(
            and(
              eq(evalResultsTable.evalId, this.id),
              matching,
              requireLinkedTrace ? undefined : sql`NOT (${publicTest})`,
            ),
          )
          .orderBy(evalResultsTable.id)
          .limit(250)
          .offset(offset);
        rows.forEach(excludePrivateTrace);
        if (rows.length < 250) {
          break;
        }
      }
    }
    return (candidate: TraceData) =>
      candidate.metadata?.privateForensicEvidence === true ||
      privateTraceIds.has(candidate.traceId) ||
      privateTestCaseIds.has(candidate.testCaseId) ||
      (requireLinkedTrace && !publicTraceIds.has(candidate.traceId));
  }

  async isTracePrivate(trace: TraceData): Promise<boolean> {
    if (trace.metadata?.privateForensicEvidence === true) {
      return true;
    }
    const isPrivate = await this.privateTraceFilter(trace);
    return isPrivate(trace);
  }

  async getTraces(
    options: { normalizeSpans?: boolean; throwOnError?: boolean } = {},
  ): Promise<TraceData[]> {
    try {
      const traceStore = getTraceStore();
      const tracesData = await traceStore.getTracesByEvaluation(this);
      if (!tracesData.length) {
        return [];
      }
      const isPrivate = await this.privateTraceFilter();
      const publicTraces = tracesData.filter((trace) => !isPrivate(trace));
      if (options.normalizeSpans === false) {
        return publicTraces;
      }
      return publicTraces.map((trace: TraceData) => ({
        traceId: trace.traceId,
        evaluationId: trace.evaluationId,
        testCaseId: trace.testCaseId,
        metadata: trace.metadata,
        // biome-ignore lint/suspicious/noExplicitAny: FIXME yeah that aint right
        spans: (trace.spans || []).map((span: any) => {
          // Calculate duration
          const durationMs =
            span.endTime && span.startTime ? (span.endTime - span.startTime) / 1000000 : undefined;

          // Map status code
          const statusCode =
            span.statusCode === 1 ? 'ok' : span.statusCode === 2 ? 'error' : 'unset';

          return {
            spanId: span.spanId,
            parentSpanId: span.parentSpanId,
            name: span.name,
            kind: span.kind || 'unspecified',
            startTime: span.startTime,
            endTime: span.endTime,
            durationMs,
            attributes: span.attributes || {},
            status: {
              code: statusCode,
              message: span.statusMessage,
            },
            depth: 0, // Will be calculated on the server side when storing
            events: span.events || [],
          };
        }),
      }));
    } catch (error) {
      if (options.throwOnError) {
        throw error;
      }
      logger.warn(`Failed to fetch traces for eval ${this.id}`);
      return [];
    }
  }

  async toResultsFile(): Promise<ResultsFile> {
    const traces = await this.getTraces();
    const stripFlags = getStripFlags(this.config.env);

    const results: ResultsFile = {
      version: this.version(),
      createdAt: new Date(this.createdAt).toISOString(),
      results: await this.toEvaluateSummary(),
      config: sanitizeConfigForOutput(this.config, stripFlags),
      author: this.author || null,
      prompts: this.getPrompts().map((prompt) =>
        projectPrompt(prompt, stripFlags.shouldStripPromptText),
      ),
      ...(this.vars.length > 0 && { vars: [...this.vars] }),
      datasetId: this.datasetId || null,
      ...(traces.length > 0 && { traces: projectTracesForOutput(traces, stripFlags) }),
    };

    return results;
  }

  async delete({ notify = true }: { notify?: boolean } = {}) {
    const db = await getDb();
    await db.transaction((tx) => deleteEvalRecords(tx, [this.id]));
    if (notify) {
      notifyEvaluationsDeleted([this.id]);
    }
  }

  /**
   * Creates a deep copy of this eval including all results.
   * Uses batching to avoid memory exhaustion on large evals.
   * @param description - Optional description for the new eval
   * @param distinctTestCount - Optional pre-computed test count to avoid duplicate query
   */
  async copy(description?: string, distinctTestCount?: number): Promise<Eval> {
    const copyDescription = description || `${this.description || 'Evaluation'} (Copy)`;

    // Get distinct test count for logging and progress tracking
    const testCount = distinctTestCount ?? (await this.getResultsCount());

    // Deep clone to prevent mutation issues
    const newConfig = structuredClone(sanitizeConfigForPersistence(this.config));
    newConfig.description = copyDescription;

    const newPrompts = structuredClone(this.getPrompts());
    const newVars = this.vars ? structuredClone(this.vars) : [];
    const author = getAuthor();

    const db = await getDb();

    // Copy eval, results, and relationships within transaction for atomicity
    let copiedCount = 0;
    const newEvalId = await db.transaction(async (tx) => {
      // Create the new eval record first
      const id = await insertEval(tx, {
        createdAt: Date.now(),
        author,
        description: copyDescription,
        config: newConfig,
        // The parent row stores the entire legacy summary, or duration metadata for newer runs.
        results:
          this.oldResults ??
          (this.persisted
            ? sql`(SELECT ${evalsTable.results} FROM ${evalsTable} WHERE ${evalsTable.id} = ${this.id})`
            : {}),
        prompts: newPrompts,
        vars: newVars,
        runtimeOptions: sanitizeRuntimeOptions(this.runtimeOptions),
        isRedteam: newConfig.redteam !== undefined,
      });
      logger.info('Starting eval copy', {
        sourceEvalId: this.id,
        targetEvalId: id,
        distinctTestCount: testCount,
      });

      await tx.run(sql`
        INSERT INTO ${evalsToPromptsTable} (eval_id, prompt_id)
        SELECT ${id}, prompt_id FROM ${evalsToPromptsTable} WHERE eval_id = ${this.id}
        ON CONFLICT DO NOTHING
      `);
      await insertEvalTags(tx, id, this.config.tags);
      await tx.run(sql`
        INSERT INTO ${evalsToDatasetsTable} (eval_id, dataset_id)
        SELECT ${id}, dataset_id FROM ${evalsToDatasetsTable} WHERE eval_id = ${this.id} LIMIT 1
        ON CONFLICT DO NOTHING
      `);

      // Copy results in batches to avoid memory exhaustion
      const BATCH_SIZE = 1000;
      let offset = 0;

      while (true) {
        // Fetch batch from source eval
        const batch = await tx
          .select()
          .from(evalResultsTable)
          .where(eq(evalResultsTable.evalId, this.id))
          .orderBy(evalResultsTable.id)
          .limit(BATCH_SIZE)
          .offset(offset)
          .all();

        if (batch.length === 0) {
          break;
        }

        // Map to new eval with new IDs and timestamps
        const now = Date.now();
        const copiedResults = batch.map((row) => {
          const result = projectRow(row, this.config);
          return {
            ...result,
            id: crypto.randomUUID(),
            evalId: id,
            createdAt: now,
            metadata: stripTraceLinkageFromMetadata(result.metadata),
            updatedAt: now,
          };
        });

        // Insert batch
        await tx.insert(evalResultsTable).values(copiedResults).run();

        copiedCount += batch.length;
        offset += BATCH_SIZE;

        logger.debug('Copied batch of eval results', {
          sourceEvalId: this.id,
          targetEvalId: id,
          batchSize: batch.length,
          rowsCopied: copiedCount,
          distinctTestCount: testCount,
        });
      }
      return id;
    });

    notifyEvaluationChanged(newEvalId);

    logger.info('Eval copy completed successfully', {
      sourceEvalId: this.id,
      targetEvalId: newEvalId,
      rowsCopied: copiedCount,
      distinctTestCount: testCount,
    });

    return (await Eval.findById(newEvalId)) as Eval;
  }

  get shared() {
    return this._shared;
  }

  set shared(shared: boolean) {
    this._shared = shared;
  }
}

function normalizeSummaryCount(value: unknown): number {
  // Legacy manual ratings can leave signed integers whose sum still reflects the run count.
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

/**
 * Queries summaries of all evals, optionally for a given dataset.
 *
 * @param datasetId - An optional dataset ID to filter by.
 * @param type - An optional eval type to filter by.
 * @param includeProviders - An optional flag to include providers in the summary.
 * @returns A list of eval summaries.
 */
export async function getEvalSummaries(
  datasetId?: string,
  type?: 'redteam' | 'eval',
  includeProviders: boolean = false,
): Promise<EvalSummary[]> {
  const db = await getDb();

  const whereClauses = [];

  if (datasetId) {
    whereClauses.push(eq(evalsToDatasetsTable.datasetId, datasetId));
  }

  if (type) {
    if (type === 'redteam') {
      whereClauses.push(eq(evalsTable.isRedteam, true));
    } else {
      whereClauses.push(eq(evalsTable.isRedteam, false));
    }
  }

  const results = await db
    .select({
      evalId: evalsTable.id,
      createdAt: evalsTable.createdAt,
      description: evalsTable.description,
      datasetId: evalsToDatasetsTable.datasetId,
      isRedteam: evalsTable.isRedteam,
      prompts: evalsTable.prompts,
      // Configs can contain very large embedded test definitions. Only materialize them
      // for the report surface that requests provider labels.
      config: includeProviders ? evalsTable.config : sql<Partial<UnifiedConfig> | null>`NULL`,
    })
    .from(evalsTable)
    .leftJoin(evalsToDatasetsTable, eq(evalsTable.id, evalsToDatasetsTable.evalId))
    .where(and(...whereClauses))
    .orderBy(desc(evalsTable.createdAt), desc(evalsTable.id))
    .all();

  // V4 prompt metrics count outcomes; persisted test indices distinguish cases from runs.
  const distinctCounts = await getCachedResultsCounts(results.map((result) => result.evalId));
  return results.map((result) => {
    let passCount = 0;
    let failCount = 0;
    let testRunCount = 0;
    let testCount = distinctCounts.get(result.evalId) ?? 0;

    // Provider selection can give each column a different number of runs.
    // Before all V4 result chunks arrive, column counts provide only a lower bound
    // on distinct tests: overlapping and disjoint selections can have identical metrics.
    for (const prompt of result.prompts ?? []) {
      const passes = normalizeSummaryCount(prompt.metrics?.testPassCount);
      const failures = normalizeSummaryCount(prompt.metrics?.testFailCount);
      const errors = normalizeSummaryCount(prompt.metrics?.testErrorCount);
      const runs = passes + failures + errors;
      passCount += passes;
      failCount += failures;
      testRunCount += runs;
      testCount = Math.max(testCount, runs);
    }

    // Construct an array of providers
    const deserializedProviders = [];
    const providers = result.config?.providers;

    if (includeProviders) {
      if (typeof providers === 'string') {
        // `providers: string`
        deserializedProviders.push({
          id: providers,
          label: null,
        });
      } else if (Array.isArray(providers)) {
        providers.forEach((p) => {
          if (typeof p === 'string') {
            // `providers: string[]`
            deserializedProviders.push({
              id: p,
              label: null,
            });
          } else if (typeof p === 'object' && p) {
            // Check if it's a declarative provider (record format)
            // e.g., { 'openai:gpt-4': { config: {...} } }
            const keys = Object.keys(p);
            if (keys.length === 1 && !('id' in p)) {
              // This is a declarative provider
              const providerId = keys[0];
              // biome-ignore lint/suspicious/noExplicitAny: FIXME this should use Object.keys or something to keep it type safe
              const providerConfig = (p as any)[providerId];
              deserializedProviders.push({
                id: providerId,
                label: providerConfig.label ?? null,
              });
            } else {
              // `providers: ProviderOptions[]` with explicit id
              deserializedProviders.push({
                id: p.id ?? 'unknown',
                label: p.label ?? null,
              });
            }
          }
        });
      }
    }

    return {
      evalId: result.evalId,
      createdAt: result.createdAt,
      description: result.description,
      numTests: testCount,
      datasetId: result.datasetId,
      isRedteam: Boolean(result.isRedteam),
      passRate: testRunCount > 0 ? (passCount / testRunCount) * 100 : 0,
      label: result.description ? `${result.description} (${result.evalId})` : result.evalId,
      providers: deserializedProviders,
      attackSuccessRate:
        type === 'redteam' ? calculateAttackSuccessRate(testRunCount, failCount) : undefined,
    };
  });
}
