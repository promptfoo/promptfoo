import type { IncomingHttpHeaders } from 'node:http';

import { getEnvString } from '../../envars';
import logger from '../../logger';
import type { NextFunction, Request, Response } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Hostnames that all resolve to the local machine.
// Requests between these are treated as same-origin equivalent.
const KNOWN_LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', 'local.promptfoo.app'];

function isLocalHost(hostname: string): boolean {
  return hostname === '::1' || KNOWN_LOCAL_HOSTS.includes(hostname);
}

export function createViewerOriginPolicy(allowlist: string[]) {
  const trusted = allowlist.filter((value) => {
    const url = URL.parse(value);
    return url?.origin === value && (url.protocol === 'http:' || url.protocol === 'https:');
  });
  const trustedHosts = new Set(trusted.map((url) => new URL(url).host));

  return function origins(headers: IncomingHttpHeaders, port?: number): string[] | false {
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
  };
}

function allowedOrigin(origin: string, host: string, legacy: boolean): boolean {
  const url = URL.parse(origin);
  if (!url) {
    return false;
  }
  const target = host.toLowerCase().replace(/:\d+$/, '');
  if (legacy && url.hostname === target) {
    return true;
  }
  if (isLocalHost(url.hostname) && isLocalHost(target)) {
    return true;
  }
  return getEnvString('PROMPTFOO_CSRF_ALLOWED_ORIGINS', '')
    .split(',')
    .some((value) => value.trim() === origin);
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const secFetchSite = req.headers['sec-fetch-site'];
  const { origin, host = '' } = req.headers;
  // Modern browsers report the relationship directly. Older browsers send
  // Origin alone. Clients without either header are outside the CSRF check.
  if (secFetchSite ? secFetchSite !== 'cross-site' : !origin) {
    return next();
  }
  // Only trust Host. A client can supply its own X-Forwarded-Host.
  if (origin && allowedOrigin(origin, host, !secFetchSite)) {
    return next();
  }
  const reason = secFetchSite ? 'Cross-site' : 'Cross-origin';
  logger.warn(`[CSRF] Blocked ${reason.toLowerCase()} request`, {
    method: req.method,
    path: req.path,
    origin,
    host,
    secFetchSite,
  });
  res.status(403).json({ error: `${reason} requests are not allowed` });
}
