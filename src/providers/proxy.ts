import { getProxyForUrl } from '../util/fetch/proxy';

export { getProxyEnvironment } from '../util/fetch/proxy';

export function getProviderProxyForUrl(url: string, env?: Record<string, string>): string {
  const proxy = getProxyForUrl(url, env);
  // Until proxy-agent includes the get-uri FTP transfer fix, a rejected download
  // can terminate the process. Check only the selected proxy so NO_PROXY still works.
  if (proxy && URL.parse(proxy)?.protocol === 'pac+ftp:') {
    throw new Error(
      'FTP-hosted PAC files are temporarily unsupported. Use pac+https or an HTTP(S) proxy.',
    );
  }
  return proxy;
}
