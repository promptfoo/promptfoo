import { InvalidToolSchemaError } from '../toolSchemaError';

type Schema = Record<string, any>;
type Target = 'native' | 'http';

const NATIVE_FIELDS = new Set([
  'type',
  'properties',
  'items',
  'required',
  'propertyOrdering',
  'enum',
  'nullable',
  'format',
  'description',
  'minItems',
  'maxItems',
]);

// The HTTP provider renders Google's REST Schema directly, without a native client.
const HTTP_FIELDS = new Set([
  ...NATIVE_FIELDS,
  'title',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minProperties',
  'maxProperties',
  'pattern',
  'anyOf',
]);

function resource(node: Schema, root: Schema) {
  return typeof node.$id === 'string' && node.$id ? node : root;
}

function resolvePointer(ref: unknown, root: Schema) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) {
    return;
  }
  let pointer: string;
  try {
    // URI escaping applies to the fragment, ~ escaping to individual tokens.
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    return;
  }
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) {
    return;
  }
  let node: unknown = root;
  for (const token of pointer.slice(1).split('/')) {
    if (!node || typeof node !== 'object') {
      return;
    }
    root = resource(node, root);
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    node = Object.getOwnPropertyDescriptor(node, key)?.value;
  }
  if (node === false || (node && typeof node === 'object' && !Array.isArray(node))) {
    return { node, root } as const;
  }
}

// Keep unions until every sibling has contributed. A union that Gemini cannot
// represent on its own may become a single type after intersection.
function intersectTypes(previous: Set<string> | undefined, schema: Schema, target: Target) {
  const values = Array.isArray(schema.type) ? schema.type : [schema.type];
  const types = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new InvalidToolSchemaError('Expected a string in Gemini tool schema type');
    }
    types.add(value.toUpperCase());
  }
  if (schema.nullable) {
    types.add('NULL');
  }
  // Expand the numeric subtype before intersecting, then fold it back on output.
  if (types.has('NUMBER')) {
    types.add('INTEGER');
  }
  const common = previous ? new Set([...previous].filter((type) => types.has(type))) : types;
  // Only a plain scalar null has a legacy STRING fallback in the native clients.
  if (
    target === 'native' &&
    (previous || Array.isArray(schema.type)) &&
    common.size === 1 &&
    common.has('NULL')
  ) {
    throw new InvalidToolSchemaError(
      'Gemini cannot represent a null-only type union or intersection',
    );
  }
  return common;
}

function renderTypes(schema: Schema, target: Target) {
  const types: Set<string> | undefined = schema.type;
  if (types) {
    if (types.has('NUMBER')) {
      types.delete('INTEGER');
    }
    if (schema.nullable === false) {
      types.delete('NULL');
    } else if (types.size > 1 && types.delete('NULL')) {
      schema.nullable = true;
    } else if (schema.nullable) {
      delete schema.nullable;
    }
    if (!types.size) {
      throw new InvalidToolSchemaError('Unsatisfiable schema: no common Gemini tool type');
    }
    if (types.size > 1) {
      throw new InvalidToolSchemaError('Gemini cannot represent this tool schema type union');
    }
    const [type] = types;
    schema.type = type === 'NULL' && target === 'native' ? 'STRING' : type;
  }
  for (const child of Object.values<Schema>(schema.properties ?? {})) {
    renderTypes(child, target);
  }
  if (schema.items) {
    renderTypes(schema.items, target);
  }
  for (const alternative of schema.anyOf ?? []) {
    renderTypes(alternative, target);
  }
}

function mergeConstraint(key: string, previous: any, value: any) {
  if (previous === undefined) {
    return value;
  }
  switch (key) {
    case 'pattern':
      if (previous !== value) {
        throw new InvalidToolSchemaError(
          'Cannot combine two different Google tool schema patterns',
        );
      }
      return value;
    case 'nullable':
      return previous && value;
    case 'required':
    case 'propertyOrdering':
      return [...new Set([...previous, ...value])];
    case 'enum': {
      const allowed = new Set(value);
      const common = previous.filter((item: unknown) => allowed.has(item));
      if (!common.length) {
        throw new InvalidToolSchemaError('Unsatisfiable schema: disjoint Gemini tool enums');
      }
      return common;
    }
    case 'minItems':
    case 'minLength':
    case 'minProperties':
    case 'minimum':
      return Math.max(previous, value);
    case 'maxItems':
    case 'maxLength':
    case 'maxProperties':
    case 'maximum':
      return Math.min(previous, value);
    default:
      return value;
  }
}

