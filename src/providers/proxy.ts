import { getProxyForUrl } from '../util/fetch/proxy';

export { getProxyEnvironment } from '../util/fetch/proxy';

export function getProviderProxyForUrl(url: string, env?: Record<string, string>): string {
  return getProxyForUrl(url, env, 'proxy-agent');
}
