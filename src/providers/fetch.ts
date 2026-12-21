import { fetchWithProxy } from '../util/fetch/index';

export { HttpRateLimitError, isNonTransientHttpStatus } from '../util/fetch/errors';

export function fetchWithProviderProxy(
  url: Parameters<typeof fetchWithProxy>[0],
  options?: Parameters<typeof fetchWithProxy>[1],
): ReturnType<typeof fetchWithProxy> {
  return fetchWithProxy(url, options);
}
