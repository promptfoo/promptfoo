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
  const trusted = new Set<string>();
  const trustedHosts = new Set<string>();
  for (const origin of allowlist) {
    const url = URL.parse(origin);
    if (url?.origin === origin && (url.protocol === 'http:' || url.protocol === 'https:')) {
      trusted.add(origin);
      trustedHosts.add(url.host);
      if (!url.port) {
        trustedHosts.add(`${url.host}:${url.protocol === 'https:' ? 443 : 80}`);
      }
    }
  }

  return function allowed({ origin, host }: IncomingHttpHeaders, port?: number): boolean {
    if (origin && trusted.has(origin)) {
      return true;
    }
    const authority = host?.toLowerCase() ?? '';
    const local =
      Boolean(port) &&
      KNOWN_LOCAL_HOSTS.some(
        (alias) => authority === `${alias}:${port}` || (port === 80 && authority === alias),
      );
    // Browsers omit Origin on same-origin reads, including after DNS rebinding.
    if (origin === undefined) {
      return local || trustedHosts.has(authority);
    }
    const suffix = port === 80 ? '' : `:${port}`;
    return local && KNOWN_LOCAL_HOSTS.some((alias) => origin === `http://${alias}${suffix}`);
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
