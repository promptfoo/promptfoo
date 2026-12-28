import { isDeepStrictEqual } from 'util';

import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../../database/index';
import { evalResultsTable } from '../../database/tables';
import { cloudConfig } from '../../globalConfig/cloud';
import logger from '../../logger';
import { makeRequest } from '../../util/cloud';
import invariant from '../../util/invariant';
import { AGENTIC_STRATEGIES, MULTI_TURN_STRATEGIES } from '../constants/strategies';

import type { ProviderResponse, TestCase, TestCaseWithPlugin } from '../../types/index';

// Single-turn strategies = AGENTIC but NOT MULTI_TURN
// These strategies iterate to find successful attacks but each attempt is a single turn
const SINGLE_TURN_STRATEGIES = AGENTIC_STRATEGIES.filter(
  (s) => !MULTI_TURN_STRATEGIES.includes(s as any),
);

function isSingleTurnStrategy(strategyId: string | undefined): boolean {
  return strategyId ? SINGLE_TURN_STRATEGIES.includes(strategyId as any) : false;
}

/**
 * Transform a raw result (testCase + response) into a TestCase ready for retry
 * Handles redteamFinalPrompt extraction for single-turn strategies
 */
function transformResult(
  testCase: TestCase,
  response: ProviderResponse | null,
  evalId: string,
): TestCase | null {
  try {
    const { provider, ...rest } = testCase;
    const injectVar = (provider as { config?: { injectVar?: string } } | undefined)?.config
      ?.injectVar;
    const finalPrompt = response?.metadata?.redteamFinalPrompt;
    const vars =
      finalPrompt && testCase.vars && isSingleTurnStrategy(testCase.metadata?.strategyId)
        ? { ...testCase.vars, [injectVar || 'prompt']: finalPrompt }
        : testCase.vars;

    return {
      ...rest,
      // Only agentic providers with an injection variable wrap the target.
      ...(injectVar && { provider }),
      vars,
      metadata: {
        ...testCase.metadata,
        originalEvalId: evalId,
        retry: true,
        strategyConfig: undefined,
      },
      assert: testCase.assert?.map((assertion) => ({
        ...assertion,
        metric: assertion.metric?.split('/')[0],
      })),
    } as TestCase;
  } catch (e) {
    logger.debug(`Failed to transform test case: ${e}`);
    return null;
  }
}

// Compare replay inputs and grading, ignoring provenance from previous evaluations.
function uniqueReplays() {
  const seen = new Set<string>();
  return (test: TestCase) => {
    const m = test.metadata ?? {};
    const key = JSON.stringify([
      test.vars,
      test.provider,
      test.assert,
      test.threshold,
      test.options,
      m.pluginId,
      m.strategyId,
      m.policyId,
      m.policy,
      m.pluginConfig,
      m.language,
      m.contextId,
      m.contextVars,
    ]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  };
}

type HistoricalFailure = { testCase: TestCase; response: ProviderResponse | null; evalId: string };

// Cloud history has no cursor or context filter and accepts at most 1,000 rows.
const MAX_CLOUD_HISTORY = 1000;

async function getFailedTestCases(
  pluginId: string,
  targetId: string,
  limit: number,
  { contextId, contextVars }: Record<string, unknown>,
): Promise<TestCase[]> {
  const matches: TestCase[] = [];
  const unique = uniqueReplays();
  async function collect(load: (size: number) => Promise<HistoricalFailure[]>, maxSize: number) {
    let size = Math.min(limit, maxSize);
    try {
      while (matches.length < limit) {
        const rows = await load(size);
        for (const { testCase, response, evalId } of rows) {
          const metadata = testCase?.metadata;
          if (
            !metadata ||
            metadata.pluginId !== pluginId ||
            metadata.contextId !== contextId ||
            !isDeepStrictEqual(metadata.contextVars ?? {}, contextVars ?? {})
          ) {
            continue;
          }
          const test = transformResult(testCase, response, evalId);
          if (test && unique(test)) {
            matches.push(test);
            if (matches.length >= limit) {
              return;
            }
          }
        }
        if (rows.length < size || size >= maxSize) {
          break;
        }
        // Expand only when other contexts or duplicates filled the initial window.
        size = Math.min(maxSize, Math.max(10, size * 4));
      }
    } catch (error) {
      logger.warn('Could not load retry history', { error });
    }
  }

  if (cloudConfig.isEnabled()) {
    await collect(async (size) => {
      const query = new URLSearchParams({ pluginId, targetId, limit: String(size) });
      const response = await makeRequest(`results/failed-tests?${query}`, 'GET');
      if (!response.ok) {
        throw new Error(`Failed to load cloud history: HTTP ${response.status}`);
      }
      return (await response.json()).results ?? [];
    }, MAX_CLOUD_HISTORY);
  }

  await collect(
    async (size) => {
      const db = await getDb();
      return db
        .select({
          testCase: evalResultsTable.testCase,
          response: evalResultsTable.response,
          evalId: evalResultsTable.evalId,
        })
        .from(evalResultsTable)
        .where(
          and(
            eq(evalResultsTable.success, false),
            sql`json_valid(provider)`,
            sql`json_extract(provider, '$.id') = ${targetId}`,
            sql`json_valid(test_case)`,
            sql`json_extract(test_case, '$.metadata.contextId') IS ${contextId ?? null}`,
            sql`json_extract(test_case, '$.metadata.pluginId') = ${pluginId}`,
          ),
        )
        .orderBy(desc(evalResultsTable.updatedAt))
        .limit(size);
    },
    Math.max(limit, MAX_CLOUD_HISTORY),
  );

  return matches;
}

export async function addRetryTestCases(
  testCases: TestCaseWithPlugin[],
  _injectVar: string, // Unused - provider config (including injectVar) comes from stored test cases
  config: Record<string, unknown>,
): Promise<TestCase[]> {
  // Count test cases by plugin ID
  const testsByPlugin = new Map<string, number>();
  for (const test of testCases) {
    const pluginId = test.metadata?.pluginId;
    if (!pluginId) {
      continue;
    }

    testsByPlugin.set(pluginId, (testsByPlugin.get(pluginId) ?? 0) + 1);
  }

  const targetIds: string[] = (config?.targetIds ?? []) as string[];

  invariant(
    targetIds.length > 0 && targetIds.every((id) => typeof id === 'string'),
    'No target IDs found in config. The retry strategy requires at least one target ID to be specified.',
  );

  // For each plugin, get its failed test cases
  const retryTestCases: TestCase[] = [];
  for (const targetId of targetIds) {
    for (const [pluginId, count] of testsByPlugin.entries()) {
      // Use configured numTests if available, otherwise use original test count
      const maxTests = typeof config.numTests === 'number' ? config.numTests : count;

      const failedTests = await getFailedTestCases(pluginId, targetId, maxTests, config);

      retryTestCases.push(...failedTests);
    }
  }

  return retryTestCases.filter(uniqueReplays());
}
