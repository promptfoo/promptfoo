import { getEnvOverrides } from '../../envars';

const DEFAULT_PORTS: Record<string, number> = {
  ftp: 21,
  gopher: 70,
  http: 80,
  https: 443,
  ws: 80,
  wss: 443,
};

/** Capture proxy settings together so an SDK client keeps its invocation's configuration. */
export function getProxyEnvironment(
  protocols = Object.keys(DEFAULT_PORTS),
): Record<string, string> {
  const layers = [getEnvOverrides(), getEnvOverrides('file'), process.env];
  return Object.fromEntries(
    [...protocols, 'all', 'no'].map((protocol) => {
      const name = `${protocol}_proxy`;
      for (const layer of layers) {
        const value = layer?.[name] ?? layer?.[name.toUpperCase()];
        if (value !== undefined) {
          // Lowercase wins within a layer; an explicit empty layer masks inherited values.
          return [name, String(value)];
        }
      }
      return [name, ''];
    }),
  );
}

/** Resolve protocol proxies and NO_PROXY without exporting scoped values to process.env. */
export function getProxyForUrl(
  url: string,
  captured?: Record<string, string>,
  transport?: 'proxy-agent',
): string {
  const parsed = URL.parse(url);
  if (!parsed?.hostname) {
    return '';
  }
  const protocol = parsed.protocol.slice(0, -1);
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_PORTS, protocol)) {
    return '';
  }
  const env = captured ?? getProxyEnvironment([protocol]);
  const proxy = env[`${protocol}_proxy`] || env.all_proxy;
  if (!proxy) {
    return '';
  }
  const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[protocol];
  const hostname = parsed.hostname.toLowerCase();
  const bypass = (env.no_proxy || '')
    .toLowerCase()
    .split(/[,\s]+/)
    .some((entry) => {
      // Ports on IPv6 addresses require brackets.
      if (hostname === `[${entry}]`) {
        return true;
      }
      const hostPort = entry.match(/^(.+):(\d+)$/);
      if (hostPort && Number(hostPort[2]) !== port) {
        return false;
      }
      const host = hostPort?.[1] ?? entry;
      return /^[.*]/.test(host) ? hostname.endsWith(host.replace(/^\*/, '')) : hostname === host;
    });
  if (bypass) {
    return '';
  }
  const route = proxy.includes('://') ? proxy : `http://${proxy}`;
  // Some SDKs include an unsupported proxy URL verbatim in exported errors.
  // Only SDKs using proxy-agent can evaluate HTTP(S) PAC files.
  const parsedProxy = URL.parse(route);
  if (transport === 'proxy-agent' && parsedProxy?.hostname) {
    // A failed FTP transfer in get-uri can terminate the process.
    if (parsedProxy.protocol === 'pac+ftp:') {
      throw new Error(
        'FTP-hosted PAC files are temporarily unsupported. Use pac+https or an HTTP(S) proxy.',
      );
    }
    if (parsedProxy.protocol === 'pac+https:' || parsedProxy.protocol === 'pac+http:') {
      return route;
    }
  }
  if (!parsedProxy?.hostname || !/^(?:https?|socks(?:4a?|5h?)?):$/.test(parsedProxy.protocol)) {
    throw new Error('Invalid or unsupported proxy URL.');
  }
  return route;
}
