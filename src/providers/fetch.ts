import {
  type FetchOptions,
  fetchWithProxy,
  isPrivateRangeGuardContextActive,
  partitionInFlightKeyByGuardContext,
} from '../util/fetch/index';

export function fetchWithProviderProxy(
  url: Parameters<typeof fetchWithProxy>[0],
  options?: Parameters<typeof fetchWithProxy>[1],
): ReturnType<typeof fetchWithProxy> {
  return fetchWithProxy(url, options);
}

export { type FetchOptions, isPrivateRangeGuardContextActive, partitionInFlightKeyByGuardContext };

/**
 * Check the current guard on every request, even when reusing an SDK client.
 * Transient retries stay with the SDK, which already owns a retry budget
 * (for example OpenAiAssistantProvider sets maxRetries: 3): layering
 * fetchWithProxy's retry loop underneath would multiply every SDK attempt
 * and repeat mutating calls past that budget.
 */
export const guardedSdkFetch: typeof globalThis.fetch = (input, init) =>
  isPrivateRangeGuardContextActive()
    ? fetchWithProviderProxy(input instanceof URL ? input.toString() : input, {
        ...(init as FetchOptions),
        disableTransientRetries: true,
      })
    : globalThis.fetch(input, init);
