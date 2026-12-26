import path from 'node:path';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import {
  deduplicateTestCases,
  extractRuntimeVars,
  filterRuntimeVars,
  varsMatch,
} from '../../util/comparison';
import { pathExists } from '../../util/file';
import { readOutput, resultIsForTestCase } from '../../util/index';

import type { EvaluateResult, TestCase, TestSuite } from '../../types/index';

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
  if (!defaultTest || typeof defaultTest === 'string' || (!defaultTest.vars && test.vars)) {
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

  const keyFor = (result: EvaluateResult) => JSON.stringify(filterRuntimeVars(result.vars));
  const matchedKeys = new Set<string>();

  // Prefer a report row with runtime state. Record matches here so legacy rows
  // without default vars aren't extracted again as generated tests.
  function findMatch(test: TestCase) {
    let match: EvaluateResult | undefined;
    for (const result of filteredResults) {
      if (!resultIsForTestCase(result, test)) {
        continue;
      }
      matchedKeys.add(keyFor(result));
      if (!match || (!extractRuntimeVars(match.vars) && extractRuntimeVars(result.vars))) {
        match = result;
      }
    }
    return match;
  }

  const matchedTests: Tests = [];
  for (const test of testSuite.tests) {
    const merged = mergeDefaultVars(test, testSuite.defaultTest);
    const result = findMatch(merged) ?? (merged === test ? undefined : findMatch(test));
    if (!result) {
      continue;
    }
    const runtime = extractRuntimeVars(result.vars);
    // Keep the config object (and its replay index) if it already supplies
    // every runtime value. Never save report-only state in the replay plan.
    matchedTests.push(
      runtime && !varsMatch(merged.vars, { ...merged.vars, ...runtime })
        ? { ...test, vars: { ...test.vars, ...runtime } }
        : test,
    );
  }

  const extractedTests: TestCase[] = [];
  // Extract tests from unmatched results
  for (const result of filteredResults) {
    if (!result.testCase || matchedKeys.has(keyFor(result))) {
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

  if (matchedTests.length === 0 && extractedTests.length === 0 && filteredResults.length > 0) {
    logger.warn(
      `[filterTestsByResults] No tests matched ${filteredResults.length} filtered results. ` +
        'This may indicate a vars or provider mismatch between stored results and current test suite. ' +
        'Use LOG_LEVEL=debug for detailed matching info.',
    );
  }

  // Deduplicate and return combined tests
  return deduplicateTestCases([...matchedTests, ...extractedTests]);
}
