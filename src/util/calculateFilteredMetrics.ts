/**
 * Calculate metrics for filtered evaluation results.
 *
 * This module implements optimized SQL aggregation to calculate metrics for
 * filtered evaluation datasets. It uses a single GROUP BY query to aggregate
 * ALL prompts at once, achieving significant performance improvements over
 * the naive approach of querying each prompt separately.
 *
 * SECURITY: This module uses Drizzle's sql template strings for parameterized queries
 * to prevent SQL injection. The whereSql parameter is a SQL fragment, not a string,
 * ensuring all user-provided values are properly escaped.
 *
 * Performance targets:
 * - Simple eval (2 prompts, 100 results): <50ms
 * - Complex eval (10 prompts, 1000 results): <150ms
 * - Large eval (10 prompts, 10000 results): <500ms
 *
 * Critical design decisions:
 * 1. Single GROUP BY query for row metrics, token usage and assertion counts
 * 2. Separate GROUP BY for named scores (one row per prompt and metric)
 * 3. OOM protection with MAX_RESULTS_FOR_METRICS limit
 */

import { type SQL, sql } from 'drizzle-orm';
import { getDb } from '../database/index';
import logger from '../logger';
import { ResultFailureReason } from '../types/index';

import type { PromptMetrics } from '../types/index';

export interface FilteredMetricsOptions {
  evalId: string;
  numPrompts: number;
  /** SQL fragment for WHERE clause (not a raw string - prevents SQL injection) */
  whereSql: SQL<unknown>;
}

/**
 * Maximum number of results to process for metrics calculation.
 * Protects against OOM on extremely large filtered datasets.
 */
const MAX_RESULTS_FOR_METRICS = 50000;

type TokenUsageField = 'total' | 'prompt' | 'completion' | 'cached' | 'numRequests';

type TokenUsagePrefix =
  | ''
  | 'attacker_'
  | 'grading_'
  | 'incurred_'
  | 'incurred_attacker_'
  | 'incurred_grading_';

type FilteredBasicMetricsRow = {
  prompt_idx: number;
  pass_count: number;
  fail_count: number;
  error_count: number;
  assert_pass_count: number;
  assert_fail_count: number;
  cache_hit_count: number;
  total_score: number;
  total_latency: number;
  total_cost: number;
  incurred_cost: number;
  has_incurred_cost: number;
  has_incurred_usage: number;
} & Record<
  `${TokenUsagePrefix}${'total_tokens' | 'prompt_tokens' | 'completion_tokens' | 'cached_tokens' | 'num_requests'}`,
  number | null
>;

type UsageExpression = (field: TokenUsageField) => SQL;

function jsonUsage(column: SQL, path: string, cachedResponse?: SQL): UsageExpression {
  const read = (field: TokenUsageField) =>
    sql`CAST(json_extract(${column}, ${`${path}.${field}`}) AS INTEGER)`;
  const prompt = sql`COALESCE(${read('prompt')}, 0)`;
  const completion = sql`COALESCE(${read('completion')}, 0)`;
  const parts = sql`${prompt} + ${completion}`;
  const explicitTotal = read('total');
  const requests = read('numRequests');
  const cached = sql`COALESCE(${read('cached')}, 0)`;

  let total = sql`CASE
    WHEN ${explicitTotal} IS NOT NULL THEN ${explicitTotal}
    WHEN ${requests} = 0 AND ${cached} > 0 AND (${parts}) <= ${cached} THEN 0
    ELSE ${parts}
  END`;
  let cachedTokens = cached;
  let numRequests = sql`COALESCE(${requests}, 1)`;

  // Only a grader cache hit needs its logical footprint restored.
  if (cachedResponse) {
    total = sql`CASE WHEN ${cachedResponse} THEN
      CASE
        WHEN ${explicitTotal} > 0 THEN ${explicitTotal}
        WHEN ${cached} > 0 THEN ${cached}
        ELSE ${parts}
      END
      ELSE ${total}
    END`;
    cachedTokens = sql`CASE
      WHEN ${cachedResponse} AND ${cached} <= 0 THEN COALESCE(${explicitTotal}, ${parts})
      ELSE ${cached}
    END`;
    numRequests = sql`CASE WHEN ${cachedResponse} THEN MAX(${numRequests}, 1) ELSE ${numRequests} END`;
  }

  const fields = {
    total,
    prompt,
    completion,
    cached: cachedTokens,
    numRequests: sql`CASE WHEN json_extract(${column}, ${path}) IS NULL THEN 0 ELSE ${numRequests} END`,
  };
  return (field) => fields[field];
}

