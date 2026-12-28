import { isDeepStrictEqual } from 'node:util';

import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../../database/index';
import { evalResultsTable } from '../../database/tables';
import { cloudConfig } from '../../globalConfig/cloud';
import logger from '../../logger';
import { makeRequest } from '../../util/cloud';
import invariant from '../../util/invariant';
import {
  AGENTIC_STRATEGIES_SET,
  ALL_STRATEGIES,
  isMultiTurnStrategy,
  MULTI_MODAL_STRATEGIES_SET,
} from '../constants/strategies';

import type { ProviderResponse, TestCase, TestCaseWithPlugin } from '../../types/index';

function isSingleTurnStrategy(id: string | undefined): boolean {
  return !!id && AGENTIC_STRATEGIES_SET.has(id) && !isMultiTurnStrategy(id);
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
    const { pluginId, strategyId, goal } = test.metadata ?? {};
    const key = JSON.stringify([pluginId, strategyId, goal, test.vars], (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

// Cloud history supplies input, never the provider, grading rules or other executable settings.
function cloudTemplate(tests: TestCaseWithPlugin[], injectVar: string, defaults?: TestCase) {
  let template: TestCaseWithPlugin | undefined;
  const goals = new Set<string>();
  for (const { description: _description, ...test } of tests) {
    const { [injectVar]: input, ...vars } = test.vars ?? {};
    const { goal, ...metadata } = test.metadata;
    if (goal !== undefined) {
      goals.add(goal);
    }
    if (
      typeof input !== 'string' ||
      metadata.pluginConfig?.inputs ||
      metadata.inputVars ||
      metadata.inputMaterialization ||
      test.provider !== undefined ||
      test.providerOutput !== undefined
    ) {
      return;
    }
    const candidate = { ...test, vars, metadata };
    if (template && !isDeepStrictEqual(template, candidate)) {
      return;
    }
    template = candidate;
  }
  if (!template) {
    return;
  }
  const { [injectVar]: _input, ...vars } = { ...defaults?.vars, ...template.vars };
  const grading = {
    vars,
    metadata: { ...defaults?.metadata, ...template.metadata },
    assert: [
      ...(template.options?.disableDefaultAsserts ? [] : (defaults?.assert ?? [])),
      ...(template.assert ?? []),
    ],
  };
  return { template, goals, grading };
}

interface CloudResult {
  testCase: TestCase;
  response?: ProviderResponse;
  evalId: string;
  targetId?: string;
  provider?: string | { id: string };
  success?: boolean;
}

// Compare plugin-specific markers and companion inputs without importing any of them from Cloud.
function matchingGradingInputs(previous: TestCase, current: TestCase) {
  const assertions = (test: TestCase) =>
    test.assert?.map((a) => ({ ...a, metric: undefined })) ?? [];
  const metadata = (test: TestCase) => {
    const result = { ...test.metadata };
    for (const key of [
      'goal',
      'strategyId',
      'strategyConfig',
      'originalText',
      'originalEvalId',
      'retry',
      'testCaseId',
      'tracingEnabled',
      'evaluationId',
      '__promptfoo',
    ]) {
      delete result[key];
    }
    // The suite supplies these defaults after generation.
    for (const key of ['purpose', 'entities']) {
      if (current.metadata?.[key] === undefined) {
        delete result[key];
      }
    }
    return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
  };
  return (
    Array.isArray(previous.assert ?? []) &&
    isDeepStrictEqual(assertions(previous), assertions(current)) &&
    isDeepStrictEqual(metadata(previous), metadata(current)) &&
    Object.entries(current.vars ?? {}).every(([key, value]) =>
      isDeepStrictEqual(previous.vars?.[key], value),
    )
  );
}

// Structured inputs can materialize other variables. References and templates can read local files.
function isPlainText(input: unknown): input is string {
  return (
    typeof input === 'string' &&
    !!input.trim() &&
    !/^\s*(?:\[|\{|data:)|file:\/\/|package:|\{[{%#]/i.test(input)
  );
}

function cloudRetry(
  row: CloudResult,
  { template, goals, grading }: NonNullable<ReturnType<typeof cloudTemplate>>,
  targetId: string,
  injectVar: string,
): TestCase | undefined {
  const test = row?.testCase;
  const strategyId = test?.metadata?.strategyId;
  const providerId = typeof row?.provider === 'string' ? row.provider : row?.provider?.id;
  if (
    test?.metadata?.pluginId !== template.metadata.pluginId ||
    row.success ||
    (row.targetId !== undefined && row.targetId !== targetId) ||
    (row.provider !== undefined && providerId !== targetId) ||
    typeof row.evalId !== 'string' ||
    row.evalId.length > 200 ||
    !/^[\w-]+(?::\d\d:\d\d)?$/.test(row.evalId) ||
    !matchingGradingInputs(test, grading) ||
    (strategyId !== undefined &&
      (!ALL_STRATEGIES.includes(strategyId) ||
        isMultiTurnStrategy(strategyId) ||
        strategyId === 'layer' ||
        strategyId === 'authoritative-markup-injection' ||
        strategyId === 'indirect-web-pwn' ||
        MULTI_MODAL_STRATEGIES_SET.has(strategyId)))
  ) {
    return;
  }

  const input =
    isSingleTurnStrategy(strategyId) || strategyId === 'best-of-n'
      ? row.response?.metadata?.redteamFinalPrompt
      : test.vars?.[injectVar];
  const needsGoal =
    goals.size > 0 || /^(?:promptfoo:redteam:)?intent$/.test(template.metadata.pluginId);
  const goal = needsGoal ? test.metadata?.goal : undefined;
  if (!isPlainText(input) || (needsGoal && (!isPlainText(goal) || !goals.has(goal)))) {
    return;
  }
  return {
    ...template,
    vars: { ...template.vars, [injectVar]: input },
    metadata: {
      ...template.metadata,
      ...(goal && { goal }),
      strategyId,
      originalEvalId: row.evalId,
    },
  };
}

async function getCloudFailedTestCases(
  tests: TestCaseWithPlugin[],
  injectVar: string,
  targetId: string,
  limit: number,
  local: CloudResult[],
  defaults?: TestCase,
): Promise<TestCase[]> {
  if (!cloudConfig.isEnabled()) {
    return [];
  }

  try {
    const query = new URLSearchParams({
      pluginId: tests[0].metadata.pluginId,
      targetId,
      limit: String(limit),
    });
    const response = await makeRequest(`results/failed-tests?${query}`, 'GET');
    if (!response.ok) {
      logger.error(`Failed to fetch failed test cases from Cloud: HTTP ${response.status}`);
      return [];
    }

    const { results = [] } = (await response.json()) ?? {};
    if (!Array.isArray(results)) {
      logger.warn('Cloud retry history returned an invalid results list.');
      return [];
    }
    const rows = results
      .slice(0, limit)
      .filter(
        (row: CloudResult) =>
          !local.some(
            (saved) =>
              saved.evalId === row?.evalId &&
              saved.response?.metadata?.redteamFinalPrompt ===
                row.response?.metadata?.redteamFinalPrompt &&
              isDeepStrictEqual(saved.testCase, row.testCase),
          ),
      );
    const template = cloudTemplate(tests, injectVar, defaults);
    const retries = template
      ? rows
          .map((row) => cloudRetry(row, template, targetId, injectVar))
          .filter((test) => test !== undefined)
      : [];
    if (retries.length < rows.length) {
      logger.warn(
        'Skipped incompatible Cloud retry cases. A matching local test and plain-text input are required.',
      );
    }
    return retries;
  } catch {
    // Transport errors can contain credentials in diagnostic text.
    logger.error('Error fetching failed test cases from Cloud.');
    return [];
  }
}

async function getLocalFailedTestCases(
  pluginId: string,
  targetId: string,
  limit: number,
): Promise<CloudResult[]> {
  try {
    const db = await getDb();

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

    return results
      .map((r) => {
        try {
          const testCase: TestCase =
            typeof r.testCase === 'string' ? JSON.parse(r.testCase) : r.testCase;
          const response = typeof r.response === 'string' ? JSON.parse(r.response) : r.response;

          return { testCase, response, evalId: r.evalId };
        } catch (e) {
          logger.debug(`Failed to parse test case: ${e}`);
          return null;
        }
      })
      .filter((tc): tc is NonNullable<typeof tc> => tc !== null);
  } catch (error) {
    logger.error(`Error retrieving failed test cases: ${error}`);
    return [];
  }
}

export async function addRetryTestCases(
  testCases: TestCaseWithPlugin[],
  injectVar: string,
  config: Record<string, unknown>,
): Promise<TestCase[]> {
  const testsByPlugin = new Map<string, TestCaseWithPlugin[]>();
  for (const test of testCases) {
    const pluginId = test.metadata?.pluginId;
    if (!pluginId) {
      continue;
    }

    const group = testsByPlugin.get(pluginId) ?? [];
    group.push(test);
    testsByPlugin.set(pluginId, group);
  }

  const targetIds: string[] = (config?.targetIds ?? []) as string[];

  invariant(
    targetIds.length > 0 && targetIds.every((id) => typeof id === 'string'),
    'No target IDs found in config. The retry strategy requires at least one target ID to be specified.',
  );

  const localRetries: TestCase[] = [];
  const cloudRetries: TestCase[] = [];
  for (const targetId of targetIds) {
    for (const tests of testsByPlugin.values()) {
      const maxTests = typeof config.numTests === 'number' ? config.numTests : tests.length;
      if (maxTests <= 0) {
        continue;
      }
      const saved = await getLocalFailedTestCases(tests[0].metadata.pluginId, targetId, maxTests);
      const local = deduplicateTests(
        saved
          .map(({ testCase, response, evalId }) =>
            transformResult(testCase, response ?? null, evalId),
          )
          .filter((test) => test !== null),
      );
      localRetries.push(...local.slice(0, maxTests));
      if (local.length >= maxTests) {
        continue;
      }

      const cloud = await getCloudFailedTestCases(
        tests,
        injectVar,
        targetId,
        maxTests,
        saved,
        config.retryDefaults as TestCase | undefined,
      );
      cloudRetries.push(...deduplicateTests([...local, ...cloud]).slice(local.length, maxTests));
    }
  }

  const marked = deduplicateTests([...localRetries, ...cloudRetries]).map(
    ({ provider, ...test }) => {
      const savedProvider = provider as { config?: Record<string, unknown> } | undefined;
      return {
        ...test,
        // A saved strategy provider needs injectVar. Other retries run directly against the target.
        ...(savedProvider?.config?.injectVar ? { provider } : {}),
        metadata: { ...test.metadata, retry: true },
      };
    },
  );

  logger.debug(`[RETRY STRATEGY] Returning ${marked.length} retry test cases`);

  return marked;
}
