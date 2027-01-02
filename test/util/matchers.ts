import { expect } from 'vitest';

// Use the iterator even for sparse arrays. Each value must pass the synchronous check.
export function expectEach<T>(values: Iterable<T>, check: (value: T) => void) {
  for (const value of values) {
    check(value);
  }
}

export function expectContains(actual: unknown, ...values: string[]) {
  expectEach(values, (value) => expect(actual).toContain(value));
}

export function expectExcludes(actual: unknown, ...values: string[]) {
  expectEach(values, (value) => expect(actual).not.toContain(value));
}

export function expectMissingKeys(actual: unknown, ...keys: string[]) {
  expectEach(keys, (key) => expect(actual).not.toHaveProperty(key));
}

export function expectNoCalls(...mocks: unknown[]) {
  expectEach(mocks, (mock) => expect(mock).not.toHaveBeenCalled());
}

export function expectFields<T extends object>(actual: T, expected: Partial<T>) {
  for (const key of Object.keys(expected) as (keyof T)[]) {
    const value = expected[key];
    const field = expect(actual[key], String(key));
    if (value === undefined) {
      field.toBeUndefined();
    } else {
      field.toBe(value);
    }
  }
}

export function expectCalledOnce(...mocks: unknown[]) {
  expectEach(mocks, (mock) => expect(mock).toHaveBeenCalledOnce());
}

export function expectEqualFields<T extends object>(actual: T, expected: Partial<T>) {
  for (const key of Object.keys(expected) as (keyof T)[]) {
    expect(actual[key]).toEqual(expected[key]);
  }
}

export function expectContent(actual: unknown, checks: { includes: string[]; excludes: string[] }) {
  expectContains(actual, ...checks.includes);
  expectExcludes(actual, ...checks.excludes);
}

// Re-read the property for every check, including getters that change between calls.
export function expectSubstrings(read: () => unknown, ...parts: string[]) {
  expectEach(parts, (part) => expect(read()).toContain(part));
}
