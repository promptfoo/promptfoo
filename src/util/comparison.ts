import deepEqual from 'fast-deep-equal';
import { type EvaluateResult, type TestCase } from '../types';
import { sha256 } from './createHash';
import { providerToIdentifier } from './provider';

import type { Vars } from '../types/index';

// Multi-turn strategies can inject a session and underscore-prefixed state.
export function isRuntimeVar(key: string): boolean {
  return key === 'sessionId' || key.startsWith('_');
}

/** Ignore runtime state when comparing authored inputs. */
export function filterRuntimeVars(vars: Vars | undefined): Vars | undefined {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return vars;
  }
  return Object.fromEntries(Object.entries(vars).filter(([key]) => !isRuntimeVar(key)));
}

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

/** Only expanded dimensions identify a tuple. Scalar transform outputs can change each run. */
export function expansionId(inputs: Vars | undefined, expanded: Vars | undefined) {
  const tuple = Object.keys(inputs ?? {})
    .sort()
    .flatMap((key) => {
      const value = inputs?.[key];
      const expands =
        (Array.isArray(value) && typeof value[0] === 'string') ||
        (typeof value === 'string' && value.startsWith('file://'));
      return expands && typeof expanded?.[key] === 'string' ? [[key, expanded[key]]] : [];
    });
  return tuple.length ? sha256(JSON.stringify(tuple)).slice(0, 24) : undefined;
}

// Preserve the identity of an expanded tuple even if a transform reorders
// values or beforeEach rewrites variables. Repeated identical tuples stay distinct.
export function identifyExpansions(test: TestCase, inputs: (Vars | undefined)[]) {
  const internal = test.metadata?.__promptfoo;
  if (inputs.length <= 1 && internal?.sourceTestIndex === undefined && !internal?.combinations) {
    return [];
  }
  const counts = new Map<string, number>();
  return inputs.map((vars) => {
    const key = expansionId(test.vars, vars);
    if (!key) {
      // Distinguish a scalar output (including a collapsed array) from old
      // exports without expansion metadata.
      return '';
    }
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    return count ? `${key}:${count}` : key;
  });
}

/** Configured inputs identify a test. Sessions and selected expansions belong to a run. */
export function getTestCaseDeduplicationKey(test: TestCase): string {
  const metadata = {
    ...test.metadata,
    __promptfoo: {
      ...test.metadata?.__promptfoo,
      combinations: undefined,
      scenarioRows: undefined,
    },
  };
  // YAML mappings have no order. Arrays still define the order of expansions.
  return JSON.stringify(
    [providerToIdentifier(test.provider), test.description, filterRuntimeVars(test.vars), metadata],
    (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
  );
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

  const testProviderId = providerToIdentifier(testCase.provider);
  const resultProviderId = providerToIdentifier(result.provider);

  // Older exports and agentic providers can omit the provider ID.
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
