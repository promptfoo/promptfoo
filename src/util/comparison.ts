import deepEqual from 'fast-deep-equal';
import { filterRuntimeVars, isRuntimeVar } from '../evaluator/runtime';
import { type EvaluateResult, type TestCase } from '../types';
import { providerToIdentifier } from './provider';

import type { Vars } from '../types/index';

export { expansionId, filterRuntimeVars, isRuntimeVar } from '../evaluator/runtime';

export function extractRuntimeVars(vars: Vars | undefined): Vars | undefined {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return undefined;
  }
  const runtime = Object.entries(vars).filter(([key]) => isRuntimeVar(key));
  return runtime.length ? Object.fromEntries(runtime) : undefined;
}

export function varsMatch(vars1: Vars | undefined, vars2: Vars | undefined) {
  return deepEqual(vars1, vars2);
}

/** Configured inputs identify a test. Sessions and selected expansions belong to a run. */
export function getTestCaseDeduplicationKey(test: TestCase): string {
  const metadata = {
    ...test.metadata,
    __promptfoo: {
      ...test.metadata?.__promptfoo,
      beforeEachPending: undefined,
      combinations: undefined,
      scenarioRows: undefined,
    },
  };
  return JSON.stringify([
    providerToIdentifier(test.provider),
    test.description,
    filterRuntimeVars(test.vars),
    metadata,
  ]);
}

export function deduplicateTestCases(tests: TestCase[]): TestCase[] {
  const seen = new Map<string, TestCase>();
  for (const test of tests) {
    const key = getTestCaseDeduplicationKey(test);
    const prior = seen.get(key);
    if (!prior) {
      seen.set(key, test);
      continue;
    }
    // Assertion failures and errors may select distinct expansions of the
    // same authored input. Keep their union without running its transform twice.
    const current = test.metadata?.__promptfoo?.combinations;
    const saved = prior.metadata?.__promptfoo;
    if (saved?.combinations && current) {
      saved.combinations = { ...current, ...saved.combinations };
    }
  }
  return [...seen.values()];
}

export function matchesProviderAndScenario(result: EvaluateResult, testCase: TestCase): boolean {
  // Older reports may only have the conversation ID, or no testCase at all.
  const index = result.testCase?.metadata?.__promptfoo?.scenarioIndex;
  if (index !== undefined && index !== testCase.metadata?.__promptfoo?.scenarioIndex) {
    return false;
  }
  if (
    result.testCase &&
    result.testCase.metadata?.conversationId !== testCase.metadata?.conversationId
  ) {
    return false;
  }

  const testProviderId = testCase.provider ? providerToIdentifier(testCase.provider) : undefined;
  const resultProviderId = providerToIdentifier(result.provider);

  // Provider matching rules:
  // 1. If test doesn't specify a provider, any result matches
  // 2. If test has provider but result doesn't, still match (result provider info may be missing,
  //    e.g., agentic providers store target provider, or cloud results may not include provider)
  // 3. If both have providers, they must match
  return !testProviderId || !resultProviderId || testProviderId === resultProviderId;
}

export function resultIsForTestCase(
  result: EvaluateResult,
  testCase: TestCase,
  inputs = [testCase.vars],
): boolean {
  if (!matchesProviderAndScenario(result, testCase)) {
    return false;
  }
  // Filter out runtime variables like _conversation and sessionId when matching.
  // These are added by multi-turn providers during evaluation but shouldn't affect test matching.
  const resultVars = filterRuntimeVars(result.vars);
  // Modern reports materialize an empty vars map even when the test declares none.
  const empty = resultVars ? {} : undefined;
  return inputs.some((vars) => varsMatch(filterRuntimeVars(vars) ?? empty, resultVars));
}
