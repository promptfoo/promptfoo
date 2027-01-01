import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import {
  deduplicateTestCases,
  extractRuntimeVars,
  filterRuntimeVars,
  getTestCaseDeduplicationKey,
} from '../../util/comparison';
import { configuredVariableChoices, mergeVariableOrigins, pathExists } from '../../util/file';
import { readOutput, resultIsForTestCase } from '../../util/index';

import type { EvaluateResult, TestCase, TestSuite, Vars } from '../../types/index';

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
    vars: {
      ...defaultTest.vars,
      ...test.vars,
    },
  };
}

// The report includes fields added by transformVars. Match every configured
// input and the transform itself. Only the current transform may recreate
// the extra fields, and it runs during evaluation, never during matching.
function matchesTransformInputs(
  result: EvaluateResult,
  configured: TestCase,
  defaults: TestCase | undefined,
  saved: Vars,
): boolean {
  const transform = configured.options?.transformVars ?? defaults?.options?.transformVars;
  if (
    !transform ||
    typeof transform !== 'string' ||
    transform !== result.testCase.options?.transformVars
  ) {
    return false;
  }
  const inputs = Object.fromEntries(
    Object.entries(saved).filter(([key]) =>
      Object.prototype.hasOwnProperty.call(configured.vars, key),
    ),
  );
  return resultIsForTestCase({ ...result, vars: inputs }, configured);
}

