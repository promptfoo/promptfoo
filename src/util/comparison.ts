import deepEqual from 'fast-deep-equal';
import { filterRuntimeVars, isRuntimeVar } from '../evaluator/runtime';
import { type EvaluateResult, type TestCase } from '../types';
import { providerToIdentifier } from './provider';

import type { Vars } from '../types/index';

export { filterRuntimeVars, isRuntimeVar };

/**
 * Extracts only runtime variables from a vars object.
 * This is the inverse of filterRuntimeVars.
 *
 * Used to restore runtime state when re-running filtered tests.
 */
export function extractRuntimeVars(vars: Vars | undefined): Vars | undefined {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return undefined;
  }
  const extracted: Vars = {};
  for (const [key, value] of Object.entries(vars)) {
    if (isRuntimeVar(key)) {
      extracted[key] = value;
    }
  }
  return Object.keys(extracted).length > 0 ? extracted : undefined;
}

export function varsMatch(vars1: Vars | undefined, vars2: Vars | undefined) {
  return deepEqual(vars1, vars2);
}

/** Configured inputs identify a test. Sessions and selected array indices belong to a run. */
export function getTestCaseDeduplicationKey(test: TestCase): string {
  const metadata = {
    ...test.metadata,
    __promptfoo: {
      ...test.metadata?.__promptfoo,
      expandedVarKeys: undefined,
      selectedVarIndices: undefined,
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
  const seen = new Set<string>();
  return tests.filter((test) => {
    const key = getTestCaseDeduplicationKey(test);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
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

export function resultIsForTestCase(result: EvaluateResult, testCase: TestCase): boolean {
  if (!matchesProviderAndScenario(result, testCase)) {
    return false;
  }
  // Filter out runtime variables like _conversation and sessionId when matching.
  // These are added by multi-turn providers during evaluation but shouldn't affect test matching.
  const resultVars = filterRuntimeVars(result.vars);
  const testVars = filterRuntimeVars(testCase.vars);
  return varsMatch(testVars, resultVars);
}
