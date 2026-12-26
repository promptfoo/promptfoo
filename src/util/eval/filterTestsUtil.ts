import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import {
  deduplicateTestCases,
  extractRuntimeVars,
  filterRuntimeVars,
  matchesProviderAndScenario,
} from '../../util/comparison';
import { pathExists } from '../../util/file';
import { readOutput, resultIsForTestCase } from '../../util/index';

import type { EvaluateResult, TestCase, TestSuite, UnifiedConfig } from '../../types/index';

type Tests = NonNullable<TestSuite['tests']>;

export class InvalidResultsFileError extends Error {}

/**
 * Predicate function for filtering test results
 */
type ResultFilterFn = (result: EvaluateResult) => boolean;
type TestFilterFn = (test: TestCase) => boolean;

/**
 * Merges defaultTest.vars into a test case's vars for comparison purposes.
 * This mirrors what prepareTests does in the evaluator, ensuring that when
 * we compare stored results (which have merged vars) with fresh test cases
 * (which don't), the vars will match.
 */
function mergeDefaultVars(test: TestCase, defaultTest: TestSuite['defaultTest']): TestCase {
  if (!defaultTest || typeof defaultTest === 'string') {
    return test;
  }
  return {
    ...test,
    metadata: { ...defaultTest.metadata, ...test.metadata },
    vars: {
      ...defaultTest.vars,
      ...test.vars,
    },
  };
}

async function loadResults(
  pathOrId: string,
): Promise<{ results: EvaluateResult[]; config?: Partial<UnifiedConfig> }> {
  const json = pathOrId.toLowerCase().endsWith('.json');
  try {
    // Only mixed-case JSON names can be both reports and stored IDs.
    let useFile = pathOrId.endsWith('.json');
    if (json && !useFile) {
      const explicit =
        path.isAbsolute(pathOrId) || /^\.{1,2}\//.test(pathOrId.split(path.sep).join('/'));
      useFile = (explicit && (await pathExists(pathOrId))) || !(await getDbIfExists());
    }
    const eval_ = useFile ? undefined : await Eval.findById(pathOrId);
    if (json && !eval_) {
      const { results, config } = readOutput(pathOrId);
      if (
        !Array.isArray(results?.results) ||
        results.results.some((row) => typeof row?.success !== 'boolean')
      ) {
        throw new Error('Invalid results array');
      }
      return { results: results.results, config };
    }
    if (!eval_) {
      logger.warn(`[filterTestsByResults] Evaluation not found: ${pathOrId}`);
      return { results: [] };
    }
    const summary = await eval_.toEvaluateSummary();
    return { results: summary.results, config: eval_.config };
  } catch (error) {
    if (json) {
      throw new InvalidResultsFileError(
        `Could not load evaluation results from "${pathOrId}". Provide a readable Promptfoo JSON export.`,
      );
    }
    logger.warn(`[filterTestsByResults] Error loading results: ${error}`);
    return { results: [] };
  }
}

// CSV labels and other names can change. Use them only to disambiguate
// tests when the provider and input match several current definitions.
function disambiguate(matches: { test: TestCase; merged: TestCase }[], result: EvaluateResult) {
  if (matches.length === 1) {
    return [matches[0].test];
  }
  const description = result.testCase?.description;
  const named = description
    ? matches.filter(({ test }) => test.description === description)
    : matches;
  // The saved source index belongs to the prior config, not the current one.
  const metadata = (test: TestCase) => ({ ...test?.metadata, __promptfoo: undefined });
  const sameMetadata = named.filter(({ merged }) =>
    isDeepStrictEqual(metadata(merged), metadata(result.testCase)),
  );
  if (sameMetadata.length === 1 && result.testCase?.metadata) {
    return [sameMetadata[0].test];
  }
  const byKey = new Map<string, TestCase>();
  for (const { test } of named) {
    const key = JSON.stringify([
      test.metadata?.strategyId || 'none',
      test.metadata?.__promptfoo?.scenarioIndex,
      test.metadata?.conversationId,
    ]);
    if (!byKey.has(key)) {
      byKey.set(key, test);
    }
  }
  // Older exports have no testCase. Keep the first equivalent input when
  // no distinct assertion could be lost.
  const legacy = !result.testCase && named.every(({ test }) => !test.assert);
  if (!named.length || (!legacy && byKey.size !== named.length)) {
    throw new InvalidResultsFileError(
      'Ambiguous saved test. Give tests with identical inputs distinct, stable descriptions.',
    );
  }
  return [...byKey.values()];
}

