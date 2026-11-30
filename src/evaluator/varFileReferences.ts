import { createHash } from 'node:crypto';

export const loadedNestedFiles = Symbol('loadedNestedFiles');

// Replay metadata must identify imported references through renames and expansion without
// persisting the original URI, which can contain credentials or private paths.
export function referenceHash(ref: string): string {
  return 'sha256:' + createHash('sha256').update(ref).digest('hex');
}

export function isImportedReference(ref: unknown, hashes?: ReadonlySet<string>): boolean {
  return Boolean(
    hashes?.size &&
      typeof ref === 'string' &&
      (ref.startsWith('file://') || ref.startsWith('package:')) &&
      hashes.has(referenceHash(ref)),
  );
}

// Expansion historically uses the first element, even for mixed arrays.
export function isVarAlternatives(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) && typeof Object.getOwnPropertyDescriptor(value, '0')?.value === 'string'
  );
}

function isContainer(value: unknown): value is object {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === Array.prototype || prototype === null;
}

export function collectVarReferences(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') {
    return value.startsWith('file://') || value.startsWith('package:') ? [value] : [];
  }
  if (!isContainer(value) || seen.has(value)) {
    return [];
  }
  seen.add(value);
  return Object.values(Object.getOwnPropertyDescriptors(value)).flatMap((property) =>
    property.enumerable && 'value' in property ? collectVarReferences(property.value, seen) : [],
  );
}

/** Visit authored references once. Resolved file contents are data and are never traversed. */
export async function mapVarFileReferences(
  value: unknown,
  resolve: (reference: string, keys: string[]) => unknown,
  seen = new WeakMap<object, unknown>(),
  keys: string[] = [],
): Promise<unknown> {
  if (typeof value === 'string' && value.startsWith('file://')) {
    return resolve(value, keys);
  }
  if (!isContainer(value)) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  // Copy accessors and hidden properties without evaluating them. This also preserves holes.
  const properties = Object.getOwnPropertyDescriptors(value);
  for (const [key, property] of Object.entries(properties)) {
    if (property.enumerable && 'value' in property) {
      property.value = await mapVarFileReferences(property.value, resolve, seen, [...keys, key]);
    }
  }
  return Object.defineProperties(copy, properties);
}