// result.vars can contain rendered templates or loaded text. Match the
// original sources, substituting only independently validated choices.
function matchConfiguredSource(
  suite: TestSuite,
  result: EvaluateResult,
  saved: Vars,
  isChoice: ReturnType<typeof configuredVariableChoices>,
): TestCase | undefined {
  const entries = Object.entries(saved);
  if (!entries.length) {
    return undefined;
  }
  const defaults = typeof suite.defaultTest === 'object' ? suite.defaultTest : undefined;
  const exact: TestCase[] = [];
  const transformed: TestCase[] = [];
  for (const test of suite.tests ?? []) {
    const strategy = test.metadata?.strategyId ?? defaults?.metadata?.strategyId ?? 'none';
    if (strategy !== (result.testCase.metadata?.strategyId ?? 'none')) {
      continue;
    }
    const disabled = test.options?.disableVarExpansion ?? defaults?.options?.disableVarExpansion;
    const choices = disabled
      ? []
      : entries.filter(([name, value]) => {
          const owner = Object.prototype.hasOwnProperty.call(test.vars ?? {}, name)
            ? test
            : defaults;
          return owner && typeof value === 'string' && isChoice(owner, name, value);
        });
    const row = {
      ...test,
      vars: { ...test.vars, ...Object.fromEntries(choices), ...extractRuntimeVars(result.vars) },
      options: choices.length ? { ...test.options, disableVarExpansion: true } : test.options,
    };
    const configured = mergeDefaultVars(row, defaults);
    const exactMatch = resultIsForTestCase({ ...result, vars: saved }, configured);
    if (!exactMatch && !matchesTransformInputs(result, configured, defaults, saved)) {
      continue;
    }
    // Selected defaults become explicit overrides in the replay row. Use the
    // original layers to retain the literal flag on an imported choice.
    if (defaults && choices.length) {
      mergeVariableOrigins(row, defaults, test);
    }
    (exactMatch ? exact : transformed).push(row);
  }

  const matches = exact.length ? exact : transformed;
  if (matches.length < 2) {
    return matches[0];
  }
  // Shared inputs alone cannot identify which assertions failed.
  const sameAssertions = matches.filter((test) => {
    const inherited = test.options?.disableDefaultAsserts ? [] : (defaults?.assert ?? []);
    return isDeepStrictEqual([...inherited, ...(test.assert ?? [])], result.testCase.assert ?? []);
  });
  return sameAssertions.length === 1 ? sameAssertions[0] : undefined;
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
  testSuite: TestSuite,
  pathOrId: string,
  filterFn: ResultFilterFn,
  extractedTestFilter?: TestFilterFn,
): Promise<Tests> {
  if (!testSuite.tests) {
    logger.debug('[filterTestsByResults] No tests in test suite');
    return [];
  }

  logger.debug(`[filterTestsByResults] Loading results from: ${pathOrId}`);

  let results: { results: EvaluateResult[] };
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
      results = readOutput(pathOrId).results;
      if (
        !Array.isArray(results?.results) ||
        results.results.some((row) => typeof row?.success !== 'boolean')
      ) {
        throw new Error('Invalid results array');
      }
    } else {
      if (!eval_) {
        logger.warn(`[filterTestsByResults] Evaluation not found: ${pathOrId}`);
        return [];
      }
      const summary = await eval_.toEvaluateSummary();
      if ('results' in summary) {
        results = { results: summary.results };
      } else {
        logger.debug('[filterTestsByResults] No results in evaluation summary');
        return [];
      }
    }
  } catch (error) {
    if (json) {
      throw new InvalidResultsFileError(
        `Could not load evaluation results from "${pathOrId}". Provide a readable Promptfoo JSON export.`,
      );
    }
    logger.warn(`[filterTestsByResults] Error loading results: ${error}`);
    return [];
  }

  const filteredResults = results.results.filter(filterFn);
  logger.debug(
    `[filterTestsByResults] Found ${filteredResults.length} matching results out of ${results.results.length} total`,
  );

  if (filteredResults.length === 0) {
    return [];
  }

  // Log unique test cases in filtered results for debugging
  const uniqueVarsInResults = new Set(
    filteredResults.map((r) => JSON.stringify(filterRuntimeVars(r.vars))),
  );
  logger.debug(
    `[filterTestsByResults] ${uniqueVarsInResults.size} unique test cases (by vars) in filtered results`,
  );

  // Match tests against filtered results and restore runtime vars.
  // We try two matching strategies:
  // 1. First, try with defaultTest.vars merged (for new results where defaults are merged)
  // 2. Fallback: try without merging defaults (for old results that don't have defaults merged)
  // This ensures backward compatibility with results stored before the merge was consistent.
  //
  // When a match is found, we restore runtime variables (like _conversation, sessionId)
  // from the result into the test so they're available during re-evaluation.
  const matchedTests: Tests = [];

  for (const test of testSuite.tests) {
    const testWithDefaults = mergeDefaultVars(test, testSuite.defaultTest);

    // Try matching with merged defaults first (new results)
    // Prefer results that have runtime vars to ensure we restore them when available.
    // This prevents issues when a test matches multiple results and only some have runtime vars.
    let matchedResult = filteredResults.find(
      (result) =>
        resultIsForTestCase(result, testWithDefaults) &&
        extractRuntimeVars(result.vars) !== undefined,
    );

    // Fallback: any matching result (even without runtime vars)
    if (!matchedResult) {
      matchedResult = filteredResults.find((result) =>
        resultIsForTestCase(result, testWithDefaults),
      );
    }

    // Fallback: try matching without defaults (old results that don't have defaults merged)
    if (!matchedResult) {
      const hasDefaultVars =
        testSuite.defaultTest &&
        typeof testSuite.defaultTest !== 'string' &&
        testSuite.defaultTest.vars &&
        Object.keys(testSuite.defaultTest.vars).length > 0;

      if (hasDefaultVars) {
        // Again, prefer results with runtime vars first
        matchedResult = filteredResults.find(
          (result) =>
            resultIsForTestCase(result, test) && extractRuntimeVars(result.vars) !== undefined,
        );
        if (!matchedResult) {
          matchedResult = filteredResults.find((result) => resultIsForTestCase(result, test));
        }
      }
    }

    if (matchedResult) {
      // Restore runtime variables from the matched result into the test.
      // This ensures variables like _conversation and sessionId are available
      // during re-evaluation, preventing template render errors.
      const runtimeVars = extractRuntimeVars(matchedResult.vars);
      if (runtimeVars) {
        const testWithRuntimeVars: TestCase = {
          ...test,
          vars: {
            ...test.vars,
            ...runtimeVars,
          },
        };
        logger.debug('[filterTestsByResults] Restored runtime vars for test', {
          varKeys: Object.keys(runtimeVars),
        });
        matchedTests.push(testWithRuntimeVars);
      } else {
        logger.debug('[filterTestsByResults] Matched test has no runtime vars to restore');
        matchedTests.push(test);
      }
    }
  }

  logger.debug(
    `[filterTestsByResults] Matched ${matchedTests.length} tests out of ${testSuite.tests.length} in test suite`,
  );

  // Extract tests from results that didn't match any config test.
  // This captures runtime-generated tests (e.g., from remote plugins like cipher-code, wordplay)
  // that exist in results but not in the config file.
  const extractedTests: TestCase[] = [];
  const extractedTestKeys = new Set<string>();
  const matchedResultKeys = new Set<string>();

  // Track which results matched config tests
  const matchedTestsWithDefaults = matchedTests.map((test) =>
    mergeDefaultVars(test, testSuite.defaultTest),
  );
  for (const result of filteredResults) {
    for (const testWithDefaults of matchedTestsWithDefaults) {
      if (resultIsForTestCase(result, testWithDefaults)) {
        matchedResultKeys.add(JSON.stringify(filterRuntimeVars(result.vars)));
        break;
      }
    }
  }

  const isChoice = configuredVariableChoices(testSuite.basePath);
  // Extract tests from unmatched results
  for (const result of filteredResults) {
    const resultKey = JSON.stringify(filterRuntimeVars(result.vars));

    // Skip if this result already matched a config test
    if (matchedResultKeys.has(resultKey)) {
      continue;
    }

    // Skip if no testCase data available
    if (!result.testCase) {
      logger.debug('[filterTestsByResults] Skipping result without testCase data for extraction');
      continue;
    }

    const savedKey = getTestCaseDeduplicationKey(result.testCase);
    if (extractedTestKeys.has(savedKey)) {
      continue;
    }

    const saved = filterRuntimeVars(result.testCase.vars) ?? {};
    const selected = matchConfiguredSource(testSuite, result, saved, isChoice);
    if (selected) {
      matchedTests.push(selected);
      continue;
    }

    // Current cases already passed the metadata filter. Only apply the
    // saved metadata to an unmatched row extracted from the report.
    if (extractedTestFilter && !extractedTestFilter(result.testCase)) {
      continue;
    }

    // A saved transform is executable code. Only run one from the current configuration.
    const options = result.testCase.options && { ...result.testCase.options };
    if (options) {
      delete options.transformVars;
    }
    // Extract test case, filtering runtime vars and omitting provider (security)
    const extractedTest: TestCase = {
      description: result.testCase.description,
      vars: saved,
      assert: result.testCase.assert,
      metadata: {
        ...result.testCase.metadata,
        __promptfoo: { ...result.testCase.metadata?.__promptfoo, replayedVars: true },
      },
      options,
      // Intentionally omit: provider (security - may contain stale credentials)
    };
    extractedTests.push(extractedTest);
    extractedTestKeys.add(savedKey);
  }

  if (extractedTests.length > 0) {
    logger.info(
      `[filterTestsByResults] Extracted ${extractedTests.length} runtime-generated test(s) from results`,
    );
  }

  if (matchedTests.length === 0 && extractedTests.length === 0 && filteredResults.length > 0) {
    logger.warn(
      `[filterTestsByResults] No tests matched ${filteredResults.length} filtered results. ` +
        'This may indicate a vars or provider mismatch between stored results and current test suite. ' +
        'Use LOG_LEVEL=debug for detailed matching info.',
    );
  } else if (matchedTests.length + extractedTests.length < uniqueVarsInResults.size) {
    logger.debug(
      `[filterTestsByResults] Note: ${uniqueVarsInResults.size - matchedTests.length - extractedTests.length} unique test cases in results ` +
        'did not match any test in the current test suite and could not be extracted. ' +
        'This may indicate results without testCase data.',
    );
  }

  // Deduplicate and return combined tests
  return deduplicateTestCases([...matchedTests, ...extractedTests]);
}
