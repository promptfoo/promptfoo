import { isDeepStrictEqual } from 'node:util';

import { LRUCache } from 'lru-cache';
import invariant from '../util/invariant';
import { extractJsonObjects, getAjv } from '../util/json';
import { loadYaml } from '../util/yamlLoad';
import type { Ajv, ValidateFunction } from 'ajv';

import type { AssertionParams, GradingResult } from '../types/index';

// Ajv caches compiled schemas by object identity. Reuse parsed literal schemas
// across rows so an unchanged YAML/JSON string does not generate a new validator.
interface LiteralSchema {
  schema: object | boolean;
  meta: ValidateFunction;
  keywords: Map<string, ReturnType<Ajv['getKeyword']>>;
  formats: Map<string, Ajv['formats'][string]>;
}

const parsedSchemaCache = new LRUCache<string, LiteralSchema>({
  max: 100,
  maxSize: 1_000_000,
  // The first character separates strict and relaxed compilations.
  sizeCalculation: (_schema, key) => key.length - 1 || 1,
});

const referenceKeys = new Set(['$id', '$ref', '$dynamicRef', '$recursiveRef']);

function getMetaSchema(ajv: Ajv, schema: object | boolean) {
  const id =
    (typeof schema === 'object' && '$schema' in schema && schema.$schema) || ajv.defaultMeta();
  return typeof id === 'string' ? ajv.getSchema(id) : undefined;
}

function rememberLiteral(cacheKey: string, schema: object | boolean, ajv: Ajv): void {
  const meta = getMetaSchema(ajv, schema);
  if (!meta) {
    return;
  }
  const keywords: LiteralSchema['keywords'] = new Map();
  const formats: LiteralSchema['formats'] = new Map();
  // YAML aliases may share objects. Iterate the growing set once per object.
  const pending = new Set(typeof schema === 'object' ? [schema] : []);
  for (const current of pending) {
    for (const [key, value] of Object.entries(current)) {
      if (referenceKeys.has(key)) {
        return;
      }
      keywords.set(key, ajv.getKeyword(key));
      if (key === 'format' && typeof value === 'string') {
        formats.set(value, ajv.formats[value]);
      }
      if (value !== null && typeof value === 'object') {
        pending.add(value);
      }
    }
  }
  parsedSchemaCache.set(cacheKey, { schema, meta, keywords, formats });
}

function getLiteral(cacheKey: string, ajv: Ajv): object | boolean | undefined {
  const cached = parsedSchemaCache.get(cacheKey);
  if (!cached || getMetaSchema(ajv, cached.schema) !== cached.meta) {
    return undefined;
  }
  // Reusing a validator after a rule is replaced can change a failing grade to a pass.
  for (const [key, definition] of cached.keywords) {
    if (ajv.getKeyword(key) !== definition) {
      return undefined;
    }
  }
  for (const [name, format] of cached.formats) {
    if (ajv.formats[name] !== format) {
      return undefined;
    }
  }
  return cached.schema;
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
  const ajv = getAjv();
  let schema: unknown;
  let cacheKey: string | undefined;
  if (typeof renderedValue === 'string') {
    if (renderedValue.startsWith('file://')) {
      // Reference the JSON schema from external file
      invariant(
        valueFromScript !== undefined && valueFromScript !== null,
        `${assertionType} references a file that does not export a JSON schema`,
      );
      schema = valueFromScript;
    } else {
      cacheKey = (ajv.opts.strictSchema ? '1' : '0') + renderedValue;
      const cached = getLiteral(cacheKey, ajv);
      if (cached !== undefined) {
        return ajv.compile(cached);
      }
      // An empty, whitespace-only, or comment-only document supplies no schema.
      schema = loadYaml(renderedValue);
      if (schema === undefined) {
        return undefined;
      }
    }
  } else if (
    typeof renderedValue === 'boolean' ||
    (renderedValue !== null && typeof renderedValue === 'object')
  ) {
    schema = renderedValue;
  } else {
    throw new Error(`${assertionType} assertion must have a string, object, or boolean value`);
  }

  // Preserve the errors from Ajv for malformed YAML and file values.
  if (schema === null) {
    throw new TypeError("Cannot read properties of null (reading '$id')");
  }
  if (typeof schema !== 'boolean' && typeof schema !== 'object') {
    throw new Error('schema must be object or boolean');
  }
  // Reading the same YAML or file schema in another row produces a new object.
  // Ajv caches by object identity and rejects a second registration of its $id.
  if (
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
  if (cacheKey !== undefined) {
    rememberLiteral(cacheKey, schema, ajv);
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
