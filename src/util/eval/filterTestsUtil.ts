import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getDbIfExists } from '../../database';
import logger from '../../logger';
import Eval from '../../models/eval';
import {
  deduplicateTestCases,
  expansionId,
  extractRuntimeVars,
  filterRuntimeVars,
  matchesProviderAndScenario,
  resultIsForTestCase,
} from '../comparison';
import { pathExists, readOutput } from '../file';
import { providerToIdentifier } from '../provider';

import type { EvaluateResult, TestCase, TestSuite, UnifiedConfig } from '../../types/index';

type Tests = NonNullable<TestSuite['tests']>;
type Candidate = { test: TestCase; merged: TestCase; inputs?: TestCase['vars'][] };
type RenderInputs = () => Promise<NonNullable<Candidate['inputs']>>;
type ReportSuite = TestSuite & {
  eligible?: Set<TestCase>;
  prepareReportTest?: (
    test: TestCase,
    merged: TestCase,
    legacy: boolean,
  ) => Candidate['inputs'] | RenderInputs;
  prepared?: WeakMap<TestCase, TestCase['vars']>;
};

export class InvalidResultsFileError extends Error {}

/**
 * Predicate function for filtering test results
 */
type ResultFilterFn = (result: EvaluateResult) => boolean;
type TestFilterFn = (test: TestCase) => boolean;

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
function disambiguate(matches: Candidate[], result: EvaluateResult) {
  if (matches.length === 1) {
    return matches;
  }
  const description = result.testCase?.description;
  const named = description
    ? matches.filter(({ test }) => test.description === description)
    : matches;
  // The saved source index belongs to the prior config, not the current one.
  const metadata = (test: TestCase) => ({
    ...test.metadata,
    __promptfoo: undefined,
    tracingEnabled: undefined,
    evaluationId: undefined,
  });
  if (named.length > 1 && result.testCase?.metadata) {
    const saved = metadata(result.testCase);
    const exact = named.filter(({ merged }) => isDeepStrictEqual(metadata(merged), saved));
    if (exact.length === 1) {
      return exact;
    }
  }

  const byKey = new Map<string, Candidate>();
  for (const candidate of named) {
    const { test } = candidate;
    const key = JSON.stringify([
      test.metadata?.strategyId || 'none',
      test.metadata?.__promptfoo?.scenarioIndex,
      test.metadata?.conversationId,
    ]);
    if (!byKey.has(key)) {
      byKey.set(key, candidate);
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

async function matchResults(
  tests: Tests,
  suite: ReportSuite,
  filteredResults: EvaluateResult[],
  config: Partial<UnifiedConfig> | undefined,
) {
  const { extensions, scenarios } = suite;
  const defaultTest = typeof suite.defaultTest === 'object' ? suite.defaultTest : undefined;
  const hasHooks = Boolean(extensions?.length);
  const data = scenarios?.flatMap((scenario) => scenario.config);
  // Match in report order, but execute in config order. A newer report with merged
  // defaults outranks a legacy match, then prefer the row with saved session state.
  const legacyReport =
    !config && filteredResults.every((result) => !result.testCase?.options?.transformVars);
  const deferred = new Map<Candidate, RenderInputs>();
  const candidates: Candidate[] = tests.flatMap((test) => {
    const scenario = data?.[test.metadata?.__promptfoo?.scenarioIndex];
    const merged =
      defaultTest || scenario
        ? {
            ...test,
            metadata: { ...defaultTest?.metadata, ...test.metadata },
            vars: { ...defaultTest?.vars, ...scenario?.vars, ...test.vars },
          }
        : test;
    const inputs = suite.prepareReportTest?.(test, merged, legacyReport);
    if (typeof inputs === 'function') {
      deferred.set({ test, merged }, inputs);
      return [];
    }
    return [{ test, merged, inputs }];
  });
  // A saved testCase may disambiguate an excluded failure from an eligible
  // duplicate. Vars-only reports have no such identity.
  const literals =
    suite.eligible && legacyReport
      ? candidates.filter(({ test }) => suite.eligible?.has(test))
      : candidates;
  const matched = new Map<
    TestCase,
    {
      rank: number;
      runtime?: TestCase['vars'];
      combinations?: Map<string, TestCase['vars']>;
    }
  >();
  const unmatched: EvaluateResult[] = [];
  const savedScenarios = config?.scenarios?.flatMap((scenario) =>
    typeof scenario === 'string'
      ? []
      : scenario.config.map(({ vars }) => ({ vars, tests: scenario.tests })),
  );
  // Scenario positions can change between the saved and current configs.
  // Group explicit conversation IDs, keeping positional IDs out of the key.
  const generated = /^__scenario_\d+__$/;
  const groups = new Map<string, Set<number>>();
  for (const test of tests) {
    const index = test.metadata?.__promptfoo?.scenarioIndex;
    if (index === undefined) {
      continue;
    }
    const id = test.metadata?.conversationId;
    const key = generated.test(id) ? '' : id;
    if (!groups.has(key)) {
      groups.set(key, new Set());
    }
    groups.get(key)!.add(index);
  }
  // Older exports may lack the original config. In that case a unique
  // name and transform can still identify the definition without running it.
  function matchSource(saved: EvaluateResult, definitions: Candidate[]) {
    const previous = saved.testCase;
    const transform = previous?.options?.transformVars;
    const internal = previous?.metadata?.__promptfoo;
    const scenario = internal?.scenarioIndex;
    const savedScenario = savedScenarios?.[scenario];
    const authored = scenario === undefined ? config?.tests : savedScenario?.tests;
    const index = internal?.sourceTestIndex;
    const source = Array.isArray(authored) && Number.isInteger(index) ? authored[index] : undefined;
    const original =
      source && typeof source === 'object' && !('path' in source) ? source : undefined;
    // A provider module may use a different runtime ID. Compare declarations
    // before constructing providers so excluded modules need not be available.
    const id = original && 'provider' in original && providerToIdentifier(original.provider);
    let result = id ? { ...saved, provider: { id } } : saved;
    let currentIndex = scenario;
    if (scenario !== undefined) {
      const conversation = previous.metadata?.conversationId;
      const synthetic = generated.test(conversation);
      const indices = groups.get(synthetic ? '' : conversation);
      if (indices && (!synthetic || savedScenario)) {
        const compatible = [...indices].filter(
          (index) => !savedScenario || isDeepStrictEqual(savedScenario.vars, data?.[index]?.vars),
        );
        if (compatible.length === 1 && compatible[0] !== scenario) {
          currentIndex = compatible[0];
          const metadata = {
            ...previous.metadata,
            conversationId: synthetic ? `__scenario_${currentIndex}__` : conversation,
            __promptfoo: { ...internal, scenarioIndex: currentIndex },
          };
          result = { ...result, testCase: { ...previous, metadata } };
        }
      }
    }
    let matches: typeof candidates = [];
    if (previous && (transform || hasHooks)) {
      const sourceVars =
        filterRuntimeVars(original && 'vars' in original ? original.vars : undefined) ?? {};
      matches = definitions.filter(
        ({ test, merged }) =>
          (scenario !== undefined ||
            (test.options?.transformVars || defaultTest?.options?.transformVars) === transform) &&
          matchesProviderAndScenario(result, merged) &&
          (original
            ? isDeepStrictEqual(filterRuntimeVars(test.vars) ?? {}, sourceVars)
            : test.description === previous.description),
      );
      if (
        original &&
        (!matches.length || !isDeepStrictEqual(savedScenario?.vars, data?.[currentIndex]?.vars))
      ) {
        // Never replace a removed transformed row with another rendered input.
        return undefined;
      }
    }
    const ambiguous = !original && matches.length > 1;
    const fromSource = matches.length > 0;
    const byVars = ambiguous ? matches : definitions;
    if (ambiguous || !fromSource) {
      matches = matchVars(result, byVars);
    }
    const legacy = !matches.length;
    if (legacy && defaultTest) {
      matches = byVars.filter(({ test }) => resultIsForTestCase(result, test));
    }
    return { result, matches, legacy, fromSource };
  }

  function matchVars(result: EvaluateResult, tests: typeof candidates) {
    const matching = (row: EvaluateResult) =>
      tests.filter(({ merged, inputs }) => resultIsForTestCase(row, merged, inputs));
    // Prefer the saved file reference over a rendered input from an older report.
    const vars = result.testCase?.vars;
    if (vars && Object.values(vars).some((v) => typeof v === 'string' && v.startsWith('file://'))) {
      const matches = matching({ ...result, vars });
      if (matches.length) {
        return matches;
      }
    }
    return matching(result);
  }

  // Old exports may contain only rendered inputs. Run each eligible scenario
  // transform at most once, and only if no literal input explains the row.
  async function matchRendered(result: EvaluateResult) {
    const possible = [];
    for (const [candidate, render] of deferred) {
      if (matchesProviderAndScenario(result, candidate.merged)) {
        candidate.inputs ??= await render();
        possible.push(candidate);
      }
    }
    return matchVars(result, possible);
  }

  for (const saved of filteredResults) {
    const source = matchSource(saved, saved.testCase ? candidates : literals);
    if (!source) {
      continue;
    }
    const { result, legacy, fromSource } = source;
    const matches =
      source.matches.length || !deferred.size ? source.matches : await matchRendered(result);
    if (!matches.length) {
      if (fromSource) {
        throw new InvalidResultsFileError(
          'Ambiguous transformed test. Provide an export with the original config or use unique descriptions.',
        );
      }
      unmatched.push(result);
      continue;
    }

    const selected = disambiguate(matches, result);
    const runtime = extractRuntimeVars(result.vars);
    const rank = (legacy ? 0 : 2) + Number(Boolean(runtime));
    for (const { test, inputs, merged } of selected) {
      const match = matched.get(test) ?? { rank: -1 };
      if (match.rank < rank) {
        match.rank = rank;
        match.runtime = runtime;
      }
      // Pin individual expansions and their sessions after the transform.
      if (fromSource || inputs) {
        const key =
          result.testCase?.metadata?.__promptfoo?.expansionId ??
          expansionId(merged.vars, result.testCase?.vars ?? result.vars);
        if (key) {
          const choices = (match.combinations ??= new Map());
          choices.set(key, choices.get(key) ?? runtime);
        }
      }
      matched.set(test, match);
    }
  }

  const matchedTests: TestCase[] = [];
  for (const test of tests) {
    const match = matched.get(test);
    if (!match) {
      continue;
    }
    const result = { ...test };
    if (suite.prepared?.has(test)) {
      suite.prepared.set(result, suite.prepared.get(test));
    }
    if (match.combinations) {
      const combinations = Object.fromEntries(
        [...match.combinations].map(([key, vars]) => [key, vars ?? {}]),
      );
      result.metadata = {
        ...test.metadata,
        __promptfoo: { ...test.metadata?.__promptfoo, combinations },
      };
    } else if (match.runtime) {
      result.vars = { ...test.vars, ...match.runtime };
    }
    matchedTests.push(result);
  }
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
  testSuite: ReportSuite,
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

  const { matchedTests, unmatched } = await matchResults(
    testSuite.tests,
    testSuite,
    filteredResults,
    config,
  );
  // Unmatched scenario rows belong to the old config. Only recover generated
  // tests, omitting provider credentials and runtime variables.
  const extractedTests = unmatched.flatMap(({ testCase }) => {
    if (
      !testCase ||
      testCase.metadata?.__promptfoo?.scenarioIndex !== undefined ||
      /^__scenario_\d+__$/.test(testCase.metadata?.conversationId) ||
      (extractedTestFilter && !extractedTestFilter(testCase))
    ) {
      return [];
    }
    const { description, assert, metadata, options, vars } = testCase;
    return [{ description, assert, metadata, options, vars: filterRuntimeVars(vars) ?? {} }];
  });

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
