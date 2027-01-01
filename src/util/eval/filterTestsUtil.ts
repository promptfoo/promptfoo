import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import { deduplicateTestCases, extractRuntimeVars, filterRuntimeVars } from '../../util/comparison';
import {
  configuredVariableChoices,
  containsFileReference,
  isVariableSource,
  markExpandedChoices,
  pathExists,
} from '../../util/file';
import { readOutput, resultIsForTestCase } from '../../util/index';
import { cloneVariableInput, transformChoiceInputs } from '../transform';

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

function matchConfiguredSource(
  result: EvaluateResult,
  tests: Tests,
  defaults: TestCase | undefined,
  findChoice: ReturnType<typeof configuredVariableChoices>,
): TestCase | undefined {
  // A glob match or list alternative identifies one concrete row. Only restore
  // choices authorized by the current test. Keep all other report data literal.
  const saved = filterRuntimeVars(result.testCase?.vars) ?? {};
  // Some reports store rendered values in result.vars and the original
  // template, package or file reference in testCase. Match the whole row.
  const hasSource = containsFileReference(saved) || Object.values(saved).some(isVariableSource);
  const strategy = result.testCase?.metadata?.strategyId || 'none';
  const runtime = extractRuntimeVars(result.vars);
  const origin = result.testCase?.metadata?.__promptfoo;
  const savedTransform =
    runtime ||
    extractRuntimeVars(result.testCase?.vars) ||
    origin?.remote ||
    origin?.hasTextFileInputs ||
    origin?.literalVars?.length ||
    origin?.varsFileKeys?.length
      ? undefined
      : result.testCase?.options?.transformVars;
  const matches: TestCase[] = [];
  for (const test of tests) {
    if ((test.metadata?.strategyId ?? defaults?.metadata?.strategyId ?? 'none') !== strategy) {
      continue;
    }
    const disabled = test.options?.disableVarExpansion ?? defaults?.options?.disableVarExpansion;
    const ownerOf = (name: string) =>
      Object.prototype.hasOwnProperty.call(test.vars ?? {}, name) ? test : defaults;
    const choices = disabled
      ? {}
      : Object.fromEntries(
          Object.entries(saved).flatMap(([name, value]) => {
            const owner = ownerOf(name);
            const selected = owner && findChoice(owner, name, value);
            return selected === undefined ? [] : [[name, selected] as const];
          }),
        );
    const expanded = Object.keys(choices).length > 0;
    if (!expanded && !hasSource) {
      continue;
    }
    const row = {
      ...test,
      vars: { ...test.vars, ...choices, ...runtime },
    };
    const configured = mergeDefaultVars(row, defaults);
    // The stored test case is post-transform. For an unchanged additive transform
    // compare the configured inputs after validating any atomic choices above.
    // The evaluator runs only the current transform, once, on the current inputs.
    const transform = test.options?.transformVars || defaults?.options?.transformVars;
    const matchInputs = typeof transform === 'string' && transform && transform === savedTransform;
    const inputs = matchInputs
      ? Object.fromEntries(
          Object.entries(saved).filter(([name]) =>
            Object.prototype.hasOwnProperty.call(configured.vars ?? {}, name),
          ),
        )
      : saved;
    if (resultIsForTestCase({ ...result, vars: inputs }, configured)) {
      // This is already an atomic choice. A filename can itself contain glob syntax.
      if (expanded) {
        row.options = { ...test.options, disableVarExpansion: true };
        markExpandedChoices(row, choices);
        if (transform) {
          // An authored choice can come from a list that also contains imported
          // data. The transform sees every entry, including those not selected.
          const original = mergeDefaultVars(test, defaults).vars ?? {};
          const names = Object.keys(choices);
          transformChoiceInputs.set(row, {
            source: test,
            generated: Object.fromEntries(
              Object.entries(saved).filter(
                ([name]) => !Object.prototype.hasOwnProperty.call(original, name),
              ),
            ),
            // A hook can mutate a default list shared with the selected row.
            vars: cloneVariableInput(
              Object.fromEntries(names.map((name) => [name, original[name]])),
            ),
            imported: names.some((name) =>
              ownerOf(name)?.metadata?.__promptfoo?.varsFileKeys?.includes(name),
            ),
          });
        }
      }
      matches.push(row);
    }
  }
  // Identical atomic choices can come from different transform inputs.
  const [first] = matches;
  if (
    matches.every(
      (row) =>
        isDeepStrictEqual(row, first) &&
        isDeepStrictEqual(transformChoiceInputs.get(row), transformChoiceInputs.get(first)),
    )
  ) {
    return first;
  }
  // An expanded choice can occur in multiple rows. Compare the assertions the
  // evaluator actually used, including inherited defaults. Never guess by order.
  const sameAssertions = matches.filter((row) => {
    const inherited = row.options?.disableDefaultAsserts ? [] : (defaults?.assert ?? []);
    return isDeepStrictEqual([...inherited, ...(row.assert ?? [])], result.testCase?.assert ?? []);
  });
  if (sameAssertions.length === 1) {
    return sameAssertions[0];
  }
  const candidates = sameAssertions.length ? sameAssertions : matches;
  const described = candidates.filter((row) => row.description === result.testCase?.description);
  return described.length === 1 ? described[0] : undefined;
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

  const findChoice = configuredVariableChoices(testSuite.basePath);
  const defaults = typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest : undefined;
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

    if (extractedTestFilter && !extractedTestFilter(result.testCase)) {
      continue;
    }

    // Distinct source files may have identical contents. Deduplicate by the
    // matched config variables below, not by the rendered result value.
    const configured = matchConfiguredSource(result, testSuite.tests, defaults, findChoice);
    if (configured) {
      matchedTests.push(configured);
      continue;
    }

    // Extract test case, filtering runtime vars and omitting provider (security)
    const vars = filterRuntimeVars(result.testCase.vars) || {};
    const options = result.testCase.options;
    const extractedTest: TestCase = {
      description: result.testCase.description,
      vars,
      assert: result.testCase.assert,
      metadata: {
        ...result.testCase.metadata,
        __promptfoo: { ...result.testCase.metadata?.__promptfoo, literalVars: Object.keys(vars) },
      },
      // A saved transform already ran. Drop it, using the identity transform
      // only if needed to prevent a default from transforming the result again.
      options: options?.transformVars
        ? { ...options, transformVars: defaults?.options?.transformVars ? 'vars' : undefined }
        : options,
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
