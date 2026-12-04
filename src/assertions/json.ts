import invariant from '../util/invariant';
import {
  compileAssertionSchema,
  compileInlineAssertionSchema,
  extractJsonObjects,
  schemaValidationFailure,
} from '../util/json';
import type { ValidateFunction } from 'ajv';

import type { AssertionParams, GradingResult } from '../types/index';

function compileJsonAssertion(
  type: 'is-json' | 'contains-json',
  value: NonNullable<AssertionParams['renderedValue']>,
  valueFromScript: AssertionParams['valueFromScript'],
): ValidateFunction {
  if (typeof value === 'string') {
    if (value.startsWith('file://')) {
      invariant(valueFromScript, `${type} references a file that does not export a JSON schema`);
      return compileAssertionSchema(valueFromScript as object);
    }
    return compileInlineAssertionSchema(value);
  }
  if (typeof value === 'object') {
    return compileAssertionSchema(value);
  }
  throw new Error(`${type} assertion must have a string or object value`);
}

export function handleIsJson({
  outputString,
  renderedValue,
  inverse,
  valueFromScript,
  assertion,
}: AssertionParams): GradingResult {
  let parsedJson;
  let pass;
  try {
    parsedJson = JSON.parse(outputString);
    pass = !inverse;
  } catch {
    pass = inverse;
  }

  if (parsedJson !== undefined && renderedValue) {
    const validate = compileJsonAssertion('is-json', renderedValue, valueFromScript);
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
  let errorMessage = `Expected output to ${inverse ? 'not ' : ''}contain valid JSON`;
  const jsonObjects = extractJsonObjects(outputString);
  let pass = inverse ? jsonObjects.length === 0 : jsonObjects.length > 0;
  if (renderedValue && jsonObjects.length > 0) {
    const validate = compileJsonAssertion('contains-json', renderedValue, valueFromScript);
    const matches = jsonObjects.some((jsonObject) => validate(jsonObject));
    pass = inverse ? !matches : matches;
    errorMessage = matches
      ? 'Output contains JSON conforming to the provided schema'
      : schemaValidationFailure(validate);
  }
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Assertion passed' : errorMessage,
    assertion,
  };
}