// Preserve the full transform input. Only pin members of a single unchanged array.
function selectArrayMember(test: TestCase, saved: TestCase, vars: TestCase['vars']) {
  const arrays = Object.entries(vars ?? {}).filter(([, value]) => Array.isArray(value));
  if (arrays.length !== 1) {
    return;
  }
  const [key, values] = arrays[0];
  const value = saved.vars?.[key];
  if (Array.isArray(values) && typeof value === 'string' && values.includes(value)) {
    const internal = test.metadata?.__promptfoo;
    const selectedVarIndices = internal?.selectedVarIndices ?? { key, indices: [] };
    selectedVarIndices.indices.push(values.indexOf(value));
    test.metadata = { ...test.metadata, __promptfoo: { ...internal, selectedVarIndices } };
  }
}

function matchResults(
  tests: Tests,
  suite: TestSuite,
  filteredResults: EvaluateResult[],
  config: Partial<UnifiedConfig> | undefined,
) {
  const { defaultTest, extensions, scenarios } = suite;
  const hasHooks = Boolean(extensions?.length);
  const data = scenarios?.flatMap((scenario) => scenario.config);
  // Match in report order, but execute in config order. A newer report with merged
  // defaults outranks a legacy match, then prefer the row with saved session state.
  const candidates = tests.map((test) => ({
    test,
    merged: mergeDefaultVars(test, defaultTest),
  }));
  const matched = new Map<TestCase, { vars: TestCase['vars']; rank: number }>();
  const unmatched: EvaluateResult[] = [];
  const defaultTransform =
    typeof defaultTest === 'object' ? defaultTest?.options?.transformVars : undefined;
  const savedScenarios = config?.scenarios?.flatMap((scenario) =>
    typeof scenario === 'string'
      ? []
      : scenario.config.map(({ vars }) => ({ vars, tests: scenario.tests })),
  );
  // Older exports may lack the original config. In that case a unique
  // name and transform can still identify the definition without running it.
  function matchSource(result: EvaluateResult) {
    const previous = result.testCase;
    const transform = previous?.options?.transformVars;
    const internal = previous?.metadata?.__promptfoo;
    const scenario = internal?.scenarioIndex;
    if (!previous || (!transform && !hasHooks)) {
      return [];
    }
    const savedScenario = savedScenarios?.[scenario];
    const authored = scenario === undefined ? config?.tests : savedScenario?.tests;
    const index = internal?.sourceTestIndex;
    const source = Array.isArray(authored) && Number.isInteger(index) ? authored[index] : undefined;
    const original =
      source && typeof source === 'object' && !('path' in source) ? source : undefined;
    const possible = candidates.filter(
      ({ test, merged }) =>
        (scenario !== undefined ||
          (test.options?.transformVars || defaultTransform) === transform) &&
        matchesProviderAndScenario(result, merged) &&
        (original
          ? isDeepStrictEqual(test.vars ?? {}, 'vars' in original ? (original.vars ?? {}) : {})
          : test.description === previous.description),
    );
    if (
      original &&
      (!possible.length || !isDeepStrictEqual(savedScenario?.vars, data?.[scenario]?.vars))
    ) {
      // A removed transformed row is not a generated case or an unrelated
      // current test that happens to have the same post-transform input.
      return undefined;
    }
    if (!original && possible.length > 1) {
      throw new InvalidResultsFileError(
        'Ambiguous transformed test. Provide an export with the original config or use unique descriptions.',
      );
    }
    return possible;
  }

  for (const result of filteredResults) {
    let matches = matchSource(result);
    if (!matches) {
      continue;
    }
    const fromSource = matches.length > 0;
    // Prefer the saved file reference, but allow rendered inputs from older
    // reports to match when the suite has no matching file (#5849).
    const vars = result.testCase?.vars;
    if (
      !matches.length &&
      vars &&
      Object.values(vars).some((value) => typeof value === 'string' && value.startsWith('file://'))
    ) {
      const saved = { ...result, vars };
      matches = candidates.filter(({ merged }) => resultIsForTestCase(saved, merged));
    }
    if (!matches.length) {
      matches = candidates.filter(({ merged }) => resultIsForTestCase(result, merged));
    }
    const legacy = !matches.length;
    if (legacy && defaultTest) {
      matches = candidates.filter(({ test }) => resultIsForTestCase(result, test));
    }
    if (!matches.length) {
      unmatched.push(result);
      continue;
    }

    const selected = disambiguate(matches, result);
    const runtime = extractRuntimeVars(result.vars);
    const rank = (legacy ? 0 : 2) + Number(Boolean(runtime));
    for (const test of selected) {
      if (fromSource && !hasHooks && result.testCase?.options?.transformVars) {
        selectArrayMember(test, result.testCase, {
          ...(typeof defaultTest === 'object' ? defaultTest.vars : {}),
          ...data?.[test.metadata?.__promptfoo?.scenarioIndex]?.vars,
          ...test.vars,
        });
      }
      if ((matched.get(test)?.rank ?? -1) < rank) {
        matched.set(test, { vars: runtime, rank });
      }
    }
  }
  const matchedTests = tests
    .filter((test) => matched.has(test))
    .map((test) => {
      const runtime = matched.get(test)?.vars;
      return runtime ? { ...test, vars: { ...test.vars, ...runtime } } : test;
    });
  return { matchedTests, unmatched };
}

