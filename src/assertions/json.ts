import { isDeepStrictEqual } from 'node:util';

import { LRUCache } from 'lru-cache';
import invariant from '../util/invariant';
import { extractJsonObjects, getAjv } from '../util/json';
import { loadYaml } from '../util/yamlLoad';
import type { ValidateFunction } from 'ajv';

import type { AssertionParams, GradingResult } from '../types/index';

// Ajv caches compiled schemas by object identity. Reuse parsed literal schemas
// across rows so an unchanged YAML/JSON string does not generate a new validator.
const parsedSchemaCache = new LRUCache<string, object | boolean>({
  max: 100,
  maxSize: 1_000_000,
  sizeCalculation: (_schema, text) => text.length || 1,
});

function hasSchemaReferences(schema: object | boolean): boolean {
  const pending: object[] = typeof schema === 'object' ? [schema] : [];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const [key, value] of Object.entries(current)) {
      if (key === '$id' || key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef') {
        return true;
      }
      if (value !== null && typeof value === 'object') {
        pending.push(value);
      }
    }
  }
  return false;
}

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
  let schemaText: string | undefined;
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
      schemaText = renderedValue;
      const parsed =
        parsedSchemaCache.get(schemaText) ?? (loadYaml(schemaText) as object | boolean | undefined);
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
  const validate = ajv.compile(schema);
  if (
    schemaText !== undefined &&
    !parsedSchemaCache.has(schemaText) &&
    !hasSchemaReferences(schema)
  ) {
    // Only remember successfully compiled schemas; a strict-mode failure must
    // still be checked if a later evaluation uses another Ajv instance.
    // Named/referenced schemas retain their registration and invalidation behavior.
    parsedSchemaCache.set(schemaText, schema);
  }
  return validate;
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
  const jsonObjects = extractJsonObjects(outputString, { strict: true });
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
