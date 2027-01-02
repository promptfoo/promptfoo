type SchemaObject = Record<string, any>;

// One reference can add many nested arrays or objects to the call stack.
const MAX_SCHEMA_DEPTH = 256;

const SUPPORTED_FIELDS = new Set([
  'type',
  'properties',
  'items',
  'required',
  'format',
  'description',
  'nullable',
  'enum',
  'maxItems',
  'minItems',
  'propertyOrdering',
]);

// The HTTP provider sends the converted Google declaration directly. It can
// retain constraints outside the native clients' narrower Schema type.
const GOOGLE_HTTP_FIELDS = new Set([
  ...SUPPORTED_FIELDS,
  'title',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minProperties',
  'maxProperties',
  'anyOf',
]);

function isSchemaObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === 'object';
}

function schemaResource(node: SchemaObject, root: SchemaObject) {
  return typeof node.$id === 'string' && node.$id ? node : root;
}

function resolveLocalSchemaRef(ref: unknown, root: SchemaObject) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) {
    return;
  }
  let pointer: string;
  try {
    // Decode the whole URI fragment before splitting on (possibly encoded) slashes.
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return;
  }
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) {
    return;
  }

  let target = root;
  for (const token of pointer.slice(1).split('/')) {
    root = schemaResource(target, root);
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    target = Object.getOwnPropertyDescriptor(target, key)?.value;
    if (!isSchemaObject(target)) {
      return;
    }
  }
  if (!Array.isArray(target)) {
    return { target, root };
  }
}

/**
 * Inline local references and keep only the schema fields supported by Gemini tools.
 * @see https://ai.google.dev/api/caching#Schema
 */
export function sanitizeSchemaForGemini(schema: SchemaObject): SchemaObject {
  return sanitizeSchema(schema, 'native');
}

export function sanitizeSchemaForGoogleHttp(schema: SchemaObject): SchemaObject {
  return sanitizeSchema(schema, 'http');
}

function sanitizeSchema(schema: SchemaObject, target: 'native' | 'http'): SchemaObject {
  const fields = target === 'http' ? GOOGLE_HTTP_FIELDS : SUPPORTED_FIELDS;
  const active = new Set<SchemaObject>();
  // Acyclic graphs can still expand exponentially. Share the limit across all branches.
  let remainingRefs = 256;
  let remainingChars = 1_048_576;

  function geminiType(value: unknown) {
    const type = typeof value === 'string' ? value.toUpperCase() : value;
    // Only native clients need the legacy fallback. HTTP supports NULL directly.
    return target === 'native' && type === 'NULL' ? 'STRING' : type;
  }

  // Charge only fields copied by a reference. Gemini leaf values are scalars or
  // lists of scalars. Never serialize the source or descend into ignored metadata.
  function charge(key: string, value: unknown, nested: boolean) {
    remainingChars -= key.length + 6; // Quotes, separator and container delimiters.
    if (nested && isSchemaObject(value)) {
      return remainingChars >= 0;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (isSchemaObject(item)) {
        // A nested object in a scalar field could itself be an alias graph.
        remainingChars = -1;
        break;
      }
      remainingChars -= typeof item === 'string' ? item.length + 3 : String(item).length + 1;
      if (remainingChars < 0) {
        break;
      }
    }
    return remainingChars >= 0;
  }

  function visitProperties(
    value: unknown,
    root: SchemaObject,
    expanding: boolean,
    previous: SchemaObject = {},
  ) {
    if (!isSchemaObject(value)) {
      return value;
    }
    // A parameter name such as "__proto__" must be treated as data.
    const properties = new Map(Object.entries(previous));
    for (const name of Object.keys(value)) {
      const property = value[name];
      if (expanding && !charge(name, property, true)) {
        break;
      }
      properties.set(name, visit(property, root, expanding, properties.get(name)));
    }
    return Object.fromEntries(properties);
  }

  function visitAlternatives(value: unknown, root: SchemaObject, expanding: boolean) {
    if (!Array.isArray(value)) {
      return;
    }
    const alternatives = [];
    for (const option of value) {
      if (expanding && !charge('', option, true)) {
        break;
      }
      alternatives.push(visit(option, root, expanding));
    }
    return alternatives;
  }

  function visit(
    node: SchemaObject,
    root: SchemaObject,
    expanding: boolean,
    previous?: SchemaObject,
  ): SchemaObject {
    if (!isSchemaObject(node)) {
      return node;
    }
    let result = isSchemaObject(previous) ? { ...previous } : {};
    if (active.size >= MAX_SCHEMA_DEPTH || active.has(node)) {
      return result;
    }
    root = schemaResource(node, root);
    active.add(node);
    const ref = resolveLocalSchemaRef(node.$ref, root);
    if (ref && remainingRefs > 0 && !active.has(ref.target)) {
      remainingRefs--;
      const before = remainingChars;
      const expanded = visit(ref.target, ref.root, true, result);
      if (remainingChars < 0) {
        // Discard this copy without consuming the space for smaller references.
        remainingChars = before;
      } else {
        result = expanded;
      }
    }

    // Apply siblings to the sanitized target after it leaves the active path. This
    // lets a sibling reuse the same definition and extend its properties and items.
    for (const key of Object.keys(node)) {
      if (!fields.has(key)) {
        continue;
      }
      const value = node[key];
      const nested = key === 'properties' || key === 'items' || key === 'anyOf';
      if (expanding && !charge(key, value, nested)) {
        break;
      }
      switch (key) {
        case 'type':
          result.type = geminiType(value);
          break;
        case 'properties':
          result.properties = visitProperties(value, root, expanding, result.properties);
          break;
        case 'items':
          result.items = visit(value, root, expanding, result.items);
          break;
        case 'anyOf':
          result.anyOf = visitAlternatives(value, root, expanding);
          break;
        case 'required':
          result.required =
            Array.isArray(result.required) && Array.isArray(value)
              ? [...new Set([...result.required, ...value])]
              : value;
          break;
        default:
          result[key] = value;
      }
    }
    active.delete(node);
    return result;
  }

  return visit(schema, schema, false);
}
