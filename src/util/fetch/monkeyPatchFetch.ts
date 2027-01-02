import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'util';
import { gzip } from 'zlib';

import { CONSENT_ENDPOINT, EVENTS_ENDPOINT, R_ENDPOINT } from '../../constants';
import { cloudConfig } from '../../globalConfig/cloud';
import logger, { logRequestResponse } from '../../logger';
import { REDACTED, sanitizeUrl, sanitizeUrlForLogging } from '../sanitizer';
import { restrictAuthRedirects, unwrapAuthRedirectError } from './authRedirects';
import type { Dispatcher } from 'undici';

import type { FetchOptions } from './types';

const gzipAsync = promisify(gzip);

export const PROMPTFOO_TEAM_ID_HEADER = 'x-promptfoo-team-id';

function isConnectionError(error: Error) {
  return (
    error instanceof TypeError &&
    error.message === 'fetch failed' &&
    // @ts-expect-error undici error cause
    error.cause?.stack?.includes('internalConnectMultiple')
  );
}

/** Extracts the request URL as a string. A `Request`'s `toString()` is "[object Request]", so read `.url`. */
export function getRequestUrlString(url: string | URL | Request): string {
  return url instanceof Request ? url.url : url.toString();
}

function matchesNoLogUrl(url: string, noLogUrl: string): boolean {
  try {
    const target = new URL(url);
    const excluded = new URL(noLogUrl);
    if (target.origin !== excluded.origin) {
      return false;
    }

    const excludedPath = excluded.pathname.replace(/\/+$/, '');
    return (
      excludedPath === '' ||
      target.pathname === excludedPath ||
      target.pathname.startsWith(`${excludedPath}/`)
    );
  } catch {
    return false;
  }
}

// Caller-defined auth parameter names can be indistinguishable from ordinary query
// fields. Scope only the key name to this request, including retries and cache reads.
const sensitiveQueryKey = new AsyncLocalStorage<string>();

export function withSensitiveQueryKey<T>(name: string, fetchRequest: () => Promise<T>): Promise<T> {
  return sensitiveQueryKey.run(name, fetchRequest);
}

export function getRequestUrlForLog(url: string | URL | Request): string {
  const raw = getRequestUrlString(url);
  const key = sensitiveQueryKey.getStore();
  if (key === undefined) {
    return sanitizeUrlForLogging(raw);
  }
  if (!URL.canParse(raw)) {
    return REDACTED;
  }
  const target = new URL(raw);
  if (target.searchParams.has(key)) {
    target.searchParams.set(key, REDACTED);
  }
  return sanitizeUrlForLogging(target.href);
}

function getSafeProxyForConnectionLog(): string {
  const proxyUrl = process.env.HTTP_PROXY || process.env.HTTPS_PROXY;
  return proxyUrl ? `or Proxy: ${sanitizeUrl(proxyUrl)}` : '';
}

/**
 * Returns true when `url` targets the configured Promptfoo Cloud origin: the public
 * cloud host by default, or the on-prem host when one is configured via
 * `cloudConfig.getApiHost()`. Matching is scheme+host+port exact (`URL.origin`), so
 * look-alike hosts, HTTP downgrades, and different ports never match. Matching is
 * origin-wide — every path on the configured cloud origin is treated as cloud, so the
 * saved token may also reach sibling services hosted on that same origin. Fails closed
 * (returns false) when either URL is unparseable, so a misconfigured host never leaks
 * the token.
 */
export function isPromptfooCloudApiHost(url: string | URL | Request): boolean {
  try {
    const targetUrl = url instanceof Request ? url.url : url.toString();
    return new URL(targetUrl).origin === new URL(cloudConfig.getApiHost()).origin;
  } catch {
    return false;
  }
}

/**
 * Resolves the header name used to carry the Cloud API credential (defaults to
 * `Authorization`, but may be configured to a different name via
 * `promptfoo auth login --auth-header-name` or `PROMPTFOO_CLOUD_AUTH_HEADER`).
 */
export function getCloudAuthHeaderName(): string {
  return cloudConfig.getAuthHeaderName();
}

