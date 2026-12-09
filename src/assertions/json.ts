import invariant from '../util/invariant';
import { extractJsonObjects, getAjv, MAX_JSON_CANDIDATE_LENGTH } from '../util/json';
import { loadYaml } from '../util/yamlLoad';
import type { ValidateFunction } from 'ajv';

import type { AssertionParams, GradingResult } from '../types/index';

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
    let validate: ValidateFunction;
    if (typeof renderedValue === 'string') {
      if (renderedValue.startsWith('file://')) {
        // Reference the JSON schema from external file
        const schema = valueFromScript;
        invariant(schema, 'is-json references a file that does not export a JSON schema');
        validate = getAjv().compile(schema as object);
      } else {
        const scheme = loadYaml(renderedValue) as object;
        validate = getAjv().compile(scheme);
      }
    } else if (typeof renderedValue === 'object') {
      validate = getAjv().compile(renderedValue);
    } else {
      throw new Error('is-json assertion must have a string or object value');
    }
    const valid = validate(parsedJson);
    pass = inverse ? !valid : valid;
    if (!pass) {
      return {
        pass,
        score: 0,
        reason: inverse
          ? 'Output is JSON that conforms to the provided schema'
          : `JSON does not conform to the provided schema. Errors: ${getAjv().errorsText(
              validate.errors,
            )}`,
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

function extractJsonArrayCandidate(outputString: string): unknown[] | null {
  let candidate = outputString.trim();
  if (candidate.length >= 6 && candidate.startsWith('```') && candidate.endsWith('```')) {
    candidate = candidate.slice(3, -3);
    if (candidate.slice(0, 4).toLowerCase() === 'json') {
      candidate = candidate.slice(4);
    }
    candidate = candidate.trim();
  }
  if (candidate.length > MAX_JSON_CANDIDATE_LENGTH || !candidate.startsWith('[')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(candidate);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function handleContainsJson({
  assertion,
  renderedValue,
  outputString,
  inverse,
  valueFromScript,
}: AssertionParams): GradingResult {
  let errorMessage = `Expected output to ${inverse ? 'not ' : ''}contain valid JSON`;
  const candidates = extractJsonObjects(outputString);
  const arrayCandidate = extractJsonArrayCandidate(outputString);
  if (arrayCandidate) {
    candidates.unshift(arrayCandidate);
  }
  let pass = inverse ? candidates.length === 0 : candidates.length > 0;
  for (const jsonObject of candidates) {
    if (renderedValue) {
      let validate: ValidateFunction;
      if (typeof renderedValue === 'string') {
        if (renderedValue.startsWith('file://')) {
          // Reference the JSON schema from external file
          const schema = valueFromScript;
          invariant(schema, 'contains-json references a file that does not export a JSON schema');
          validate = getAjv().compile(schema as object);
        } else {
          const scheme = loadYaml(renderedValue) as object;
          validate = getAjv().compile(scheme);
        }
      } else if (typeof renderedValue === 'object') {
        validate = getAjv().compile(renderedValue);
      } else {
        throw new Error('contains-json assertion must have a string or object value');
      }
      const valid = validate(jsonObject);
      pass = inverse ? !valid : valid;
      if (valid) {
        if (inverse) {
          errorMessage = 'Output contains JSON conforming to the provided schema';
        }
        break;
      } else {
        errorMessage = `JSON does not conform to the provided schema. Errors: ${getAjv().errorsText(
          validate.errors,
        )}`;
      }
    }
  }
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass ? 'Assertion passed' : errorMessage,
    assertion,
  };
}
