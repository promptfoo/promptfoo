import logger from '../../logger';
import type { NextFunction, Request, Response } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Hostnames that all resolve to the local machine.
// Requests between these are treated as same-origin equivalent.
const KNOWN_LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
  'local.promptfoo.app',
]);

function isLocalHost(hostname: string): boolean {
  return KNOWN_LOCAL_HOSTS.has(hostname);
}

function getAllowedOrigins(): Set<string> {
  // Only the operator can configure server trust. Suite and provider env can outlive a request.
  const envOrigins = process.env.PROMPTFOO_CSRF_ALLOWED_ORIGINS;
  if (!envOrigins) {
    return new Set();
  }
  return new Set(
    envOrigins
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

function stripPort(host: string): string {
  return host.replace(/:\d+$/, '');
}

function isAllowedCrossSite(origin: string, host: string): boolean {
  // Check localhost equivalence
  try {
    const originHostname = new URL(origin).hostname;
    const targetHostname = stripPort(host);
    if (isLocalHost(originHostname) && isLocalHost(targetHostname)) {
      return true;
    }
  } catch {
    return false;
  }
  // Check env var allowlist
  return getAllowedOrigins().has(origin);
}

/** A rebinding page can have matching Host and Origin and still reach loopback. */
export function isAllowedRequestHost({ host = '', origin }: Request['headers']): boolean {
  const hostname = stripPort(host).toLowerCase();
  if (!hostname) {
    return false;
  }
  if (isLocalHost(hostname) || (origin && isAllowedCrossSite(origin, host))) {
    return true;
  }

  const hosts = (process.env.PROMPTFOO_CSRF_ALLOWED_HOSTS ?? '').split(',');
  if (hosts.some((entry) => stripPort(entry.trim().toLowerCase()) === hostname)) {
    return true;
  }

  // Reuse existing deployments' trusted UI hostnames on same-origin reads.
  for (const allowed of getAllowedOrigins()) {
    try {
      if (new URL(allowed).hostname === hostname) {
        return true;
      }
    } catch {
      // Ignore malformed configured origins.
    }
  }
  return false;
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  const secFetchSite = req.headers['sec-fetch-site'] as string | undefined;
  const origin = req.headers['origin'] as string | undefined;
  // Only trust the Host header — X-Forwarded-Host is attacker-controllable
  // unless a trusted reverse proxy strips/overwrites it.
  const host = req.headers.host || '';
  const safe = SAFE_METHODS.has(req.method);
  // Only exempt health probes. Browser GETs can omit all three headers.
  if (
    safe &&
    req.path === '/health' &&
    secFetchSite === undefined &&
    origin === undefined &&
    req.headers.referer === undefined
  ) {
    return next();
  }
  if (!isAllowedRequestHost(req.headers)) {
    logger.warn('[CSRF] Blocked request with unexpected Host header', {
      method: req.method,
      path: req.path,
      host,
    });
    res.status(403).json({ error: 'Requests must use a local or allowlisted host' });
    return;
  }
  if (safe) {
    return next();
  }

  // Path 1: Browser sent Sec-Fetch-Site (forbidden header, can't be spoofed by JS)
  if (secFetchSite) {
    if (secFetchSite !== 'cross-site') {
      // same-origin, same-site, none — all safe.
      // Note: same-site permits sibling subdomains (e.g., evil.example.com →
      // app.example.com). This is acceptable because same-site already shares
      // cookies, and non-localhost deployments should use a reverse proxy with
      // its own CSRF protection.
      return next();
    }
    // cross-site — check if it's a known-safe cross-site (localhost aliases)
    if (origin && isAllowedCrossSite(origin, host)) {
      return next();
    }
    logger.warn('[CSRF] Blocked cross-site request', {
      method: req.method,
      path: req.path,
      origin,
      host,
      secFetchSite,
    });
    res.status(403).json({ error: 'Cross-site requests are not allowed' });
    return;
  }

  // Path 2: No Sec-Fetch-Site but Origin present (older browser)
  if (origin) {
    try {
      const originHostname = new URL(origin).hostname;
      const targetHostname = stripPort(host);
      if (originHostname === targetHostname) {
        return next();
      }
      if (isAllowedCrossSite(origin, host)) {
        return next();
      }
    } catch {
      // Malformed Origin header — fall through to block
    }
    logger.warn('[CSRF] Blocked cross-origin request', {
      method: req.method,
      path: req.path,
      origin,
      host,
    });
    res.status(403).json({ error: 'Cross-origin requests are not allowed' });
    return;
  }

  // Path 3: No browser headers — non-browser client (curl, scripts, SDKs)
  return next();
}
