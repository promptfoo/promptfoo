import { looksLikeSecret } from './sanitizer';

function hasConfigRef(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return false;
  }
  seen.add(value);
  return (
    Object.prototype.hasOwnProperty.call(value, '$ref') ||
    Object.values(value).some((child) => hasConfigRef(child, seen))
  );
}

// Metadata stores literal names as strings, where config expansion or redaction
// would leave the original key unprotected. A $ref can resolve before vars load.
export function isSafeLiteralVar(name: string, value: unknown): boolean {
  return (
    /^[\p{ID_Continue}.-]+$/u.test(name) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, name) &&
    !looksLikeSecret(name) &&
    !hasConfigRef(value)
  );
}
