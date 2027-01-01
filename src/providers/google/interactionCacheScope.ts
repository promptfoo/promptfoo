import { randomUUID } from 'node:crypto';

/** Retain only the latest headers for this provider. Only the random ID reaches the cache. */
export function createInteractionCacheNamespace() {
  let scope: { headers: string; id: string } | undefined;
  return (headers?: Record<string, string>): string => {
    const current = JSON.stringify(headers ?? {});
    if (scope?.headers !== current) {
      scope = { headers: current, id: randomUUID() };
    }
    return scope.id;
  };
}