/**
 * Filters tests based on previous evaluation results
 * @param testSuite - Test suite to filter
 * @param pathOrId - JSON results file path or eval ID
 * @param filterFn - Predicate to determine which results to include
 * @param extractedTestFilter - Optional predicate for runtime-generated tests extracted from results
 * @returns Filtered array of tests
 */
export async function filterTestsByResults(
  testSuite: TestSuite & { prepareReportTests?: (legacy: boolean) => Promise<Tests> },
  pathOrId: string,
  filterFn: ResultFilterFn,
  extractedTestFilter?: TestFilterFn,
): Promise<Tests> {
  if (!testSuite.tests) {
    logger.debug('[filterTestsByResults] No tests in test suite');
    return [];
  }

  logger.debug(`[filterTestsByResults] Loading results from: ${pathOrId}`);

  const { results, config } = await loadResults(pathOrId);
  const filteredResults = results.filter(filterFn);
  logger.debug(`[filterTestsByResults] Found ${filteredResults.length} matching results`);

  if (filteredResults.length === 0) {
    return [];
  }

  const legacy =
    !config && filteredResults.every((result) => !result.testCase?.options?.transformVars);
  const tests = (await testSuite.prepareReportTests?.(legacy)) ?? testSuite.tests;
  const { matchedTests, unmatched } = matchResults(tests, testSuite, filteredResults, config);
  const extractedTests: TestCase[] = [];

  // Extract tests from unmatched results
  for (const result of unmatched) {
    // Skip if no testCase data available
    if (!result.testCase) {
      logger.debug('[filterTestsByResults] Skipping result without testCase data for extraction');
      continue;
    }

    // An unmatched configured scenario row is not a runtime-generated test.
    if (
      result.testCase.metadata?.__promptfoo?.scenarioIndex !== undefined ||
      /^__scenario_\d+__$/.test(result.testCase.metadata?.conversationId)
    ) {
      continue;
    }
    if (extractedTestFilter && !extractedTestFilter(result.testCase)) {
      continue;
    }

    // Extract test case, filtering runtime vars and omitting provider (security)
    const extractedTest: TestCase = {
      description: result.testCase.description,
      vars: filterRuntimeVars(result.testCase.vars) || {},
      assert: result.testCase.assert,
      metadata: result.testCase.metadata,
      options: result.testCase.options,
      // Intentionally omit: provider (security - may contain stale credentials)
    };
    extractedTests.push(extractedTest);
  }

  if (extractedTests.length > 0) {
    logger.info(
      `[filterTestsByResults] Extracted ${extractedTests.length} runtime-generated test(s) from results`,
    );
  }

  if (matchedTests.length === 0 && extractedTests.length === 0) {
    logger.warn(
      `[filterTestsByResults] No tests matched ${filteredResults.length} filtered results. ` +
        'Check the variables and provider in the current suite against the saved results.',
    );
  }

  // Deduplicate and return combined tests
  return deduplicateTestCases([...matchedTests, ...extractedTests]);
}