/**
 * Resolves the auth header value for a request to the configured Promptfoo
 * Cloud origin, or `undefined` when the request is not cloud-bound or no API key is
 * saved. Centralizing this keeps the live request (`monkeyPatchFetch`) and the cache
 * key (`getHeadersForCacheKey` in cache.ts) in lockstep.
 */
export function getCloudBearerToken(url: string | URL | Request): string | undefined {
  if (!isPromptfooCloudApiHost(url)) {
    return undefined;
  }
  const token = cloudConfig.getApiKey();
  return token ? `Bearer ${token}` : undefined;
}

function isPromptfooCloudTaskUrl(url: string | URL | Request): boolean {
  if (!isPromptfooCloudApiHost(url)) {
    return false;
  }

  try {
    const targetUrl = new URL(getRequestUrlString(url));
    const pathname = targetUrl.pathname.replace(/\/+$/, '');
    return pathname.endsWith('/api/v1/task') || pathname.endsWith('/api/v1/task/harmful');
  } catch {
    return false;
  }
}

/** Returns the persisted CLI team for authenticated Cloud task requests. */
export function getCloudTaskTeamId(url: string | URL | Request): string | undefined {
  if (!isPromptfooCloudTaskUrl(url)) {
    return undefined;
  }
  if (!getCloudBearerToken(url)) {
    return undefined;
  }

  const organizationId = cloudConfig.getCurrentOrganizationId();
  return cloudConfig.getCurrentTeamId(organizationId);
}

/**
 * Resolves the caller-supplied headers for a request: the explicit `options.headers` when
 * present, otherwise the headers carried by a `Request` URL.
 *
 * `monkeyPatchFetch`'s only in-repo caller (`fetchWithProxy`) always normalizes headers to
 * a plain object, but the function is exported and typed to accept any `HeadersInit` /
 * `Request`, so the helpers here preserve every shape rather than assuming a `Record`.
 */
function getEffectiveHeaders(
  url: string | URL | Request,
  headers: HeadersInit | undefined,
): HeadersInit | undefined {
  return headers ?? (url instanceof Request ? url.headers : undefined);
}

function hasHeader(headers: HeadersInit | undefined, name: string): boolean {
  return new Headers(headers).has(name);
}

/**
 * Returns `headers` with `name: value` set. Plain objects retain their shape, while a
 * `Headers` instance or `[name, value][]` array is normalized through `Headers` so existing
 * entries are never dropped (a naive object spread would discard them).
 */
function setHeader(headers: HeadersInit | undefined, name: string, value: string): HeadersInit {
  if (headers instanceof Headers || Array.isArray(headers)) {
    const merged = new Headers(headers);
    merged.set(name, value);
    return merged;
  }
  return { ...(headers ?? {}), [name]: value };
}

function usesCustomCloudAuth(
  url: string | URL | Request,
  headers: HeadersInit | undefined,
  explicitCloudAuth = false,
): boolean {
  const effectiveHeaders = new Headers(headers);
  // Explicit validation may use a new token/header before it is saved.
  if (explicitCloudAuth) {
    return Array.from(effectiveHeaders).some(
      ([name, value]) => name !== 'authorization' && /^Bearer\s/i.test(value),
    );
  }
  const headerName = getCloudAuthHeaderName().toLowerCase();
  if (headerName === 'authorization') {
    return false;
  }
  for (const [name, value] of effectiveHeaders) {
    if (name === headerName) {
      // Alternate Cloud endpoints must carry the saved credential.
      return (
        /^Bearer\s/i.test(value) &&
        (isPromptfooCloudApiHost(url) ||
          value.replace(/^Bearer\s+/i, '') === cloudConfig.getApiKey())
      );
    }
  }
  // Include the credential that will be injected when the request is dispatched.
  return Boolean(getCloudBearerToken(url));
}

/** Capture the Cloud redirect policy before any asynchronous work or retry. */
export function preserveCloudAuthRedirects(
  url: string | URL | Request,
  options: FetchOptions = {},
): FetchOptions {
  if (
    options.restrictAuthRedirects ||
    !usesCustomCloudAuth(
      url,
      getEffectiveHeaders(url, options.headers),
      options.skipCloudAuthInjection,
    )
  ) {
    return options;
  }
  return { ...options, restrictAuthRedirects: 'cloud' };
}