function incurredUsage(
  column: SQL,
  path: string,
  logical: UsageExpression,
  cachedResponse: SQL,
  parentPath?: string,
): UsageExpression {
  const incurred = jsonUsage(column, path);
  const covered = parentPath
    ? sql`json_extract(${column}, ${parentPath}) IS NOT NULL OR ${cachedResponse}`
    : cachedResponse;
  return (field) => sql`CASE
    WHEN json_extract(${column}, ${path}) IS NOT NULL THEN ${incurred(field)}
    WHEN ${covered} THEN 0
    ELSE ${logical(field)}
  END`;
}

function addUsage(first: UsageExpression, second: UsageExpression): UsageExpression {
  return (field) => sql`${first(field)} + ${second(field)}`;
}

function sumUsage(prefix: TokenUsagePrefix, value: UsageExpression): SQL {
  return sql`
    SUM(${value('total')}) as ${sql.identifier(`${prefix}total_tokens`)},
    SUM(${value('prompt')}) as ${sql.identifier(`${prefix}prompt_tokens`)},
    SUM(${value('completion')}) as ${sql.identifier(`${prefix}completion_tokens`)},
    SUM(${value('cached')}) as ${sql.identifier(`${prefix}cached_tokens`)},
    SUM(${value('numRequests')}) as ${sql.identifier(`${prefix}num_requests`)}`;
}

function getTokenUsageCounts(row: FilteredBasicMetricsRow, prefix: TokenUsagePrefix) {
  return {
    total: row[`${prefix}total_tokens`] || 0,
    prompt: row[`${prefix}prompt_tokens`] || 0,
    completion: row[`${prefix}completion_tokens`] || 0,
    cached: row[`${prefix}cached_tokens`] || 0,
    numRequests: row[`${prefix}num_requests`] || 0,
  };
}

function getFilteredTokenUsage(row: FilteredBasicMetricsRow): PromptMetrics['tokenUsage'] {
  return {
    ...getTokenUsageCounts(row, ''),
    attacker: getTokenUsageCounts(row, 'attacker_'),
    assertions: getTokenUsageCounts(row, 'grading_'),
    ...(row.has_incurred_usage > 0 && {
      incurredTokenUsage: {
        ...getTokenUsageCounts(row, 'incurred_'),
        attacker: getTokenUsageCounts(row, 'incurred_attacker_'),
        assertions: getTokenUsageCounts(row, 'incurred_grading_'),
      },
    }),
  };
}

// Count within each row so multiple components never multiply scores or usage.
function countAssertions(pass: boolean): SQL {
  const components = sql`jsonb_extract(grading_result, '$.componentResults')`;
  return sql`SUM(CASE
    WHEN grading_result IS NOT NULL
      AND json_valid(grading_result)
      AND json_type(${components}) = 'array' THEN (
      SELECT COUNT(*)
      FROM json_each(${components}) AS component
      WHERE CAST(json_extract(component.value, '$.pass') AS INTEGER) = ${pass ? sql`1` : sql`0`}
    )
    ELSE 0
  END)`;
}

export async function calculateFilteredMetrics(
  opts: FilteredMetricsOptions,
): Promise<PromptMetrics[]> {
  const { numPrompts, whereSql } = opts;

  try {
    // Check result count first (protect against OOM)
    const countResult = await getResultCount(whereSql);
    if (countResult > MAX_RESULTS_FOR_METRICS) {
      logger.warn(`Filtered result count ${countResult} exceeds limit ${MAX_RESULTS_FOR_METRICS}`, {
        evalId: opts.evalId,
      });
      throw new Error(`Result count ${countResult} exceeds maximum ${MAX_RESULTS_FOR_METRICS}`);
    }

    return await calculateWithOptimizedQuery(opts);
  } catch (error) {
    logger.error('Failed to calculate filtered metrics', { error });

    // Fallback: Return empty metrics
    return createEmptyMetricsArray(numPrompts);
  }
}

/**
 * Get count of filtered results (for OOM protection)
 *
 * SECURITY: Uses parameterized SQL query via Drizzle's sql template strings.
 */
async function getResultCount(whereSql: SQL<unknown>): Promise<number> {
  const db = await getDb();
  const query = sql`
    SELECT COUNT(*) as count
    FROM eval_results
    WHERE ${whereSql}
  `;

  const result = (await db.get(query)) as { count: number } | undefined;
  return result?.count || 0;
}

