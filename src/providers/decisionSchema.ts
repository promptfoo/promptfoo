import { z } from 'zod';

// Question and option IDs are user-defined. Parsing as a Map keeps valid JSON
// keys such as "__proto__", which z.record would silently discard.
export function keyedObject<T>(key: z.ZodType<string>, value: z.ZodType<T>) {
  return z
    .preprocess(
      (input) =>
        input && typeof input === 'object' && !Array.isArray(input)
          ? new Map(Object.entries(input))
          : undefined,
      z.map(key, value),
    )
    .transform((entries) => Object.fromEntries(entries));
}

export function sameKeys(left: object, right: object): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(right, key))
  );
}
