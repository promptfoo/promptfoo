import { isDeepStrictEqual } from 'node:util';

import invariant from '../util/invariant';
import { extractJsonObjects, getAjv, MAX_JSON_CANDIDATE_LENGTH } from '../util/json';
import { loadYaml } from '../util/yamlLoad';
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
  let schema: object | boolean;
  if (typeof renderedValue === 'string') {
    if (renderedValue.startsWith('file://')) {
      // Reference the JSON schema from external file
      invariant(
        valueFromScript !== undefined && valueFromScript !== null,
        `${assertionType} references a file that does not export a JSON schema`,
      );
      schema = valueFromScript as object | boolean;
    } else {
      // An empty, whitespace-only, or comment-only document supplies no schema.
      const parsed = loadYaml(renderedValue) as object | boolean | undefined;
      if (parsed === undefined) {
        return undefined;
      }
      schema = parsed;
    }
  } else if (
    typeof renderedValue === 'boolean' ||
    (renderedValue !== null && typeof renderedValue === 'object')
  ) {
    schema = renderedValue;
  } else {
    throw new Error(`${assertionType} assertion must have a string, object, or boolean value`);
  }

  const ajv = getAjv();
  // Reading the same YAML or file schema in another row produces a new object.
  // Ajv caches by object identity and rejects a second registration of its $id.
  if (
    schema &&
    typeof schema === 'object' &&
    '$id' in schema &&
    typeof schema.$id === 'string' &&
    schema.$id
  ) {
    const existing = ajv.getSchema(schema.$id);
    if (existing) {
      invariant(
        isDeepStrictEqual(existing.schema, schema),
        `Conflicting JSON schema already exists for ${schema.$id}`,
      );
      return existing;
    }
  }
  return ajv.compile(schema);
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

export function handleContainsJson({
  assertion,
  renderedValue,
  outputString,
  inverse,
  valueFromScript,
}: AssertionParams): GradingResult {
  const validate = compileSchema(renderedValue, valueFromScript, 'contains-json');

  let errorMessage = `Expected output to ${inverse ? 'not ' : ''}contain valid JSON`;
  const jsonObjects: unknown[] = extractJsonObjects(outputString, { strict: true });
  const array = extractJsonArrayCandidate(outputString);
  if (array) {
    jsonObjects.unshift(array);
  }
  let pass = inverse ? jsonObjects.length === 0 : jsonObjects.length > 0;

  if (validate) {
    for (const jsonObject of jsonObjects) {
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
