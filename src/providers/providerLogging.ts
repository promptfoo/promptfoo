import { isCredentialHeader, REDACTED, sanitizeObject, sanitizeUrl } from '../util/sanitizer';

/**
 * Returns a provider identifier that preserves ordinary URLs while ensuring
 * credential-bearing URLs are safe to log or persist.
 */
export function getSafeProviderId(url: string): string {
  const sanitizedUrl = sanitizeUrl(url);
  return sanitizedUrl === REDACTED ||
    sanitizedUrl.includes(encodeURIComponent(REDACTED)) ||
    sanitizedUrl.includes('***')
    ? sanitizedUrl
    : url;
}

/**
 * Sanitizes provider-owned data before including it in logs or error messages.
 */
export function sanitizeProviderObject(value: unknown, context: string): unknown {
  return sanitizeObject(value, { context });
}

/** Keep authentication headers separate from headers safe to persist in provider config. */
export function splitCredentialHeaders(headers: Record<string, string>) {
  const credentials: Record<string, string> = {};
  const publicHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isCredentialHeader(name, String(value))) {
      credentials[name] = value;
    } else {
      publicHeaders[name] = value;
    }
  }
  return { credentials, publicHeaders };
}
