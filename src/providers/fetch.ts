import { fetchWithCache } from '../cache';
import { fetchWithProxy } from '../util/fetch/index';

export function fetchWithProviderProxy(
  url: Parameters<typeof fetchWithProxy>[0],
  options?: Parameters<typeof fetchWithProxy>[1],
): ReturnType<typeof fetchWithProxy> {
  return fetchWithProxy(url, options);
}

/** Follow native same-origin redirects, but never forward a provider payload to another origin. */
export const fetchProviderApi: typeof fetchWithCache = (url, options, ...args) =>
  fetchWithCache(url, { ...options, restrictAuthRedirects: 'provider' }, ...args);
