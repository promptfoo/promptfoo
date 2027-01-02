import { fetchWithCache } from '../cache';
import { fetchWithProxy, readBoundedText } from '../util/fetch/index';

export const fetchWithProviderProxy: typeof fetchWithProxy = (...args) => fetchWithProxy(...args);

/** Follow native same-origin redirects, but never forward a provider payload to another origin. */
export const fetchProviderApi: typeof fetchWithCache = (url, options, ...args) =>
  fetchWithCache(url, { ...options, restrictAuthRedirects: 'provider' }, ...args);

export function readProviderErrorText(response: Response): Promise<string> {
  return readBoundedText(response, 64 * 1024, { requireStream: true });
}
