import { expect } from 'vitest';
import {
  composeResponseHeadersObservers,
  createResponseHeadersObserver,
  isResponseHeadersObserverErrorResponse,
  preserveResponseHeadersObserverError,
} from '../../src/util/fetch/responseHeadersObserver';

import type { ProviderResponse } from '../../src/types/providers';

/** A provider input fixture with provenance from an actual throwing caller. */
export function createSelectedObserverErrorResponse(
  response: ProviderResponse,
  diagnostic = response.error ?? 'metrics rate limit exceeded',
): ProviderResponse {
  const reason = Object.freeze(new Error(diagnostic));
  const observer = composeResponseHeadersObservers(
    createResponseHeadersObserver({}, () => true),
    () => {
      throw reason;
    },
  );
  expect(() => observer({})).toThrow(reason);
  const marked = preserveResponseHeadersObserverError(observer, reason, {
    ...response,
    error: diagnostic,
  });
  expect(isResponseHeadersObserverErrorResponse(marked)).toBe(true);
  return marked;
}
