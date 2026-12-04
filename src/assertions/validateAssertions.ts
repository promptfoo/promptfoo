import { z } from 'zod';
import {
  type Assertion,
  type AssertionOrSet,
  AssertionSchema,
  AssertionSetSchema,
  BaseAssertionTypesSchema,
  type Scenario,
  type TestCase,
} from '../types/index';

export class AssertValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertValidationError';
  }
}

const FALLBACK_SOURCES = new Set(['equals', 'contains', 'icontains', 'starts-with']);
const FALLBACK_TARGETS = new Set<string>(BaseAssertionTypesSchema.options);

function isLiteralFallbackValue(value: Assertion['value'], type: string): boolean {
  if (typeof value === 'string') {
    return (type === 'equals' || value !== '') && !/^(file:\/\/|package:)/.test(value);
  }
  return type !== 'starts-with' && typeof value === 'number' && Number.isFinite(value);
}

/** Keep each chain inside its own configured assertion list. */
export function validateFallbackChains(assertions: AssertionOrSet[], path = 'assert'): void {
  for (const [index, assertion] of assertions.entries()) {
    const here = `${path}[${index}]`;
    if (assertion.type === 'assert-set') {
      if ('fallback' in assertion && assertion.fallback !== undefined) {
        throw new AssertValidationError(`${here}: assert-set cannot start a fallback chain`);
      }
      if (!Array.isArray(assertion.assert)) {
        throw new AssertValidationError(`${here}.assert must be an array`);
      }
      validateFallbackChains(assertion.assert, `${here}.assert`);
      continue;
    }
    if (assertion.fallback === undefined) {
      continue;
    }
    const type = typeof assertion.type === 'string' ? assertion.type.replace(/^not-/, '') : '';
    if (assertion.fallback !== 'next' || !FALLBACK_SOURCES.has(type)) {
      throw new AssertValidationError(
        `${here}: fallback: next requires equals, contains, icontains, or starts-with (including not- variants)`,
      );
    }
    if (
      !isLiteralFallbackValue(assertion.value, type) ||
      assertion.transform !== undefined ||
      assertion.contextTransform !== undefined
    ) {
      throw new AssertValidationError(
        `${here}: fallback sources require literal string or number values and cannot use scripts or transforms`,
      );
    }
    if (
      assertion.weight !== undefined &&
      (!Number.isFinite(assertion.weight) || assertion.weight <= 0)
    ) {
      throw new AssertValidationError(`${here}: fallback sources require a positive weight`);
    }
    const next = assertions[index + 1];
    const nextType = typeof next?.type === 'string' ? next.type.replace(/^not-/, '') : '';
    if (!nextType || !FALLBACK_TARGETS.has(nextType) || nextType === 'guardrails') {
      throw new AssertValidationError(
        `${here}: fallback requires a following ordinary assertion in the same list; sets, comparisons and redteam checks are unsupported`,
      );
    }
  }
}

/**
 * Parse and validate a single assertion using Zod schema.
 * Returns the validated assertion with proper type narrowing.
 * Throws AssertValidationError with helpful message on failure.
 */
function parseAssertion(assertion: unknown, context: string): AssertionOrSet {
  // First, check for the most common error: missing 'type' property
  // This provides a more helpful error message than the generic Zod error
  if (typeof assertion !== 'object' || assertion === null) {
    throw new AssertValidationError(
      `Invalid assertion at ${context}:\n` +
        `Expected an object, but got ${assertion === null ? 'null' : typeof assertion}\n\n` +
        `Received: ${JSON.stringify(assertion, null, 2)}`,
    );
  }

  const assertionObj = assertion as Record<string, unknown>;
  if (assertionObj.type === 'assert-set' && assertionObj.fallback !== undefined) {
    throw new AssertValidationError(`${context}: assert-set cannot start a fallback chain`);
  }
  if (!('type' in assertionObj) || assertionObj.type === undefined) {
    throw new AssertValidationError(
      `Invalid assertion at ${context}:\n` +
        `Missing required 'type' property\n\n` +
        `Received: ${JSON.stringify(assertion, null, 2)}\n\n` +
        `Hint: In YAML, ensure all assertion properties are under the same list item:\n` +
        `  assert:\n` +
        `    - type: python\n` +
        `      value: file://script.py   # No '-' before 'value'`,
    );
  }

  // Validate with Zod schema for complete validation
  // Parse an explicitly authored set as a set. The ordinary assertion schema also
  // accepts plugin-defined types and would otherwise accept a malformed set.
  const isSet = assertionObj.type === 'assert-set';
  const result = (isSet ? AssertionSetSchema : AssertionSchema).safeParse(assertion);

  if (!result.success) {
    throw new AssertValidationError(
      `Invalid assertion at ${context}:\n` +
        `${z.prettifyError(result.error)}\n\n` +
        `Received: ${JSON.stringify(assertion, null, 2)}`,
    );
  }

  if (isSet) {
    const children = assertionObj.assert as { type?: unknown }[];
    for (const [index, child] of children.entries()) {
      if (child.type === 'assert-set' || child.type === undefined) {
        throw new AssertValidationError(
          `${context}.assert[${index}]: expected an ordinary assertion type`,
        );
      }
    }
  }

  return result.data;
}

const MAX_ASSERTIONS_PER_TEST = 10000;

function validateAssertionList(input: unknown, path: string): void {
  if (input === undefined) {
    return;
  }
  if (!Array.isArray(input)) {
    throw new AssertValidationError(`${path} must be an array`);
  }
  if (input.length > MAX_ASSERTIONS_PER_TEST) {
    throw new AssertValidationError(
      `${path} has ${input.length} assertions, exceeding maximum of ${MAX_ASSERTIONS_PER_TEST}`,
    );
  }
  let count = input.length;
  for (const assertion of input) {
    if (assertion?.type === 'assert-set' && Array.isArray(assertion.assert)) {
      count += assertion.assert.length;
      if (count > MAX_ASSERTIONS_PER_TEST) {
        throw new AssertValidationError(
          `${path} has more than ${MAX_ASSERTIONS_PER_TEST} assertions including set members`,
        );
      }
    }
  }
  const assertions = input.map((assertion, index) =>
    parseAssertion(assertion, `${path}[${index}]`),
  );
  validateFallbackChains(assertions, path);
}

export function validateAssertions(
  tests: TestCase[],
  defaultTest?: Partial<TestCase>,
  scenarios?: Scenario[],
): void {
  if (!Array.isArray(tests)) {
    throw new AssertValidationError('tests must be an array');
  }
  validateAssertionList(defaultTest?.assert, 'defaultTest.assert');
  tests.forEach((test, index) => validateAssertionList(test.assert, `tests[${index}].assert`));
  scenarios?.forEach((scenario, scenarioIndex) => {
    scenario.config?.forEach((test, index) =>
      validateAssertionList(test.assert, `scenarios[${scenarioIndex}].config[${index}].assert`),
    );
    scenario.tests?.forEach((test, index) =>
      validateAssertionList(test.assert, `scenarios[${scenarioIndex}].tests[${index}].assert`),
    );
  });
}
