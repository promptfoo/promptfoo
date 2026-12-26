import { hash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

import { getEnvBool, getEnvString } from '../envars';

// Hostnames that all resolve to the local machine.
// Requests between these are treated as same-origin equivalent.
const KNOWN_LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', 'local.promptfoo.app'];

export function isLocalHost(hostname: string): boolean {
  return hostname === '::1' || KNOWN_LOCAL_HOSTS.includes(hostname);
}

export function getAllowedOrigins(): Set<string> {
  const envOrigins = getEnvString('PROMPTFOO_CSRF_ALLOWED_ORIGINS', '');
  return new Set(
    envOrigins
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

export function getViewerSettings() {
  const host = getEnvBool('PROMPTFOO_VIEWER_LOOPBACK') ? '127.0.0.1' : undefined;
  const strict = getEnvBool('PROMPTFOO_VIEWER_STRICT_ORIGINS');
  const trusted = [...getAllowedOrigins()]
    .filter((value) => {
      const url = URL.parse(value);
      return url?.origin === value && (url.protocol === 'http:' || url.protocol === 'https:');
    })
    .sort();

  const trustedHosts = new Set(trusted.map((url) => new URL(url).host));

  // Discovery must match the running policy without publishing its allowlist.
  const policy =
    host || strict ? hash('sha256', JSON.stringify([host, strict, trusted])) : undefined;

  function origins(headers: IncomingHttpHeaders, port?: number): string[] | false {
    const { origin } = headers;
    if (origin !== undefined && trusted.includes(origin)) {
      return trusted;
    }
    const authority = headers.host?.toLowerCase();
    const local =
      port &&
      KNOWN_LOCAL_HOSTS.some(
        (alias) => authority === `${alias}:${port}` || (port === 80 && authority === alias),
      );
    if (origin === undefined) {
      // Browsers omit Origin on same-origin reads, including after DNS rebinding.
      return local || trustedHosts.has(authority ?? '') ? [] : false;
    }
    if (!local) {
      return false;
    }
    const suffix = port === 80 ? '' : `:${port}`;
    const aliases = KNOWN_LOCAL_HOSTS.map((alias) => `http://${alias}${suffix}`);
    return aliases.includes(origin) ? aliases : false;
  }

  return { host, policy, origins: strict ? origins : undefined };
}