/**
 * Enhanced fetch wrapper that adds logging, authentication, error handling, and optional compression
 */
export async function monkeyPatchFetch(
  url: string | URL | Request,
  options?: FetchOptions,
): Promise<Response> {
  const NO_LOG_URLS = [R_ENDPOINT, CONSENT_ENDPOINT, EVENTS_ENDPOINT];
  const urlString = getRequestUrlString(url);
  const callerHeaders = getEffectiveHeaders(url, options?.headers);
  const isSilent = new Headers(callerHeaders).get('x-promptfoo-silent') === 'true';
  const logEnabled = !NO_LOG_URLS.some((logUrl) => matchesNoLogUrl(urlString, logUrl)) && !isSilent;

  const {
    readBody,
    restrictAuthRedirects: restrictRedirects,
    ...opts
  }: FetchOptions & {
    dispatcher?: Pick<Dispatcher, 'dispatch'>;
  } = preserveCloudAuthRedirects(url, options);

  const originalBody = opts.body;

  // Handle compression if requested
  if (options?.compress && opts.body && typeof opts.body === 'string') {
    try {
      const compressed = await gzipAsync(opts.body);
      opts.body = compressed as BodyInit;
      opts.headers = setHeader(getEffectiveHeaders(url, opts.headers), 'Content-Encoding', 'gzip');
    } catch (e) {
      logger.warn(`Failed to compress request body: ${e}`);
    }
  }

  // Inject only at the configured Cloud origin and preserve caller-supplied credentials.
  // Validation/rotation opts out because the candidate token/header may differ from the saved one.
  if (!options?.skipCloudAuthInjection) {
    const cloudAuth = getCloudBearerToken(url);
    if (cloudAuth) {
      const cloudAuthHeaderName = getCloudAuthHeaderName();
      const effectiveHeaders = getEffectiveHeaders(url, opts.headers);
      if (!hasHeader(effectiveHeaders, cloudAuthHeaderName)) {
        opts.headers = setHeader(effectiveHeaders, cloudAuthHeaderName, cloudAuth);
      }
    }

    const cloudTaskTeamId = getCloudTaskTeamId(url);
    const headersWithAuth = getEffectiveHeaders(url, opts.headers);
    if (cloudTaskTeamId && !hasHeader(headersWithAuth, PROMPTFOO_TEAM_ID_HEADER)) {
      opts.headers = setHeader(headersWithAuth, PROMPTFOO_TEAM_ID_HEADER, cloudTaskTeamId);
    }
  }
  if (
    restrictRedirects ||
    usesCustomCloudAuth(
      url,
      getEffectiveHeaders(url, opts.headers),
      options?.skipCloudAuthInjection,
    )
  ) {
    opts.dispatcher = restrictAuthRedirects(
      urlString,
      restrictRedirects ?? 'cloud',
      opts.dispatcher,
    );
  }
  try {
    // biome-ignore lint/style/noRestrictedGlobals: we need raw fetch here
    const response = await fetch(url, opts);

    // A clone can buffer an entire live stream and alter measured chunk timing.
    if (logEnabled && !readBody) {
      void logRequestResponse({
        url: getRequestUrlForLog(urlString),
        requestBody: originalBody,
        requestMethod: opts.method || 'GET',
        response,
      });
    }

    return response;
  } catch (e) {
    if (logEnabled) {
      void logRequestResponse({
        url: getRequestUrlForLog(urlString),
        requestBody: opts.body,
        requestMethod: opts.method || 'GET',
        response: null,
      });
      if (isConnectionError(e as Error)) {
        logger.debug(
          `Connection error, please check your network connectivity to the host: ${getRequestUrlForLog(url)} ${getSafeProxyForConnectionLog()}`,
        );
        throw e;
      }
      const safeUrl = getRequestUrlForLog(urlString);
      const safeError =
        `${JSON.stringify(e, Object.getOwnPropertyNames(e), 2)} ${e instanceof Error ? e.stack : ''}`
          .split(urlString)
          .join(safeUrl);
      logger.debug(`Error in fetch: ${safeError}`);
    }
    throw unwrapAuthRedirectError(e);
  }
}