/** Aggregate all prompts together using parameterized SQL. */
async function calculateWithOptimizedQuery(opts: FilteredMetricsOptions): Promise<PromptMetrics[]> {
  const { numPrompts, whereSql } = opts;
  const db = await getDb();

  // Initialize empty metrics
  const metrics = createEmptyMetricsArray(numPrompts);
  const response = sql`response`;
  const gradingResult = sql`grading_result`;
  const incurredTargetPath = '$.tokenUsage.incurredTokenUsage';
  const gradingPath = '$.tokensUsed';
  const incurredGradingPath = '$.tokensUsed.incurredTokenUsage';
  const gradingCachePath = '$.metadata.cachedResponse';
  const responseCachePath = '$.cached';

  const responseCached = sql`COALESCE(json_extract(${response}, ${responseCachePath}), 0) = 1`;
  const gradingCached = sql`COALESCE(json_extract(${gradingResult}, ${gradingCachePath}), 0) = 1`;

  const target = jsonUsage(response, '$.tokenUsage');
  const attacker = jsonUsage(response, '$.tokenUsage.attacker');
  const internalGrading = jsonUsage(response, '$.tokenUsage.assertions');
  const grading = jsonUsage(gradingResult, gradingPath, gradingCached);

  const incurredTarget = incurredUsage(response, incurredTargetPath, target, responseCached);
  const incurredAttacker = incurredUsage(
    response,
    '$.tokenUsage.incurredTokenUsage.attacker',
    attacker,
    responseCached,
    incurredTargetPath,
  );
  const incurredInternalGrading = incurredUsage(
    response,
    '$.tokenUsage.incurredTokenUsage.assertions',
    internalGrading,
    responseCached,
    incurredTargetPath,
  );
  const incurredGrading = incurredUsage(
    gradingResult,
    incurredGradingPath,
    jsonUsage(gradingResult, gradingPath),
    gradingCached,
  );

  const basicMetricsQuery = sql`
    SELECT
      prompt_idx,
      SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) as pass_count,
      SUM(CASE WHEN success = 0 AND failure_reason != ${ResultFailureReason.ERROR} THEN 1 ELSE 0 END) as fail_count,
      SUM(CASE WHEN failure_reason = ${ResultFailureReason.ERROR} THEN 1 ELSE 0 END) as error_count,
      ${countAssertions(true)} as assert_pass_count,
      ${countAssertions(false)} as assert_fail_count,
      SUM(CASE WHEN json_extract(${response}, ${responseCachePath}) = 1 THEN 1 ELSE 0 END) as cache_hit_count,
      SUM(score) as total_score,
      SUM(latency_ms) as total_latency,
      SUM(cost) as total_cost,
      SUM(CASE WHEN json_extract(response, '$.incurredCost') IS NOT NULL
        OR json_extract(response, '$.cached') = 1 THEN 1 ELSE 0 END) as has_incurred_cost,
      SUM(COALESCE(json_extract(response, '$.incurredCost'),
        CASE WHEN json_extract(response, '$.cached') = 1 THEN 0 ELSE cost END, 0)) as incurred_cost,
      -- Token usage aggregation (token usage is inside response JSON)
      ${sumUsage('', target)},
      ${sumUsage('attacker_', attacker)},
      ${sumUsage('grading_', addUsage(internalGrading, grading))},
      SUM(
        CASE
          WHEN json_extract(response, ${incurredTargetPath}) IS NOT NULL
            OR json_extract(grading_result, ${incurredGradingPath}) IS NOT NULL
            OR ${responseCached}
            OR ${gradingCached}
          THEN 1
          ELSE 0
        END
      ) as has_incurred_usage,
      ${sumUsage('incurred_', incurredTarget)},
      ${sumUsage('incurred_attacker_', incurredAttacker)},
      ${sumUsage('incurred_grading_', addUsage(incurredInternalGrading, incurredGrading))}
    FROM eval_results
    WHERE ${whereSql}
    GROUP BY prompt_idx
    ORDER BY prompt_idx
  `;

  const basicResults = (await db.all(basicMetricsQuery)) as FilteredBasicMetricsRow[];

  // Populate basic metrics
  for (const row of basicResults) {
    const idx = row.prompt_idx;
    if (idx < 0 || idx >= numPrompts) {
      logger.warn(`Invalid prompt_idx ${idx}, expected 0-${numPrompts - 1}`);
      continue;
    }

    metrics[idx] = {
      score: row.total_score || 0,
      testPassCount: row.pass_count || 0,
      testFailCount: row.fail_count || 0,
      testErrorCount: row.error_count || 0,
      testCacheHitCount: row.cache_hit_count || 0,
      totalLatencyMs: row.total_latency || 0,
      cost: row.total_cost || 0,
      ...(row.has_incurred_cost ? { incurredCost: row.incurred_cost || 0 } : {}),
      tokenUsage: getFilteredTokenUsage(row),
      namedScores: {},
      namedScoresCount: {},
      namedScoreWeights: {},
      assertPassCount: row.assert_pass_count || 0,
      assertFailCount: row.assert_fail_count || 0,
    };
  }

  await aggregateNamedScores(metrics, whereSql);

  logger.debug('Filtered metrics calculated', {
    numPrompts,
    metricsCount: basicResults.length,
  });

  return metrics;
}

