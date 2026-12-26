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
    const { strategyConfig: _strategyConfig, ...restMetadata } = testCase.metadata || {};
    const strategyId = testCase.metadata?.strategyId;

    // For single-turn strategies, use the final attack prompt from the response
    // This is the prompt that was actually used in the successful/failed attack
    let finalVars = testCase.vars;
    if (isSingleTurnStrategy(strategyId) && testCase.vars) {
      const redteamFinalPrompt = response?.metadata?.redteamFinalPrompt;
      if (redteamFinalPrompt) {
        // Find the injectVar key (usually 'prompt') and replace with final prompt
        const injectVar = (testCase.provider as any)?.config?.injectVar || 'prompt';
        finalVars = {
          ...testCase.vars,
          [injectVar]: redteamFinalPrompt,
        };
      }
    }

    return {
      ...testCase,
      vars: finalVars,
      metadata: {
        ...restMetadata,
        originalEvalId: evalId,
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

export function deduplicateTests(tests: TestCase[]): TestCase[] {
  const seen = new Set<string>();
  return tests.filter((test) => {
    // Identical inputs can exercise different policies, filters or graders.
    const {
      pluginId,
      strategyId,
      policyId,
      policy,
      pluginConfig,
      language,
      contextId,
      contextVars,
    } = test.metadata ?? {};
    const key = JSON.stringify([
      test.vars,
      pluginId,
      strategyId,
      policyId,
      policy,
      pluginConfig,
      language,
      contextId,
      contextVars,
    ]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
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
  let matches: TestCase[] = [];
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
          if (test) {
            matches.push(test);
          }
        }
        matches = deduplicateTests(matches);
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

  return matches.slice(0, limit);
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

      // Use the stored provider from the database if it exists and has injectVar
      // Only add injectVar if it's missing from an agentic strategy test
      const testsWithProvider = failedTests.map((test) => {
        const existingProvider = test.provider as
          | { id?: string; config?: Record<string, unknown> }
          | undefined;

        // If test already has a complete provider with injectVar, use it directly
        if (existingProvider?.config?.injectVar) {
          return test;
        }

        // Strip the provider - these run directly against the target
        const { provider: _provider, ...testWithoutProvider } = test;
        return testWithoutProvider;
      });

      retryTestCases.push(...testsWithProvider);
    }
  }

  const deduped = deduplicateTests(retryTestCases);

  // Mark all retry tests with retry: true flag, preserve original strategyId (even if undefined)
  const marked = deduped.map((test) => ({
    ...test,
    metadata: {
      ...test.metadata,
      retry: true,
    },
  }));

  logger.debug(`[RETRY STRATEGY] Returning ${marked.length} retry test cases`);

  return marked;
}