/** Inline local JSON Pointers while filtering unsupported tool schema fields. */
export function sanitizeGoogleToolSchema(schema: Schema, target: Target): Schema {
  const fields = target === 'native' ? NATIVE_FIELDS : HTTP_FIELDS;
  const active = new Set<object>();
  // Even acyclic graphs can grow exponentially. Limit both branching and the
  // size of repeated scalar payloads, without walking ignored metadata.
  let remainingRefs = 256;
  let remaining = 1_048_576; // Estimated characters copied through references.

  // Validation consumes the same schema as the request. Never continue with
  // a partial copy when a limit is reached, even for an optional argument.
  function charge(key: string, value?: unknown) {
    remaining -= key.length + 6;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== null && typeof item === 'object') {
        throw new InvalidToolSchemaError('Expected scalar values in a Google tool schema field');
      }
      remaining -= typeof item === 'string' ? item.length + 3 : String(item ?? '').length + 1;
      if (remaining < 0) {
        break;
      }
    }
    if (remaining < 0) {
      throw new InvalidToolSchemaError('Google tool schema exceeds the reference size limit');
    }
  }

  function visitProperties(value: Schema, root: Schema, expanding: boolean, previous: Schema = {}) {
    // Treat names like __proto__ as ordinary parameters.
    const properties = new Map(Object.entries(previous));
    for (const name of Object.keys(value ?? {})) {
      if (expanding) {
        charge(name);
      }
      properties.set(name, visit(value[name], root, expanding, properties.get(name)));
    }
    return Object.fromEntries(properties);
  }

  function visitAlternatives(
    value: unknown,
    root: Schema,
    expanding: boolean,
    previous?: Schema[],
  ) {
    if (previous) {
      throw new InvalidToolSchemaError('Cannot combine two anyOf clauses in a Google tool schema');
    }
    if (!Array.isArray(value)) {
      throw new InvalidToolSchemaError('Expected an array for anyOf in a Google tool schema');
    }
    const alternatives = [];
    for (const option of value) {
      if (expanding) {
        charge('');
      }
      alternatives.push(visit(option, root, expanding));
    }
    return alternatives;
  }

  function visit(
    node: Schema | boolean,
    root: Schema,
    expanding: boolean,
    result: Schema = {},
  ): Schema {
    if (node === false) {
      throw new InvalidToolSchemaError(
        'Unsatisfiable schema: a Gemini tool schema resolves to false',
      );
    }
    if (!node || typeof node !== 'object' || active.has(node)) {
      return result;
    }
    if (active.size >= 256) {
      throw new InvalidToolSchemaError('Google tool schema exceeds the nesting depth limit');
    }
    active.add(node);
    root = resource(node, root);
    const ref = resolvePointer(node.$ref, root);
    if (ref && (ref.node === false || !active.has(ref.node))) {
      if (--remainingRefs < 0) {
        throw new InvalidToolSchemaError('Google tool schema exceeds the reference count limit');
      }
      visit(ref.node, ref.root, true, result);
    }

    // Visit the target first so references in sibling properties have their own
    // path, and constraints on the same property are combined after resolution.
    for (const key of Object.keys(node)) {
      if (!fields.has(key)) {
        continue;
      }
      const value = node[key];
      if (expanding) {
        const nested = key === 'properties' || key === 'items' || key === 'anyOf';
        charge(key, nested ? undefined : value);
      }
      switch (key) {
        case 'type':
          result.type = intersectTypes(result.type, node, target);
          break;
        case 'properties':
          result.properties = visitProperties(value, root, expanding, result.properties);
          break;
        case 'items':
          result.items = visit(value, root, expanding, result.items);
          break;
        case 'anyOf':
          result.anyOf = visitAlternatives(value, root, expanding, result.anyOf);
          break;
        default:
          result[key] = mergeConstraint(key, result[key], value);
      }
    }
    active.delete(node);
    return result;
  }

  const result = visit(schema, schema, false);
  renderTypes(result, target);
  return result;
}
