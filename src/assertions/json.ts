import invariant from '../util/invariant';
import {
  compileAssertionSchema,
  compileInlineAssertionSchema,
  extractJsonObjects,
  schemaValidationFailure,
} from '../util/json';
import type { ValidateFunction } from 'ajv';

import type { AssertionParams, GradingResult } from '../types/index';

/**
 * Resolves the supplied schema into a validator, independently of the provider
 * output, so an unsupported value is rejected even when there is nothing to
 * validate against. Returns undefined when no schema was supplied.
 */
function compileSchema(
  renderedValue: AssertionParams['renderedValue'],
  valueFromScript: AssertionParams['valueFromScript'],
  assertionType: 'is-json' | 'contains-json',
): ValidateFunction | undefined {
  if (renderedValue === undefined) {
    return undefined;
  }
  if (typeof renderedValue === 'string') {
    if (!renderedValue.startsWith('file://')) {
      return compileInlineAssertionSchema(renderedValue);
    }
    invariant(
      valueFromScript !== undefined && valueFromScript !== null,
      `${assertionType} references a file that does not export a JSON schema`,
    );
    return compileAssertionSchema(valueFromScript as object | boolean);
  }
  if (
    typeof renderedValue === 'boolean' ||
    (renderedValue !== null && typeof renderedValue === 'object')
  ) {
    return compileAssertionSchema(renderedValue);
  }
  throw new Error(`${assertionType} assertion must have a string, object, or boolean value`);
}

export function handleIsJson({
  outputString,
  renderedValue,
  inverse,
  valueFromScript,
  assertion,
}: AssertionParams): GradingResult {
  const validate = compileSchema(renderedValue, valueFromScript, 'is-json');

  let parsedJson;
  let pass;
  try {
    parsedJson = JSON.parse(outputString);
    pass = !inverse;
  } catch {
    pass = inverse;
  }

  if (parsedJson !== undefined && validate) {
    const valid = validate(parsedJson);
    pass = inverse ? !valid : valid;
    if (!pass) {
      return {
        pass,
        score: 0,
        reason: inverse
          ? 'Output is JSON that conforms to the provided schema'
          : schemaValidationFailure(validate),
        assertion,
      };
    }
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Assertion passed' : `Expected output to ${inverse ? 'not ' : ''}be valid JSON`,
    assertion,
  };
}

export function handleContainsJson({
  assertion,
  renderedValue,
  outputString,
  inverse,
  valueFromScript,
}: AssertionParams): GradingResult {
  const validate = compileSchema(renderedValue, valueFromScript, 'contains-json');

  let errorMessage = `Expected output to ${inverse ? 'not ' : ''}contain valid JSON`;
  const jsonObjects = extractJsonObjects(outputString, { strict: true });
  let pass = inverse ? jsonObjects.length === 0 : jsonObjects.length > 0;

  if (validate && jsonObjects.length > 0) {
    const matches = jsonObjects.some((jsonObject) => validate(jsonObject));
    pass = inverse ? !matches : matches;
    if (!pass) {
      errorMessage = matches
        ? 'Output contains JSON conforming to the provided schema'
        : schemaValidationFailure(validate);
    }
  }

  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Assertion passed' : errorMessage,
    assertion,
  };
}
