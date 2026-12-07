import { createHash } from 'node:crypto';

import { getEnvBool } from '../envars';

import type { TestCase } from '../types/index';

export const loadedNestedFiles = Symbol('loadedNestedFiles');

// Replay metadata must identify imported references through renames and expansion without
// persisting the original URI, which can contain credentials or private paths.
export function referenceHash(ref: string): string {
  return 'sha256:' + createHash('sha256').update(ref).digest('hex');
}

export function scalarPermission(name: string, value: string): string {
  return name + ':' + referenceHash(value);
}

export function isVarReference(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('file://') || value.startsWith('package:'));
}

export function isImportedReference(ref: unknown, hashes?: ReadonlySet<string>): boolean {
  return Boolean(hashes?.size && isVarReference(ref) && hashes.has(referenceHash(ref)));
}

export function expandsVarArrays(
  row: Pick<TestCase, 'options'>,
  defaults?: Pick<TestCase, 'options'> | string,
) {
  const disabled =
    row.options?.disableVarExpansion ??
    (typeof defaults === 'object' && defaults?.options?.disableVarExpansion);
  return !disabled && !getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION');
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
  if (isVarReference(value)) {
    return [value];
  }
  if (!isContainer(value) || seen.has(value)) {
    return [];
  }
  seen.add(value);
  return Object.values(Object.getOwnPropertyDescriptors(value)).flatMap((property) =>
    property.enumerable && 'value' in property ? collectVarReferences(property.value, seen) : [],
  );
}

// Saved data without an authored config row must not gain nested loaders on replay.
// Scalar paths and expanded string alternatives predate nested file support.
export function protectSavedVars(
  test: TestCase,
  expand = false,
  authored?: ReadonlySet<string>,
): void {
  const values = Object.values(test.vars ?? {}).flatMap((value) =>
    expand && isVarAlternatives(value) ? value : [value],
  );
  const origin = test.metadata?.__promptfoo;
  const hashes = collectVarReferences(
    origin?.remote === true || (authored && origin?.varsFileRefs)
      ? values
      : values.filter((value) => typeof value === 'object'),
  )
    .map(referenceHash)
    .filter((hash) => !authored?.has(hash));
  if (hashes.length) {
    const existing = Array.isArray(origin?.varsFileRefs) ? origin.varsFileRefs : [];
    test.metadata = {
      ...test.metadata,
      __promptfoo: {
        ...origin,
        varsFileRefs: [...new Set([...existing, ...hashes])],
      },
    };
  }
}

/** Visit references once. During replay, only matching original fields are eligible. */
export async function mapVarFileReferences<Context>(
  value: unknown,
  resolve: (reference: string, depth: number, context?: Context) => unknown,
  original: unknown = value,
  fieldContext?: (parent: object, key: string) => Context | undefined,
): Promise<unknown> {
  // Aliases can share a copy only when they have the same original field permissions.
  const copies = new WeakMap<object, WeakMap<object, unknown>>();
  async function visit(
    current: unknown,
    source: unknown,
    depth: number,
    context?: Context,
  ): Promise<unknown> {
    if (current === source && typeof current === 'string' && current.startsWith('file://')) {
      return resolve(current, depth, context);
    }
    if (!isContainer(current) || !isContainer(source)) {
      return current;
    }
    const seen = copies.get(source) ?? new WeakMap<object, unknown>();
    if (seen.has(current)) {
      return seen.get(current);
    }
    const copy = Array.isArray(current) ? [] : Object.create(Object.getPrototypeOf(current));
    seen.set(current, copy);
    copies.set(source, seen);
    // Copy accessors and hidden properties without evaluating them. This also preserves holes.
    const properties = Object.getOwnPropertyDescriptors(current);
    for (const [key, property] of Object.entries(properties)) {
      if (property.enumerable && 'value' in property) {
        const prior = source === current ? property : Object.getOwnPropertyDescriptor(source, key);
        if (prior?.enumerable && 'value' in prior) {
          const child = fieldContext?.(current, key) ?? context;
          property.value = await visit(property.value, prior.value, depth + 1, child);
        }
      }
    }
    return Object.defineProperties(copy, properties);
  }
  return visit(value, original, 0);
}