/**
 * Aggregate named scores using SQL json_each().
 * This is MUCH more efficient than fetching all results and parsing in JavaScript.
 *
 * SECURITY: Uses parameterized SQL query via Drizzle's sql template strings.
 *
 * Uses SQLite's json_each() to parse JSON in the database, avoiding the need
 * to fetch potentially thousands of rows into memory.
 */
async function aggregateNamedScores(
  metrics: PromptMetrics[],
  whereSql: SQL<unknown>,
): Promise<void> {
  const db = await getDb();

  // Use SQLite's json_each to parse JSON in database. When newer results include
  // grading_result.namedScoreWeights, row-level named scores are weighted averages, so we
  // multiply them back into weighted totals before aggregating prompt metrics.
  const query = sql`
    SELECT
      prompt_idx,
      score_entries.key as metric_name,
      SUM(
        CASE
          WHEN weight_entries.value IS NOT NULL THEN
            CAST(score_entries.value AS REAL) * CAST(weight_entries.value AS REAL)
          ELSE CAST(score_entries.value AS REAL)
        END
      ) as metric_sum,
      COUNT(*) as metric_count,
      SUM(
        CASE
          WHEN weight_entries.value IS NOT NULL THEN CAST(weight_entries.value AS REAL)
          ELSE 1
        END
      ) as metric_weight_total
    FROM eval_results
    JOIN json_each(eval_results.named_scores) as score_entries
    LEFT JOIN json_each(
      CASE
        WHEN grading_result IS NOT NULL
          AND json_valid(grading_result)
          AND json_type(json_extract(grading_result, '$.namedScoreWeights')) = 'object'
        THEN json_extract(grading_result, '$.namedScoreWeights')
        ELSE json('{}')
      END
    ) as weight_entries
      ON weight_entries.key = score_entries.key
    WHERE ${whereSql}
      AND named_scores IS NOT NULL
      AND json_valid(named_scores)
    GROUP BY prompt_idx, score_entries.key
  `;

  const results = (await db.all(query)) as Array<{
    prompt_idx: number;
    metric_name: string;
    metric_sum: number;
    metric_count: number;
    metric_weight_total: number;
  }>;

  // Populate named scores
  for (const row of results) {
    const idx = row.prompt_idx;
    if (idx >= 0 && idx < metrics.length && metrics[idx]) {
      metrics[idx].namedScores[row.metric_name] = row.metric_sum;
      metrics[idx].namedScoresCount[row.metric_name] = row.metric_count;
      metrics[idx].namedScoreWeights ||= {};
      metrics[idx].namedScoreWeights[row.metric_name] = row.metric_weight_total;
    }
  }
}

/**
 * Create empty metrics array initialized with zeros.
 * Used as fallback when calculation fails or no results found.
 */
function createEmptyMetricsArray(numPrompts: number): PromptMetrics[] {
  return Array.from({ length: numPrompts }, () => ({
    score: 0,
    testPassCount: 0,
    testFailCount: 0,
    testErrorCount: 0,
    testCacheHitCount: 0,
    assertPassCount: 0,
    assertFailCount: 0,
    totalLatencyMs: 0,
    tokenUsage: {
      total: 0,
      prompt: 0,
      completion: 0,
      cached: 0,
      numRequests: 0,
    },
    namedScores: {},
    namedScoresCount: {},
    namedScoreWeights: {},
    cost: 0,
  }));
}
