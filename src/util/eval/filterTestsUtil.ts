import path from 'node:path';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import {
  deduplicateTestCases,
  extractRuntimeVars,
  filterRuntimeVars,
  getTestCaseDeduplicationKey,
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

function selectCandidates(
  result: EvaluateResult,
  candidates: Iterable<{ test: TestCase; withDefaults: TestCase }>,
) {
  const eligible: { test: TestCase; merged: boolean }[] = [];
  for (const { test, withDefaults } of candidates) {
    const merged = resultIsForTestCase(result, withDefaults);
    if (merged || (test !== withDefaults && resultIsForTestCase(result, test))) {
      eligible.push({ test, merged });
    }
  }
  // A unique input can have a new positional label after CSV rows move.
  const name = result.testCase?.description;
  if (!name || eligible.length < 2) {
    return eligible;
  }
  const exact = eligible.filter(({ test }) => test.description === name);
  return exact.length ? exact : eligible.filter(({ test }) => !test.description);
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

  const candidates = testSuite.tests.map((test) => ({
    test,
    withDefaults: mergeDefaultVars(test, testSuite.defaultTest),
  }));
  const matches = new Map<TestCase, { result: EvaluateResult; priority: number }>();
  const extractedTests: TestCase[] = [];

  for (const result of filteredResults) {
    const selected = selectCandidates(result, candidates);
    const name = result.testCase?.description;
    if (selected.length) {
      const runtime = extractRuntimeVars(result.vars);
      for (const { test, merged } of selected) {
        // Prefer a named match over a legacy row, merged defaults over raw
        // inputs, then the first row with session state.
        const priority =
          (name && name === test.description ? 4 : 0) + (merged ? 2 : 0) + (runtime ? 1 : 0);
        const prior = matches.get(test);
        if (!prior || priority > prior.priority) {
          matches.set(test, { result, priority });
        }
      }
      continue;
    }
    if (!result.testCase || (extractedTestFilter && !extractedTestFilter(result.testCase))) {
      continue;
    }

    // Extract test case, filtering runtime vars and omitting provider (security)
    const extractedTest: TestCase = {
      description: result.testCase.description,
      vars: filterRuntimeVars(result.testCase.vars) || {},
      assert: result.testCase.assert,
      threshold: result.testCase.threshold,
      metadata: result.testCase.metadata,
      options: result.testCase.options,
      // Intentionally omit: provider (security - may contain stale credentials)
    };
    extractedTests.push(extractedTest);
  }

  const matchedTests: Tests = [];
  const legacyMatches = new Set<string>();
  for (const test of testSuite.tests) {
    const match = matches.get(test);
    if (!match) {
      continue;
    }
    // A legacy row selects the first matching case, even when that case
    // also has a named row in the report.
    const key = getTestCaseDeduplicationKey({ ...test, description: undefined });
    if (!match.result.testCase?.description && legacyMatches.has(key)) {
      continue;
    }
    legacyMatches.add(key);
    const runtime = extractRuntimeVars(match.result.vars);
    matchedTests.push(runtime ? { ...test, vars: { ...test.vars, ...runtime } } : test);
  }

  if (extractedTests.length) {
    logger.info(
      `[filterTestsByResults] Extracted ${extractedTests.length} runtime-generated test(s) from results`,
    );
  } else if (!matchedTests.length) {
    logger.warn(
      `[filterTestsByResults] No tests matched ${filteredResults.length} filtered results. Check the variables and providers in the current test suite.`,
    );
  }

  // Deduplicate and return combined tests
  return deduplicateTestCases([...matchedTests, ...extractedTests]);
}
