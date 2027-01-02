type SchemaObject = Record<string, any>;

// One reference can add many nested arrays or objects to the call stack.
const MAX_SCHEMA_DEPTH = 256;

function isSchemaObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === 'object';
}

function geminiType(value: unknown) {
  const type = typeof value === 'string' ? value.toUpperCase() : value;
  return type === 'NULL' ? 'STRING' : type;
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
  const active = new Set<SchemaObject>();
  // Acyclic graphs can still expand exponentially. Share the limit across all branches.
  let remainingRefs = 256;
  let remainingChars = 1_048_576;

  function canExpand(target: SchemaObject) {
    if (active.has(target) || remainingRefs <= 0 || remainingChars <= 0) {
      return false;
    }
    // Count the source before copying it. A single large definition may be reused
    // many times, and each nested reference is charged separately.
    try {
      remainingChars -= JSON.stringify(target).length;
    } catch {
      // Cyclic JS objects and other non-JSON values cannot be sent as schemas.
      return false;
    }
    remainingRefs--;
    return remainingChars >= 0;
  }

  function visitProperties(value: unknown, root: SchemaObject, previous: SchemaObject = {}) {
    if (!isSchemaObject(value)) {
      return value;
    }
    // A parameter name such as "__proto__" must be treated as data.
    const properties = new Map(Object.entries(previous));
    for (const [name, property] of Object.entries(value)) {
      properties.set(name, visit(property, root, properties.get(name)));
    }
    return Object.fromEntries(properties);
  }

  function visit(node: SchemaObject, root: SchemaObject, previous?: SchemaObject): SchemaObject {
    if (!isSchemaObject(node)) {
      return node;
    }
    const result = isSchemaObject(previous) ? previous : {};
    if (active.size >= MAX_SCHEMA_DEPTH || active.has(node)) {
      return result;
    }
    root = schemaResource(node, root);
    active.add(node);
    const ref = resolveLocalSchemaRef(node.$ref, root);
    if (ref && canExpand(ref.target)) {
      visit(ref.target, ref.root, result);
    }

    // Apply siblings to the sanitized target after it leaves the active path. This
    // lets a sibling reuse the same definition and extend its properties and items.
    for (const [key, value] of Object.entries(node)) {
      switch (key) {
        case 'type':
          result.type = geminiType(value);
          break;
        case 'properties':
          result.properties = visitProperties(value, root, result.properties);
          break;
        case 'items':
          result.items = visit(value, root, result.items);
          break;
        case 'required':
          result.required =
            Array.isArray(result.required) && Array.isArray(value)
              ? [...new Set([...result.required, ...value])]
              : value;
          break;
        case 'format':
        case 'description':
        case 'nullable':
        case 'enum':
        case 'maxItems':
        case 'minItems':
        case 'propertyOrdering':
          result[key] = value;
          break;
      }
    }
    active.delete(node);
    return result;
  }

  return visit(schema, schema);
}
