import { isDeepStrictEqual } from 'node:util';

import invariant from './invariant';
import { getAjv } from './json';
import type { ValidateFunction } from 'ajv';

export function compileJsonSchema(schema: object | boolean): ValidateFunction {
  const ajv = getAjv();
  // Rendering the same schema for another row or tool call produces a new object.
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
