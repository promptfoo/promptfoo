import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../../database/index';
import { evalResultsTable } from '../../database/tables';
import { cloudConfig } from '../../globalConfig/cloud';
import logger from '../../logger';
import { makeRequest } from '../../util/cloud';
import invariant from '../../util/invariant';
import { AGENTIC_STRATEGIES_SET, isMultiTurnStrategy } from '../constants/strategies';

import type { ProviderResponse, TestCase, TestCaseWithPlugin } from '../../types/index';

function transformResult(
  testCase: TestCase,
  response: ProviderResponse | null,
  evalId: string,
): TestCase | null {
  try {
    const { strategyConfig: _strategyConfig, ...restMetadata } = testCase.metadata || {};
    const { strategyId } = restMetadata;
    const { provider } = testCase;
    const injectVar = typeof provider === 'string' ? undefined : provider?.config?.injectVar;

    // Replay a single-turn attack's final prompt. Multi-turn attacks restart from the original.
    let vars = testCase.vars;
    if (vars && AGENTIC_STRATEGIES_SET.has(strategyId) && !isMultiTurnStrategy(strategyId)) {
      const finalPrompt = response?.metadata?.redteamFinalPrompt;
      if (finalPrompt) {
        vars = { ...vars, [injectVar || 'prompt']: finalPrompt };
      }
    }

    const retry: TestCase = {
      ...testCase,
      vars,
      metadata: {
        ...restMetadata,
        originalEvalId: evalId,
        strategyConfig: undefined,
        retry: true,
      },
      assert: testCase.assert?.map((assertion) => ({
        ...assertion,
        metric: assertion.metric?.split('/')[0],
      })),
    };
    // Without a stored injection variable, run directly against the current target.
    if (!injectVar) {
      delete retry.provider;
    }
    return retry;
  } catch (e) {
    logger.debug(`Failed to transform test case: ${e}`);
    return null;
  }
}

export function deduplicateTests(tests: TestCase[]): TestCase[] {
  const seen = new Set<string>();
  return tests.filter((test) => {
    // Include strategyId in deduplication key - tests with the same prompt but different
    // strategies (e.g., plugin-only vs goat) should be considered different test cases
    const strategyId = test.metadata?.strategyId || 'none';
    const key = JSON.stringify({ vars: test.vars, strategyId });
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

async function getFailedTestCases(
  pluginId: string,
  targetId: string,
  limit: number = 100,
): Promise<TestCase[]> {
  const allTestCases: TestCase[] = [];

  try {
    // Try to fetch from cloud API if available
    if (cloudConfig.isEnabled()) {
      try {
        // makeRequest already prepends the apiHost and /api/v1/, so just pass the path
        // Use GET with query params
        const queryParams = new URLSearchParams({
          pluginId,
          targetId,
          limit: String(limit),
        });
        const response = await makeRequest(`results/failed-tests?${queryParams.toString()}`, 'GET');

        if (response.ok) {
          const data = await response.json();
          // Cloud API returns raw results with response field for transformation
          const cloudResults = data.results || [];
          const cloudTestCases = cloudResults
            .map((r: { testCase: TestCase; response: ProviderResponse | null; evalId: string }) =>
              transformResult(r.testCase, r.response, r.evalId),
            )
            .filter((tc: TestCase | null): tc is TestCase => tc !== null);
          allTestCases.push(...cloudTestCases);
        } else {
          logger.error(
            `Failed to fetch failed test cases from cloud API: ${response.status} ${response.statusText}`,
          );
        }
      } catch (cloudError) {
        logger.error(`Error fetching from cloud API: ${cloudError}`);
      }
    }

    // Always also check local SQLite database
    const db = await getDb();

    const targetResults = await db
      .select()
      .from(evalResultsTable)
      .where(
        and(
          eq(evalResultsTable.success, 0 as any),
          sql`json_valid(provider)`,
          sql`json_extract(provider, '$.id') = ${targetId}`,
        ),
      )
      .orderBy(desc(evalResultsTable.updatedAt))
      .limit(1);

    if (targetResults.length === 0) {
      return [];
    }

    const results = await db
      .select()
      .from(evalResultsTable)
      .where(
        and(
          eq(evalResultsTable.success, 0 as any),
          sql`json_valid(provider)`,
          sql`json_extract(provider, '$.id') = ${targetId}`,
          sql`json_valid(test_case)`,
          sql`json_extract(test_case, '$.metadata.pluginId') = ${pluginId}`,
        ),
      )
      .orderBy(desc(evalResultsTable.updatedAt))
      .limit(limit);

    const localTestCases = results
      .map((r) => {
        try {
          const testCase: TestCase =
            typeof r.testCase === 'string' ? JSON.parse(r.testCase) : r.testCase;
          const response = typeof r.response === 'string' ? JSON.parse(r.response) : r.response;

          return transformResult(testCase, response, r.evalId);
        } catch (e) {
          logger.debug(`Failed to parse test case: ${e}`);
          return null;
        }
      })
      .filter((tc): tc is NonNullable<typeof tc> => tc !== null);

    allTestCases.push(...localTestCases);

    // Deduplicate combined results from both cloud and local
    return deduplicateTests(allTestCases);
  } catch (error) {
    logger.error(`Error retrieving failed test cases: ${error}`);
    return [];
  }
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

      // Fetch only the number of tests we need for efficiency
      const failedTests = await getFailedTestCases(pluginId, targetId, maxTests);
      retryTestCases.push(...failedTests);
    }
  }

  const deduped = deduplicateTests(retryTestCases);
  logger.debug(`[RETRY STRATEGY] Returning ${deduped.length} retry test cases`);
  return deduped;
}
