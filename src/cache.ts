import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';

import { createCache } from 'cache-manager';
import { createDiskCache } from './cache/storage';
import { getEnvBool, getEnvInt, getEnvString } from './envars';
import logger from './logger';
import { getRequestTimeoutMs, throwIfAborted, waitForPromiseWithAbort } from './providers/shared';
import { getConfigDirectoryPath } from './util/config/manage';
import { sha256 } from './util/createHash';
import { isAbortError, isTransientConnectionError } from './util/fetch/errors';
import { fetchWithRetries, getFetchWithProxyHeaders } from './util/fetch/index';
import {
  getCloudAuthHeaderName,
  getCloudBearerToken,
  getCloudTaskTeamId,
  getRequestUrlForLog,
  PROMPTFOO_TEAM_ID_HEADER,
  preserveCloudAuthRedirects,
  withSensitiveQueryKey,
} from './util/fetch/monkeyPatchFetch';
import { getEffectiveRequestSignal } from './util/fetch/requestSignal';
import { ResponseBodyTimeoutError, readWithResponseDeadline } from './util/fetch/responseDeadline';
import { recordHeaderReceipt } from './util/fetch/responseHeadersObserver';
import { getFetchRetryContextMaxRetries } from './util/fetch/retryContext';
import {
  hasUrlUserinfo,
  isCacheableNonCredentialHeader,
  isCredentialHeader,
  isSecretEnvVarName,
  isSecretField,
  looksLikeSecret,
  sanitizeUrlForLogging,
} from './util/sanitizer';
import { sleep } from './util/time';
import type { Cache } from 'cache-manager';

import type { CacheOptions } from './types/cache';
import type { FetchRateLimitObservation } from './util/fetch/index';
import type { FetchOptions } from './util/fetch/types';

const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Compact JWT (three segments) and JWE (five segments, including an empty
// encrypted-key segment for direct encryption) serializations. The base64url
// header of a JSON object begins with `e`, while a header with leading JSON
// whitespace begins with `I` (space), `C` (tab/LF), or `D` (CR); decode and
// parse candidates instead of matching `eyJ` only.
const JOSE_CANDIDATE_RE =
  /(?<![A-Za-z0-9_-])[eICD][A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
const MAX_JOSE_HEADER_B64_LENGTH = 4096;

function isCompactJoseToken(token: string): boolean {
  const headerEnd = token.indexOf('.');
  if (headerEnd <= 0 || headerEnd > MAX_JOSE_HEADER_B64_LENGTH) {
    return false;
  }
  try {
    const header: unknown = JSON.parse(
      Buffer.from(token.slice(0, headerEnd), 'base64url').toString('utf8'),
    );
    return (
      header !== null &&
      typeof header === 'object' &&
      !Array.isArray(header) &&
      typeof (header as { alg?: unknown }).alg === 'string' &&
      (header as { alg: string }).alg.length > 0
    );
  } catch {
    return false;
  }
}

function containsCompactJoseToken(text: string): boolean {
  for (const [token] of text.matchAll(JOSE_CANDIDATE_RE)) {
    if (isCompactJoseToken(token)) {
      return true;
    }
  }
  return false;
}

const CURL_HEADER_ARG_RE =
  /(?:^|[\s;|&])(?:--(?:proxy-)?header(?:[ \t]+|=)|-H(?:[ \t]+|=|(?=[^\s=])))(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g;
// Curl options that take credentials or passphrases as an argument. Their
// values must never reach a persistent cache key, even as a hash.
const CURL_LONG_CREDENTIAL_OPTION_RE =
  /^(?:--(?:proxy-)?(?:user|cert|pass|tlspassword|tlsuser)|--(?:oauth2-bearer|cookie))(?:=|$)/;
const CURL_LONG_HEADER_OPTION_RE = /^--(?:proxy-)?header(?:=(.*))?$/s;
const CURL_LONG_PROXY_OPTION_RE = /^--(?:pre)?proxy(?:=(.*))?$/s;
const CURL_URL_OPTION_RE = /^--url(?:=(.*))?$/s;
// Long curl options that consume the next token as their argument. Kept
// explicit so option values containing `@` (data, user agent, etc.) are not
// mistaken for scheme-less destination URLs. See `curl --help all`.
const CURL_LONG_OPTIONS_WITH_ARGUMENT = new Set(
  '--abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath --cert --cert-type --ciphers --config --connect-timeout --connect-to --continue-at --cookie --cookie-jar --create-file-mode --crlfile --curves --data --data-ascii --data-binary --data-raw --data-urlencode --delegation --dns-interface --dns-ipv4-addr --dns-ipv6-addr --dns-servers --doh-url --dump-header --ech --egd-file --engine --etag-compare --etag-save --expect100-timeout --form --form-string --ftp-account --ftp-alternative-to-user --ftp-method --ftp-port --ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms --haproxy-clientip --header --help --hostpubmd5 --hostpubsha256 --hsts --interface --ip-tos --ipfs-gateway --json --keepalive-cnt --keepalive-time --key --key-type --knownhosts --krb --libcurl --limit-rate --local-port --login-options --mail-auth --mail-from --mail-rcpt --max-filesize --max-redirs --max-time --netrc-file --noproxy --oauth2-bearer --output --output-dir --parallel-max --parallel-max-host --pass --pinnedpubkey --preproxy --proto --proto-default --proto-redir --proxy --proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers --proxy-crlfile --proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name --proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword --proxy-tlsuser --proxy-user --proxy1.0 --pubkey --quote --random-file --range --rate --referer --request --request-target --resolve --retry --retry-delay --retry-max-time --sasl-authzid --service-name --sigalgs --socks4 --socks4a --socks5 --socks5-gssapi-service --socks5-hostname --speed-limit --speed-time --ssl-sessions --stderr --telnet-option --tftp-blksize --time-cond --tls-max --tls13-ciphers --tlsauthtype --tlspassword --tlsuser --trace --trace-ascii --trace-config --unix-socket --upload-file --upload-flags --url --url-query --user --user-agent --variable --vlan-priority --write-out'.split(
    ' ',
  ),
);
// Short curl options that consume the rest of the token (or the next token) as
// their argument. Used to parse bundled short options such as `-sSuuser:pass`
// without misreading an earlier option's argument as another flag.
const CURL_SHORT_OPTIONS_WITH_ARGUMENT = new Set('AcCdDeEFHKmoPQrTtwxXyYz');
const SHELL_SEGMENT_OPERATOR_TOKENS = new Set(['|', '||', '&&', ';', '&', '(', ')']);
// Exec vars can hold only the argument fragment while the command lives in the
// provider config, so also recognize a credential option at the start.
const LEADING_CURL_CREDENTIAL_OPTION_RE =
  /^[ \t]*(?:(?:--(?:proxy-)?(?:user|cert|pass|tlspassword|tlsuser)|--(?:oauth2-bearer|cookie))(?:[ \t]+|=)|-[uUb](?:[ \t]+|=)|-E(?:[ \t]+|=|[^\s]*:[^\s]*))/;
const LEADING_CURL_PROXY_OPTION_RE = /^[ \t]*(?:--(?:pre)?proxy(?:=|[ \t]|$)|-x)/;
const SHELL_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPER_COMMANDS = new Set([
  'command',
  'doas',
  'env',
  'exec',
  'nohup',
  'nice',
  'sudo',
  'time',
  'xargs',
]);

function isShellSegmentSeparator(text: string, index: number): boolean {
  const char = text[index];
  if (char === '\n' || char === ';' || char === '|' || char === '(' || char === ')') {
    return true;
  }
  if (char !== '&') {
    return false;
  }
  const previous = text[index - 1];
  return previous !== '>' && previous !== '<' && text[index + 1] !== '>';
}

function tokenizeShellSegments(text: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let tokenStarted = false;
  let quote: '"' | "'" | null = null;

  const pushToken = () => {
    if (tokenStarted) {
      tokens.push(current);
      current = '';
      tokenStarted = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
      } else {
        current += char;
        tokenStarted = true;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '\\' && i + 1 < text.length) {
        const next = text[++i];
        if (next !== '\n') {
          current += next;
          tokenStarted = true;
        }
      } else if (char === '"') {
        quote = null;
      } else {
        current += char;
        tokenStarted = true;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (char === '\\' && i + 1 < text.length) {
      const next = text[++i];
      if (next === '\r' && text[i + 1] === '\n') {
        i++;
      } else if (next !== '\n') {
        current += next;
        tokenStarted = true;
      }
      continue;
    }
    if (isShellSegmentSeparator(text, i)) {
      pushSegment();
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      pushToken();
      continue;
    }
    current += char;
    tokenStarted = true;
  }
  pushSegment();
  return segments;
}

function commandBasename(token: string): string {
  return token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1);
}

function isCurlCommandToken(token: string): boolean {
  const base = commandBasename(token);
  return base === 'curl' || base === 'curl.exe';
}

function isSensitiveCurlHeaderArgument(argument: string): boolean {
  let text = argument.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  const colonIndex = text.indexOf(':');
  if (colonIndex <= 0) {
    return false;
  }
  const name = text.slice(0, colonIndex).trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
    return false;
  }
  const value = text.slice(colonIndex + 1).trim();
  return (
    isCredentialHeader(name, value) ||
    ((name.includes('-') || name.includes('_')) && !isCacheableNonCredentialHeader(name))
  );
}

function hasSchemeLessUrlUserinfo(text: string): boolean {
  let userinfoLength = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const code = char.charCodeAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    if (char === '/' || char === '?' || char === '#') {
      return false;
    }
    if (char === '@' && userinfoLength > 0) {
      return true;
    }
    userinfoLength++;
  }
  return false;
}

/**
 * Curl accepts both proxies and destination URLs without a leading scheme:
 * `[user:password@]host[:port][/path]`. Stop at the first path/query/fragment
 * character so an `@` in a path is not mistaken for userinfo; scheme-bearing
 * URLs are handled by `hasUrlUserinfo`.
 */
function hasCurlUrlCredentials(argument: string): boolean {
  let text = argument.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (hasUrlUserinfo(text)) {
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return false;
  }
  return hasSchemeLessUrlUserinfo(text);
}

function curlOptionConsumesNextArgument(token: string): boolean {
  if (token.startsWith('--')) {
    return !token.includes('=') && CURL_LONG_OPTIONS_WITH_ARGUMENT.has(token);
  }
  if (!token.startsWith('-') || token.length < 2) {
    return false;
  }
  for (let i = 1; i < token.length; i++) {
    const flag = token[i];
    if (flag === 'u' || flag === 'U' || flag === 'b' || flag === 'E') {
      return false;
    }
    if (flag === 'x' || flag === 'H' || CURL_SHORT_OPTIONS_WITH_ARGUMENT.has(flag)) {
      return i === token.length - 1;
    }
  }
  return false;
}

function isCurlCredentialOptionToken(token: string, nextToken?: string): boolean {
  const proxyMatch = CURL_LONG_PROXY_OPTION_RE.exec(token);
  if (proxyMatch) {
    return hasCurlUrlCredentials(proxyMatch[1] ?? nextToken ?? '');
  }
  const headerMatch = CURL_LONG_HEADER_OPTION_RE.exec(token);
  if (headerMatch) {
    return isSensitiveCurlHeaderArgument(headerMatch[1] ?? nextToken ?? '');
  }
  const urlMatch = CURL_URL_OPTION_RE.exec(token);
  if (urlMatch) {
    return hasCurlUrlCredentials(urlMatch[1] ?? nextToken ?? '');
  }
  if (CURL_LONG_CREDENTIAL_OPTION_RE.test(token)) {
    return true;
  }
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) {
    return false;
  }
  for (let i = 1; i < token.length; i++) {
    const flag = token[i];
    if (flag === 'u' || flag === 'U' || flag === 'b' || flag === 'E') {
      return true;
    }
    if (flag === 'x') {
      const attached = token.slice(i + 1);
      return hasCurlUrlCredentials(attached || nextToken || '');
    }
    if (flag === 'H') {
      const attached = token.slice(i + 1);
      return isSensitiveCurlHeaderArgument(attached || nextToken || '');
    }
    if (CURL_SHORT_OPTIONS_WITH_ARGUMENT.has(flag)) {
      return false;
    }
  }
  return false;
}

function tokensHaveCurlCredentialOption(tokens: string[]): boolean {
  let start = 0;
  while (start < tokens.length && SHELL_ENV_ASSIGNMENT_RE.test(tokens[start])) {
    start++;
  }
  if (start >= tokens.length) {
    return false;
  }
  const command = tokens[start];
  let curlIndex = -1;
  if (isCurlCommandToken(command)) {
    curlIndex = start;
  } else if (SHELL_WRAPPER_COMMANDS.has(commandBasename(command))) {
    for (let i = start + 1; i < tokens.length; i++) {
      if (isCurlCommandToken(tokens[i])) {
        curlIndex = i;
        break;
      }
    }
  }
  if (curlIndex < 0) {
    return false;
  }
  for (let i = curlIndex + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (isCurlCredentialOptionToken(token, tokens[i + 1])) {
      return true;
    }
    if (token === '--') {
      return tokens.slice(i + 1).some(hasCurlUrlCredentials);
    }
    if (curlOptionConsumesNextArgument(token)) {
      i++;
      continue;
    }
    if (!token.startsWith('-') && hasCurlUrlCredentials(token)) {
      return true;
    }
  }
  return false;
}

function argvHasCurlCredentialOption(argv: string[]): boolean {
  // Argv elements are literal arguments, not shell source: keep newlines and
  // other characters inside one element intact. Only explicit shell operator
  // tokens (for argv arrays that model a pipeline) split segments.
  let segment: string[] = [];
  for (const token of argv) {
    if (SHELL_SEGMENT_OPERATOR_TOKENS.has(token)) {
      if (tokensHaveCurlCredentialOption(segment)) {
        return true;
      }
      segment = [];
      continue;
    }
    segment.push(token);
  }
  return tokensHaveCurlCredentialOption(segment);
}

function hasCurlCredentialOption(text: string): boolean {
  if (LEADING_CURL_CREDENTIAL_OPTION_RE.test(text)) {
    return true;
  }
  if (LEADING_CURL_PROXY_OPTION_RE.test(text)) {
    const [segment] = tokenizeShellSegments(text);
    if (segment?.length && isCurlCredentialOptionToken(segment[0], segment[1])) {
      return true;
    }
  }
  if (!text.includes('curl')) {
    return false;
  }
  return tokenizeShellSegments(text).some(tokensHaveCurlCredentialOption);
}

function decodeJsonUnicodeEscapes(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}
const HTTP_START_LINE_RE =
  /^(?:[A-Z]+[ \t]+\S+[ \t]+HTTP\/\d(?:\.\d)?|HTTP\/\d(?:\.\d)?[ \t]+\d{3}(?:[ \t][^\r\n]*)?)$/;

function buildLineWhitespaceBoundaries(text: string) {
  const starts: number[] = [];
  const whitespaceEnds: number[] = [];
  let start = 0;
  while (true) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    let whitespaceEnd = start;
    while (whitespaceEnd < end) {
      const code = text.charCodeAt(whitespaceEnd);
      if (code !== 32 && code !== 9) {
        break;
      }
      whitespaceEnd++;
    }
    starts.push(start);
    whitespaceEnds.push(whitespaceEnd);
    if (newline < 0) {
      break;
    }
    start = newline + 1;
  }
  return { starts, whitespaceEnds };
}

/**
 * Precomputes curl header argument spans and HTTP header-block offsets once
 * per scanned string so header checks stay linear instead of rescanning the
 * whole input for every candidate match.
 */
function createHeaderAssignmentContextChecker(text: string) {
  let curlSpans: Array<readonly [number, number]> | undefined;
  if (text.includes('curl')) {
    curlSpans = [];
    for (const match of text.matchAll(CURL_HEADER_ARG_RE)) {
      const start = match.index ?? 0;
      curlSpans.push([start, start + match[0].length]);
    }
  }

  const firstLineEnd = text.indexOf('\n');
  const hasNewline = firstLineEnd >= 0;
  let lineStarts: number[] | undefined;
  let lineWhitespaceEnds: number[] | undefined;
  let validHttpStart = false;
  let headerBlockInvalidFrom = Number.POSITIVE_INFINITY;
  if (hasNewline) {
    const requestLine = text.slice(0, firstLineEnd).replace(/\r$/, '');
    validHttpStart = HTTP_START_LINE_RE.test(requestLine);
    if (validHttpStart) {
      const rest = text.slice(firstLineEnd + 1);
      // A blank line ends the header block; do not treat body text as headers.
      const blankLine = /^[ \t]*\r?\n/.exec(rest) ?? /\r?\n[ \t]*\r?\n/.exec(rest);
      if (blankLine) {
        headerBlockInvalidFrom = firstLineEnd + 1 + blankLine.index + blankLine[0].length;
      }
    }
  }

  const isCurlHeaderArgument = (index: number) => {
    if (!curlSpans || curlSpans.length === 0) {
      return false;
    }
    let low = 0;
    let high = curlSpans.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const [start, end] = curlSpans[mid];
      if (index < start) {
        high = mid - 1;
      } else if (index >= end) {
        low = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  };

  // Precompute every line's first non-whitespace offset so each candidate
  // header check is O(1) instead of rescanning the line's leading whitespace.
  const getLine = (index: number) => {
    if (!lineStarts || !lineWhitespaceEnds) {
      ({ starts: lineStarts, whitespaceEnds: lineWhitespaceEnds } =
        buildLineWhitespaceBoundaries(text));
    }
    let low = 0;
    let high = lineStarts.length - 1;
    let lineIndex = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineStarts[mid] <= index) {
        lineIndex = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return { start: lineStarts[lineIndex], whitespaceEnd: lineWhitespaceEnds[lineIndex] };
  };

  const isHttpHeaderLine = (index: number) => {
    if (!hasNewline || !validHttpStart) {
      return false;
    }
    const line = getLine(index);
    if (line.start <= firstLineEnd || line.start >= headerBlockInvalidFrom) {
      return false;
    }
    return index <= line.whitespaceEnd;
  };

  const isStandaloneCustomHeader = (index: number, name: string) =>
    /^x[-_]/i.test(name) && /^\s*$/.test(text.slice(0, index));

  return (index: number, name: string) =>
    isCurlHeaderArgument(index) || isHttpHeaderLine(index) || isStandaloneCustomHeader(index, name);
}

function isUuidShape(value: string): boolean {
  return UUID_SHAPE_RE.test(value);
}

let cacheInstance: Cache | undefined;
const namespacedCacheInstances = new Map<string, Cache>();
let cacheClearGeneration = 0;

// The CLI and the public ESM/CJS entry points can load separate copies of this
// module. Share only the async policy, not cache instances or module defaults,
// so providers loaded by extension hooks observe the evaluation's cache policy.
const CACHE_ENABLED_CONTEXT = Symbol.for('promptfoo.cache.enabledContext.v1');
const CACHE_NAMESPACE_CONTEXT = Symbol.for('promptfoo.cache.namespaceContext.v1');
const cacheContextGlobal = globalThis as typeof globalThis & {
  [CACHE_ENABLED_CONTEXT]?: AsyncLocalStorage<{ enabled: boolean }>;
  [CACHE_NAMESPACE_CONTEXT]?: AsyncLocalStorage<{ namespace: string }>;
};
const cacheEnabledStorage = (cacheContextGlobal[CACHE_ENABLED_CONTEXT] ??= new AsyncLocalStorage<{
  enabled: boolean;
}>());

const cacheNamespaceStorage = (cacheContextGlobal[CACHE_NAMESPACE_CONTEXT] ??=
  new AsyncLocalStorage<{
    namespace: string;
  }>());

let enabled = getEnvBool('PROMPTFOO_CACHE_ENABLED', true);

const cacheType =
  getEnvString('PROMPTFOO_CACHE_TYPE') || (getEnvString('NODE_ENV') === 'test' ? 'memory' : 'disk');

/** Default cache TTL: 14 days in seconds */
const DEFAULT_CACHE_TTL_SECONDS = 60 * 60 * 24 * 14;

/**
 * Get the cache TTL in milliseconds.
 * Reads from PROMPTFOO_CACHE_TTL environment variable (in seconds) or uses default.
 */
export function getCacheTtlMs(): number {
  return getEnvInt('PROMPTFOO_CACHE_TTL', DEFAULT_CACHE_TTL_SECONDS) * 1000;
}

/**
 * Resolve the on-disk cache directory from configuration.
 *
 * Independent of whether caching is currently enabled so maintenance
 * operations (such as clearing) can still reach persisted responses.
 */
function getCacheDirectory() {
  return getEnvString('PROMPTFOO_CACHE_PATH') || path.join(getConfigDirectoryPath(), 'cache');
}

/**
 * Get the cache instance with optional namespace isolation.
 *
 * @returns The current cache instance (namespace-aware if inside withCacheNamespace)
 *
 * @example
 * ```typescript
 * import { cache } from 'promptfoo';
 *
 * const cacheInstance = cache.getCache();
 * const value = await cacheInstance.get('my-key');
 * ```
 */
export function getCache() {
  const namespace = cacheNamespaceStorage.getStore()?.namespace;
  if (namespace) {
    return getNamespacedCache(namespace);
  }
  return getCacheInstance();
}

function getCacheInstance() {
  if (!cacheInstance) {
    let cachePath = '';
    let diskCache: Cache | undefined;

    if (cacheType === 'disk' && enabled) {
      cachePath = getCacheDirectory();

      if (!fs.existsSync(cachePath)) {
        logger.info(`Creating cache folder at ${cachePath}.`);
        fs.mkdirSync(cachePath, { recursive: true });
      }

      const newCacheFile = path.join(cachePath, 'cache.json');

      try {
        diskCache = createDiskCache(newCacheFile, getCacheTtlMs());
      } catch (err) {
        logger.warn(
          `[Cache] Failed to initialize disk cache: ${(err as Error).message}. ` +
            `Using memory cache instead.`,
        );
        // Falls through to memory cache
      }
    }

    cacheInstance =
      diskCache ??
      createCache({
        ttl: getCacheTtlMs(),
        refreshThreshold: 0, // Disable background refresh
      });
    const clear = cacheInstance.clear.bind(cacheInstance);
    cacheInstance.clear = async () => {
      const result = await clear();
      cacheClearGeneration += 1;
      return result;
    };
  }
  return cacheInstance;
}

function getNamespacedCache(namespace: string) {
  const cachedNamespaceInstance = namespacedCacheInstances.get(namespace);
  if (cachedNamespaceInstance) {
    return cachedNamespaceInstance;
  }

  const cache = getCacheInstance();
  const namespacedCache = {
    ...cache,
    get: (key: string) => cache.get(getScopedCacheKey(key, namespace)),
    set: (key: string, value: unknown, ttl?: number) =>
      cache.set(getScopedCacheKey(key, namespace), value, ttl),
    del: (key: string) => cache.del(getScopedCacheKey(key, namespace)),
    mget: <T>(keys: string[]) =>
      cache.mget<T>(keys.map((key) => getScopedCacheKey(key, namespace))),
    mset: async <T>(list: Array<{ key: string; value: T; ttl?: number }>) => {
      const scopedList = list.map(({ key, value, ttl }) => ({
        key: getScopedCacheKey(key, namespace),
        value,
        ttl,
      }));
      const savedList = await cache.mset<T>(scopedList);
      return (savedList ?? scopedList).map(({ key, value, ttl }) => ({
        key: getUnscopedCacheKey(key, namespace),
        value,
        ttl,
      }));
    },
    mdel: (keys: string[]) => cache.mdel(keys.map((key) => getScopedCacheKey(key, namespace))),
    ttl: (key: string) => cache.ttl(getScopedCacheKey(key, namespace)),
    clear: () => clearNamespacedCache(cache, namespace),
    wrap: (...args: Parameters<Cache['wrap']>) =>
      cache.wrap(
        getScopedCacheKey(args[0] as string, namespace),
        ...(args.slice(1) as Parameters<Cache['wrap']> extends [string, ...infer Rest]
          ? Rest
          : never),
      ),
  } as Cache;

  namespacedCacheInstances.set(namespace, namespacedCache);
  return namespacedCache;
}

function getCurrentCacheNamespace() {
  return cacheNamespaceStorage.getStore()?.namespace;
}

function currentNamespaceIncludesRepeatIndex(repeatIndex: number) {
  const namespaceParts = getCurrentCacheNamespace()?.split(':') ?? [];
  return namespaceParts.some(
    (part, index) => part === 'repeat' && namespaceParts[index + 1] === String(repeatIndex),
  );
}

function shouldApplyRepeatCacheSuffix(repeatIndex?: number) {
  return (
    repeatIndex != null && repeatIndex > 0 && !currentNamespaceIncludesRepeatIndex(repeatIndex)
  );
}

export function getScopedCacheKey(cacheKey: string, namespace = getCurrentCacheNamespace()) {
  return namespace ? `${namespace}:${cacheKey}` : cacheKey;
}

export function getCacheClearGeneration() {
  return cacheClearGeneration;
}

function getUnscopedCacheKey(cacheKey: string, namespace: string) {
  const namespacePrefix = `${namespace}:`;
  return cacheKey.startsWith(namespacePrefix) ? cacheKey.slice(namespacePrefix.length) : cacheKey;
}

async function clearNamespacedCache(cache: Cache, namespace: string) {
  const namespacePrefix = `${namespace}:`;

  for (const store of cache.stores) {
    if (!store.iterator) {
      throw new Error(
        `[Cache] Cannot clear namespace ${namespace} because a cache store does not support key iteration.`,
      );
    }

    const keysToDelete: string[] = [];
    for await (const [key] of store.iterator(undefined)) {
      if (typeof key === 'string' && key.startsWith(namespacePrefix)) {
        keysToDelete.push(key);
      }
    }

    if (keysToDelete.length === 0) {
      continue;
    }

    try {
      if (store.deleteMany) {
        await store.deleteMany(keysToDelete);
      } else {
        await Promise.all(keysToDelete.map((key) => store.delete(key)));
      }
    } catch (err) {
      throw new Error(
        `[Cache] Failed to clear ${keysToDelete.length} keys for namespace "${namespace}": ${(err as Error).message}`,
      );
    }
  }

  cacheClearGeneration += 1;
  return true;
}

/**
 * Run a function with isolated cache namespace.
 *
 * All cache operations within the function will be scoped to the namespace,
 * preventing cache collisions between different test runs or environments.
 *
 * @param namespace Namespace prefix for cache keys (undefined = no namespace)
 * @param fn Async function to run with the namespace
 *
 * @returns Result of the function
 *
 * @example
 * ```typescript
 * import { cache, evaluate } from 'promptfoo';
 *
 * // Run v1 and v2 evals with separate caches
 * const v1Results = await cache.withCacheNamespace('v1', async () => {
 *   return evaluate(testSuiteV1);
 * });
 *
 * const v2Results = await cache.withCacheNamespace('v2', async () => {
 *   return evaluate(testSuiteV2);
 * });
 * ```
 */
export function withCacheNamespace<T>(namespace: string | undefined, fn: () => Promise<T>) {
  if (!namespace) {
    return fn();
  }

  const parentNamespace = getCurrentCacheNamespace();
  if (parentNamespace === namespace) {
    return fn();
  }

  const scopedNamespace = parentNamespace ? `${parentNamespace}:${namespace}` : namespace;
  return cacheNamespaceStorage.run({ namespace: scopedNamespace }, fn);
}

export function withCacheEnabled<T>(enabledOverride: boolean | undefined, fn: () => Promise<T>) {
  if (enabledOverride === undefined) {
    return fn();
  }

  return cacheEnabledStorage.run({ enabled: enabledOverride }, fn);
}

function getEffectiveCacheEnabled() {
  return cacheEnabledStorage.getStore()?.enabled ?? enabled;
}

export type FetchWithCacheResult<T> = {
  data: T;
  cached: boolean;
  /** Another concurrent caller owns the upstream request that produced this response. */
  coalesced?: boolean;
  status: number;
  statusText: string;
  headers?: Record<string, string>;
  latencyMs?: number;
  deleteFromCache?: () => Promise<void>;
  updateCache?: (
    data: unknown,
    status: number,
    statusText: string,
    headers?: Record<string, string>,
  ) => Promise<void>;
};

type SerializedFetchResponse = string;

type PreparedFetchResponse = {
  receivedAt: number;
  response: SerializedFetchResponse;
  cacheable: boolean;
};

type InflightFetchResponse = {
  response: Promise<PreparedFetchResponse>;
  publication: Promise<void>;
  rateLimitBackoff: {
    observers: Set<(observation: FetchRateLimitObservation) => void>;
    latest?: FetchRateLimitObservation;
  };
};

const inflightFetchResponses = new Map<string, InflightFetchResponse>();
const claimedCacheKeys = new Set<string>();
const IGNORED_FETCH_CACHE_OPTION_KEYS = new Set(['method', 'signal']);
const IGNORED_FETCH_CACHE_HEADERS = new Set(['traceparent', 'tracestate']);
const FETCH_CACHE_SECRET_HMAC_CONTEXT = 'promptfoo:fetch-cache-secret-key';
// A fixed, compiled-in salt (NOT a secret). It must be deterministic across
// processes so that a request carrying a static secret — or a binary body —
// hashes to the same on-disk cache key on every run and stays cacheable. A
// per-process random key broke that: each `promptfoo eval` run produced a new
// key and re-hit the upstream endpoint. The salt only domain-separates the
// one-way HMAC so raw secrets are never written into the cache key; it does not
// need to be unpredictable, and this matches the pre-existing (pre-isolation)
// behavior of hashing the value directly.
const FETCH_CACHE_SECRET_HMAC_SALT = 'promptfoo:fetch-cache-secret-hmac-salt:v1';
const abortSignalIds = new WeakMap<AbortSignal, number>();
let nextAbortSignalId = 0;

function fingerprintFetchCacheSecret(value: string) {
  return {
    __promptfooSecretFingerprint: crypto
      .createHmac('sha256', FETCH_CACHE_SECRET_HMAC_SALT)
      .update(FETCH_CACHE_SECRET_HMAC_CONTEXT)
      .update('\0')
      .update(value)
      .digest('hex'),
  };
}

function isSensitiveFetchCacheString(value: string, fieldName?: string) {
  return (fieldName && isSecretField(fieldName)) || looksLikeSecret(value);
}

function getStringForFetchCacheKey(value: string, fieldName?: string): unknown {
  if (isSensitiveFetchCacheString(value, fieldName)) {
    return fingerprintFetchCacheSecret(value);
  }
  return value;
}

function hasSensitiveJsonValue(value: unknown, fieldName?: string): boolean {
  if (typeof value === 'string') {
    return isSensitiveFetchCacheString(value, fieldName);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSensitiveJsonValue(item, fieldName));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, nestedValue]) =>
      hasSensitiveJsonValue(nestedValue, key),
    );
  }
  return false;
}

function decodeFormComponent(component: string): string {
  try {
    return decodeURIComponent(component.replace(/\+/g, ' '));
  } catch {
    // Match URLSearchParams: decode valid escapes and keep malformed ones literal.
    return new URLSearchParams(`value=${component}`).get('value') ?? component;
  }
}

function hasSensitiveFormValue(text: string, fieldName: string, depth: number): boolean {
  // Form bodies can carry URL-encoded JSON whose credential fields are invisible
  // to the raw-text checks. Oversized form-like candidates already bypass the cache.
  if (!text.includes('=') || text.length > 16_384) {
    return false;
  }
  for (const segment of text.split(/[?&;#]/)) {
    const equalsIndex = segment.indexOf('=');
    if (equalsIndex < 0) {
      continue;
    }
    const rawKey = segment.slice(0, equalsIndex);
    const rawValue = segment.slice(equalsIndex + 1);
    const key = decodeFormComponent(rawKey);
    if (hasSensitiveCacheValue(key, '', depth + 1)) {
      return true;
    }
    if (!rawValue) {
      continue;
    }
    const value = decodeFormComponent(rawValue);
    // Apply decoded field-name context even when the value spelling is unchanged,
    // but do not re-parse unchanged plain text as another form body.
    if (hasSensitiveCacheValue(value, key || fieldName, depth + 1, value === rawValue)) {
      return true;
    }
  }
  return false;
}

function isShortBasicCredentialToken(token: string): boolean {
  if (token.length < 4 || token.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(token)) {
    return false;
  }
  const decoded = Buffer.from(token, 'base64').toString('latin1');
  return /^[^\x00-\x1f\x7f:]+:[^\x00-\x1f\x7f]*$/.test(decoded);
}

function hasSensitiveCacheText(
  text: string,
  fieldName: string,
  depth: number,
  skipForm: boolean,
): boolean {
  // Form and query keys in arbitrary text can make URL sanitization costly.
  // Skip the cache instead of partially scanning an oversized candidate.
  if (
    text.length > 16_384 &&
    (text.includes('=') || (text.includes('?') && (text.startsWith('/') || URL.canParse(text))))
  ) {
    return true;
  }
  if (!skipForm && hasSensitiveFormValue(text, fieldName, depth)) {
    return true;
  }
  if (hasUrlUserinfo(text)) {
    return true;
  }
  if (hasCurlCredentialOption(text)) {
    return true;
  }
  if (
    looksLikeSecret(text) ||
    containsCompactJoseToken(text) ||
    text.includes('PRIVATE KEY-----') ||
    /\bBearer\s+\S|\bBasic\s+\S{20}/i.test(text)
  ) {
    return true;
  }
  // Short Basic credentials still encode "user:password". Validate that the
  // token decodes to printable credential text so phrases such as
  // "Basic Options" are not mistaken for credentials.
  for (const [, token] of text.matchAll(/\bbasic\s+["']?([\w+/=-]{1,19})/gi)) {
    if (isShortBasicCredentialToken(token)) {
      return true;
    }
  }
  // Scan whole words once. Key assignments and HTTP headers can carry
  // short credentials that don't look like tokens on their own.
  for (const [, word, assignment] of text.matchAll(/([\w-]+)(["']?\s*[:=])?/g)) {
    if (looksLikeSecret(word) || (assignment && isSecretEnvVarName(word.replace(/-/g, '_')))) {
      return true;
    }
  }
  // Raw HTTP text can carry credentials in headers whose names are not
  // secret-named env vars (for example X-Honeycomb-Team or a custom auth
  // header). Apply the credential-header checks used for header records.
  // The pattern starts at the header name (with a lookbehind for the separator)
  // instead of consuming leading whitespace first, and reads the value in a
  // lookahead so subsequent headers on the same line are still inspected.
  let headerContextChecker: ReturnType<typeof createHeaderAssignmentContextChecker> | undefined;
  for (const match of text.matchAll(
    /(?:(?<=-H)|(?<![^\s"'([{,;]))([A-Za-z][A-Za-z0-9_-]*)[ \t]*:[ \t]*(?=["']?([^\r\n"']{0,512}))/g,
  )) {
    const [, name, value] = match;
    const index = match.index ?? 0;
    headerContextChecker ??= createHeaderAssignmentContextChecker(text);
    const headerContext = headerContextChecker(index, name);
    const isProseLabel =
      (name.includes('-') || name.includes('_')) && !isHeaderShapedField(name) && !headerContext;
    if (!isProseLabel && isCredentialHeader(name, value)) {
      return true;
    }
    // Unknown custom headers can carry opaque credentials, but only reject
    // them in header contexts so prose labels such as `response_format: JSON`
    // or `max_tokens: 100` remain cacheable.
    if (
      (name.includes('-') || name.includes('_')) &&
      !isCacheableNonCredentialHeader(name) &&
      headerContext
    ) {
      return true;
    }
  }
  // Apply the identifier exception per match, including script extensions.
  for (const [token] of text.matchAll(/\b[a-z][a-z0-9]{1,15}_[\w.-]{20,}/gi)) {
    if (!/^[a-z]{1,19}(?:_[a-z]{1,19})+(?:\.[a-z]{1,5})?\.?$/.test(token)) {
      return true;
    }
  }
  // Logging masks UUID path segments. A bare UUID under a non-secret ID
  // field isn't a URL. Use the same version-agnostic UUID shape as the log
  // redactor so UUIDv7 identifiers stay cacheable. Retain the stricter checks
  // for paths and JWTs.
  const isIdUuid = /id$/i.test(fieldName) && isUuidShape(text);
  return !isIdUuid && sanitizeUrlForLogging(text) !== text;
}

const JSON_TOKEN_RE =
  /"(?:\\.|[^"\\])*"|[{}\[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * JSON.parse keeps only the last duplicate property, dropping earlier values before
 * callers can inspect them. Walk the already-valid JSON once to catch duplicate keys.
 */
function hasDuplicateJsonKeys(text: string): boolean {
  type Frame = { type: 'object'; keys: Set<string>; expectKey: boolean } | { type: 'array' };
  const stack: Frame[] = [];
  for (const [token] of text.matchAll(JSON_TOKEN_RE)) {
    const top = stack[stack.length - 1];
    if (token === '{') {
      stack.push({ type: 'object', keys: new Set(), expectKey: true });
    } else if (token === '[') {
      stack.push({ type: 'array' });
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token === ',') {
      if (top?.type === 'object') {
        top.expectKey = true;
      }
    } else if (token === ':') {
      if (top?.type === 'object') {
        top.expectKey = false;
      }
    } else if (token.startsWith('"') && top?.type === 'object' && top.expectKey) {
      const key = JSON.parse(token) as string;
      if (top.keys.has(key)) {
        return true;
      }
      top.keys.add(key);
      top.expectKey = false;
    }
  }
  return false;
}

const UNDERSCORE_HEADER_SEGMENTS = new Set([
  'auth',
  'authz',
  'authorization',
  'authentication',
  'cookie',
  'cookies',
  'jwt',
  'session',
]);

/**
 * Whether a record field name could be an HTTP header name. Hyphenated names
 * are always header-shaped. Underscore-delimited names require a
 * credential-header segment (or the Honeycomb team header) so generic
 * snake_case fields such as `author_name`, `max_tokens`, or `oauth_provider`
 * stay cacheable.
 */
function isHeaderShapedField(field: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9-]*$/.test(field)) {
    return true;
  }
  const normalizedField = field.toLowerCase();
  const segments = normalizedField.split('_');
  return (
    segments.length > 1 &&
    (normalizedField === 'x_honeycomb_team' ||
      segments.some((segment) => UNDERSCORE_HEADER_SEGMENTS.has(segment)))
  );
}

/**
 * Whether a value contains secrets, which must not reach a persistent cache key, even as a hash.
 * Expects JSON-like input without circular references.
 */
export function hasSensitiveCacheValue(
  value: unknown,
  fieldName = '',
  depth = 0,
  skipForm = false,
): boolean {
  if (value == null || value === '') {
    return false;
  }
  // Check each path component as well as compound env var names.
  const fields = fieldName.replace(/-/g, '_').split(/[.\[\]"'\s]+/);
  if (depth > 16 || fields.some(isSecretEnvVarName)) {
    return true;
  }
  // Header-shaped record keys (for example `X-Honeycomb-Team` or
  // `X_Honeycomb_Team`) can carry credentials without being secret-named env
  // vars or appearing as raw `Name: value` text.
  for (const field of fieldName.split(/[.\[\]"'\s]+/)) {
    if (
      isHeaderShapedField(field) &&
      isCredentialHeader(field, typeof value === 'string' ? value : '')
    ) {
      return true;
    }
  }

  const headers = fields.some((field) => field.toLowerCase() === 'headers');
  if (headers && fields.length > 1) {
    return true;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    const isStructured = text.startsWith('{') || text.startsWith('[');
    if (isStructured || text.startsWith('"')) {
      try {
        const parsed = JSON.parse(text);
        // Duplicate properties can hide credentials from the recursive check.
        // Non-secret JSON keeps caching regardless of its original spelling.
        if (isStructured && hasDuplicateJsonKeys(text)) {
          return true;
        }
        return hasSensitiveCacheValue(parsed, fieldName, depth + 1);
      } catch {
        // A bracketed role marker can start plain text. Keep malformed
        // structured payloads out of the cache.
        if (isStructured && !/^(?:\[[\w /-]+\]|\{[\w /-]+\})/.test(text)) {
          return true;
        }
      }
    }
    if (text.includes('\\u')) {
      const decoded = decodeJsonUnicodeEscapes(text);
      if (decoded !== text && hasSensitiveCacheValue(decoded, fieldName, depth + 1, skipForm)) {
        return true;
      }
    }
    return headers || hasSensitiveCacheText(text, fieldName, depth, skipForm);
  }
  if (typeof value !== 'object') {
    return false;
  }

  if (!headers && Array.isArray(value)) {
    if (
      value.every((item): item is string => typeof item === 'string') &&
      (argvHasCurlCredentialOption(value) || hasCurlCredentialOption(value.join(' ')))
    ) {
      return true;
    }
    return value.some((item) => hasSensitiveCacheValue(item, '', depth + 1));
  }

  // Headers can be a record or an array of [name, value] pairs.
  const entries = headers && Array.isArray(value) ? value : Object.entries(value);
  return entries.some((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return true;
    }
    const [key, nested] = entry;
    return (
      typeof key !== 'string' ||
      (headers && !isCacheableNonCredentialHeader(key)) ||
      // Map keys are hashed verbatim too, even when the value is null.
      hasSensitiveCacheValue(key, '', depth + 1) ||
      hasSensitiveCacheValue(nested, key, depth + 1)
    );
  });
}

function getJsonValueForFetchCacheKey(value: unknown, fieldName?: string): unknown {
  if (typeof value === 'string') {
    return getStringForFetchCacheKey(value, fieldName);
  }
  if (Array.isArray(value)) {
    return value.map((item) => getJsonValueForFetchCacheKey(item, fieldName));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        getJsonValueForFetchCacheKey(nestedValue, key),
      ]),
    );
  }
  return value;
}

function getBodyStringForFetchCacheKey(value: string): unknown {
  try {
    const parsedValue = JSON.parse(value);
    return hasSensitiveJsonValue(parsedValue)
      ? {
          encoding: 'json',
          value: getJsonValueForFetchCacheKey(parsedValue),
        }
      : value;
  } catch {
    return getStringForFetchCacheKey(value);
  }
}

function getSensitiveSearchParamsForCacheKey(searchParams: URLSearchParams) {
  const entries = Array.from(searchParams.entries());
  if (!entries.some(([name, value]) => isSensitiveFetchCacheString(value, name))) {
    return undefined;
  }
  return entries.map(([name, value]) => [name, getStringForFetchCacheKey(value, name)]);
}

function getUrlForFetchCacheKey(url: RequestInfo) {
  const urlString = url instanceof Request ? url.url : String(url);
  try {
    const parsedUrl = new URL(urlString);
    const searchParams = getSensitiveSearchParamsForCacheKey(parsedUrl.searchParams);
    if (!searchParams) {
      return urlString;
    }
    parsedUrl.search = '';
    return { href: parsedUrl.toString(), searchParams };
  } catch {
    return getStringForFetchCacheKey(urlString);
  }
}

export function getHeadersForCacheKey(url: RequestInfo, options: RequestInit) {
  const headers = new Headers(getFetchWithProxyHeaders(url, options));

  // Mirror monkeyPatchFetch so the cache key reflects the auth header that will
  // actually be sent: fold in the cloud bearer token for cloud-bound requests, under
  // whatever header name is configured, without overriding a caller-supplied header.
  const cloudAuth = getCloudBearerToken(url);
  // Whenever a cloud credential resolves for this request, its header name is
  // sensitive and must be fingerprinted below — whether this function injects it
  // (headers.set) or a caller already set it explicitly beforehand (e.g.
  // resolveGuardrailsApi via cloudConfig.getAuthHeaders()). A custom header name
  // and/or a short on-prem token can both evade the generic
  // isSecretField/looksLikeSecret heuristics used for ordinary headers, so this
  // must not depend on whether headers.set() actually ran here. Lowercased once
  // at capture because Headers.entries() below always yields lowercase names.
  let cloudAuthHeaderNameForFingerprint: string | undefined;
  if (cloudAuth) {
    const cloudAuthHeaderName = getCloudAuthHeaderName();
    cloudAuthHeaderNameForFingerprint = cloudAuthHeaderName.toLowerCase();
    if (!headers.has(cloudAuthHeaderName)) {
      headers.set(cloudAuthHeaderName, cloudAuth);
    }
  }

  const cloudTaskTeamId = getCloudTaskTeamId(url);
  if (cloudTaskTeamId && !headers.has(PROMPTFOO_TEAM_ID_HEADER)) {
    headers.set(PROMPTFOO_TEAM_ID_HEADER, cloudTaskTeamId);
  }

  return Array.from(headers.entries())
    .filter(([name]) => !IGNORED_FETCH_CACHE_HEADERS.has(name))
    .sort(([nameA, valueA], [nameB, valueB]) => {
      const nameComparison = nameA.localeCompare(nameB);
      return nameComparison === 0 ? valueA.localeCompare(valueB) : nameComparison;
    })
    .map(([name, value]) => [
      name,
      name === cloudAuthHeaderNameForFingerprint
        ? fingerprintFetchCacheSecret(value)
        : getStringForFetchCacheKey(value, name),
    ]);
}

function hashFetchCacheKey(identity: unknown) {
  return sha256(JSON.stringify(identity));
}

function hashBytesForCacheKey(bytes: ArrayBuffer | ArrayBufferView) {
  const buffer = ArrayBuffer.isView(bytes)
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Buffer.from(bytes);
  return {
    byteLength: buffer.byteLength,
    hmacSha256: crypto
      .createHmac('sha256', FETCH_CACHE_SECRET_HMAC_SALT)
      .update(`${FETCH_CACHE_SECRET_HMAC_CONTEXT}:bytes`)
      .update('\0')
      .update(buffer)
      .digest('hex'),
  };
}

// An absent body is cacheable (undefined). An unsupported body bypasses caching (null).
function getBodyForFetchCacheKey(body: RequestInit['body'] | ReadableStream | null | undefined) {
  if (body == null) {
    return undefined;
  }

  if (typeof body === 'string') {
    return { type: 'string', value: getBodyStringForFetchCacheKey(body) };
  }

  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return {
      type: 'url-search-params',
      value: getSensitiveSearchParamsForCacheKey(body) ?? body.toString(),
    };
  }

  if (body instanceof ArrayBuffer) {
    return { type: 'array-buffer', ...hashBytesForCacheKey(body) };
  }

  if (ArrayBuffer.isView(body)) {
    return { type: body.constructor.name, ...hashBytesForCacheKey(body) };
  }

  return null;
}

function getFetchCacheKey(
  url: RequestInfo,
  options: RequestInit,
  method: string,
  format: 'json' | 'text',
  repeatSuffix: string,
) {
  const bodyIdentity = getBodyForFetchCacheKey(
    options.body ?? (url instanceof Request ? url.body : undefined),
  );
  if (bodyIdentity === null) {
    return null;
  }

  const identity: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(options).sort(([keyA], [keyB]) =>
    keyA.localeCompare(keyB),
  )) {
    if (key === 'headers' || IGNORED_FETCH_CACHE_OPTION_KEYS.has(key)) {
      continue;
    }

    if (key === 'body') {
      identity.body = bodyIdentity;
      continue;
    }

    if (value == null || ['boolean', 'number', 'string'].includes(typeof value)) {
      identity[key] = value;
      continue;
    }

    return null;
  }

  if (bodyIdentity !== undefined && identity.body === undefined) {
    identity.body = bodyIdentity;
  }

  return getScopedCacheKey(
    `fetch:v3:${hashFetchCacheKey({
      format,
      headers: getHeadersForCacheKey(url, options),
      method,
      options: identity,
      url: getUrlForFetchCacheKey(url),
    })}${repeatSuffix}`,
  );
}

/** Key in-flight requests by abort signal so only callers cancelled together share one. */
export function getAbortSignalScopedKey(key: string, signal?: AbortSignal | null) {
  if (!signal) {
    return JSON.stringify([key, null]);
  }
  let signalId = abortSignalIds.get(signal);
  if (signalId === undefined) {
    signalId = ++nextAbortSignalId;
    abortSignalIds.set(signal, signalId);
  }
  return JSON.stringify([key, signalId]);
}

/**
 * Atomically claim a cache-scoped one-time action. Disk-backed claims use an exclusive file so
 * separate eval processes cannot both attribute the same background response's usage.
 */
export function claimCacheKeyOnce(cacheKey: string): boolean {
  const scopedCacheKey = getScopedCacheKey(cacheKey);
  if (claimedCacheKeys.has(scopedCacheKey)) {
    return false;
  }

  if (cacheType === 'disk' && getEffectiveCacheEnabled()) {
    const cachePath = getCacheDirectory();
    const claimsPath = path.join(cachePath, 'claims');
    try {
      fs.mkdirSync(claimsPath, { recursive: true });
      const handle = fs.openSync(path.join(claimsPath, sha256(scopedCacheKey)), 'wx');
      fs.closeSync(handle);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        claimedCacheKeys.add(scopedCacheKey);
        return false;
      }
      logger.warn(
        `[Cache] Failed to persist a one-time cache claim: ${(error as Error).message}. ` +
          'Using a process-local claim instead.',
      );
    }
  }

  claimedCacheKeys.add(scopedCacheKey);
  return true;
}

function getSanitizedResponse(
  data: unknown,
  statusText: string,
  headers: Record<string, string> | undefined,
  sanitizeResponse?: CacheOptions['sanitizeResponse'],
) {
  return sanitizeResponse
    ? sanitizeResponse({ data, statusText, headers: { ...headers } })
    : { data, statusText, headers };
}

function serializeFetchResponse(
  data: unknown,
  status: number,
  statusText: string,
  headers: Record<string, string> | undefined,
  latencyMs: number | undefined,
  sanitizeResponse?: CacheOptions['sanitizeResponse'],
  validatedJson?: string,
): SerializedFetchResponse {
  const sanitized = getSanitizedResponse(data, statusText, headers, sanitizeResponse);
  const metadata = {
    status,
    statusText: sanitized.statusText,
    headers: sanitized.headers,
    latencyMs,
  };
  if (validatedJson !== undefined && !sanitizeResponse) {
    // The body already passed JSON.parse. Embed it in the same cache envelope:
    // re-stringifying its numbers would turn an overflowing exponent into null.
    return `{"data":${validatedJson},${JSON.stringify(metadata).slice(1)}`;
  }
  return JSON.stringify({ data: sanitized.data, ...metadata });
}

function deserializeFetchResponse<T>(
  response: SerializedFetchResponse,
  cached: boolean,
  cache: Cache,
  cacheKey: string,
  sanitizeResponse?: CacheOptions['sanitizeResponse'],
) {
  const parsedResponse = JSON.parse(response);
  const sanitized = getSanitizedResponse(
    parsedResponse.data,
    parsedResponse.statusText,
    parsedResponse.headers,
    sanitizeResponse,
  );
  return {
    cached,
    data: sanitized.data as T,
    status: parsedResponse.status,
    statusText: sanitized.statusText,
    headers: sanitized.headers,
    latencyMs: parsedResponse.latencyMs,
    deleteFromCache: async () => {
      await cache.del(cacheKey);
      logger.debug(`Evicted from cache: ${cacheKey}`);
    },
    updateCache: async (
      data: unknown,
      status: number,
      statusText: string,
      headers?: Record<string, string>,
    ) => {
      await cache.set(
        cacheKey,
        serializeFetchResponse(
          data,
          status,
          statusText,
          headers ?? {},
          parsedResponse.latencyMs,
          sanitizeResponse,
        ),
      );
      logger.debug(`Updated cached response: ${cacheKey}`);
    },
  };
}

// Callers can handle a failed response by status even when its body was unreadable.
export class FetchResponseError extends Error {
  readonly status: number;
  readonly cfRay: string | null;
  readonly cause?: unknown;

  constructor(response: Response, message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
    this.status = response.status;
    this.cfRay = response.headers.get('cf-ray');
  }
}

async function fetchAndReadBody(
  url: RequestInfo,
  options: FetchOptions,
  timeout: number,
  maxRetries: number | undefined,
  isIdempotent: boolean,
  logEnabled: boolean,
  onRateLimitBackoff?: (observation: FetchRateLimitObservation) => void,
): Promise<{ respText: string; resp: Response; receivedAt: number; fetchLatencyMs: number }> {
  const retryBudget = Math.max(0, getFetchRetryContextMaxRetries(maxRetries) ?? 2);
  const body = options.body ?? (url instanceof Request ? url.body : null);
  const singleUseBody = body !== null && typeof body === 'object' && Symbol.asyncIterator in body;
  const maxBodyRetries = isIdempotent && !singleUseBody ? Math.min(2, retryBudget) : 0;
  for (let bodyAttempt = 0; bodyAttempt <= maxBodyRetries; bodyAttempt++) {
    const fetchStart = Date.now();
    // fetchWithRetries errors propagate directly — not caught by body retry
    const resp = await fetchWithRetries(url, options, timeout, maxRetries, onRateLimitBackoff);
    const receivedAt = Date.now();

    try {
      const respText = await readWithResponseDeadline(resp, () => resp.text());
      return { respText, resp, receivedAt, fetchLatencyMs: receivedAt - fetchStart };
    } catch (err) {
      if (
        !options.signal?.aborted &&
        (err instanceof ResponseBodyTimeoutError || isTransientConnectionError(err as Error)) &&
        bodyAttempt < maxBodyRetries
      ) {
        const backoffMs = Math.pow(2, bodyAttempt) * 1000;
        if (logEnabled) {
          logger.debug('[Cache] Body stream failed with transient error, retrying', {
            attempt: bodyAttempt + 1,
            maxRetries: maxBodyRetries,
            backoffMs,
            error: (err as Error)?.message?.slice(0, 200),
          });
        }
        await waitForPromiseWithAbort(sleep(backoffMs), options.signal);
        throwIfAborted(options.signal);
        continue;
      }
      // Preserve cancellation: an aborted body read rejects with an AbortError, and
      // callers (e.g. evaluator.ts) suppress expected cancellation by checking
      // `err.name === 'AbortError'`. Wrapping it would reset the name to 'Error' and
      // turn cancelled evals into ordinary provider failures, so rethrow aborts as-is.
      if (isAbortError(err)) {
        throw err;
      }
      // Surface the URL and HTTP response context so opaque body-read failures
      // (e.g. "TypeError: terminated" from a Cloudflare-originated 403) include
      // actionable diagnostics instead of a bare platform error. Sanitize the URL so
      // credential-bearing userinfo / query params are not leaked into logs.
      throw new FetchResponseError(
        resp,
        `Error reading response body from ${getRequestUrlForLog(url)}: ${
          (err as Error).message
        }. HTTP ${resp.status} ${resp.statusText}`,
        err,
      );
    }
  }
  // Unreachable: loop always returns or throws, but TypeScript needs this
  throw new Error('Exhausted body retries without returning or throwing');
}

function parseFetchResponse(
  url: RequestInfo,
  response: Response,
  responseText: string,
  format: 'json' | 'text',
  sanitizeResponse?: CacheOptions['sanitizeResponse'],
): unknown {
  try {
    return format === 'json' ? JSON.parse(responseText) : responseText;
  } catch (err) {
    const message = `Error parsing response from ${getRequestUrlForLog(url)}:`;
    if (sanitizeResponse) {
      // Malformed JSON cannot pass through the sanitizer. Body text, parser excerpts,
      // and statusText can all contain escaped credentials, so omit them entirely.
      throw new Error(`${message} Invalid JSON. HTTP ${response.status}.`);
    }
    throw new FetchResponseError(
      response,
      `${message} ${(err as Error).message}. HTTP ${response.status} ${response.statusText}. Received text: ${responseText}`,
    );
  }
}

async function prepareFetchResponse(
  url: RequestInfo,
  options: RequestInit,
  timeout: number,
  maxRetries: number | undefined,
  isIdempotent: boolean,
  format: 'json' | 'text',
  logEnabled: boolean,
  { sanitizeResponse, canCacheResponse }: CacheOptions,
  onRateLimitBackoff?: (observation: FetchRateLimitObservation) => void,
): Promise<PreparedFetchResponse> {
  const result = await fetchAndReadBody(
    url,
    options,
    timeout,
    maxRetries,
    isIdempotent,
    logEnabled,
    onRateLimitBackoff,
  );
  const response = result.resp;
  const responseText = result.respText;
  const { fetchLatencyMs, receivedAt } = result;
  const parsedData = parseFetchResponse(url, response, responseText, format, sanitizeResponse);
  // Capture cacheability before a sanitizer can remove or change an upstream error.
  const responseError =
    format === 'json' &&
    parsedData !== null &&
    typeof parsedData === 'object' &&
    'error' in parsedData
      ? parsedData.error
      : undefined;
  const serializedResponse = serializeFetchResponse(
    !response.ok && responseText === ''
      ? `Empty Response: ${response.status}: ${response.statusText}`
      : parsedData,
    response.status,
    response.statusText,
    Object.fromEntries(response.headers.entries()),
    fetchLatencyMs,
    sanitizeResponse,
    format === 'json' ? responseText : undefined,
  );

  if (!response.ok || (canCacheResponse && !canCacheResponse(parsedData))) {
    return { receivedAt, response: serializedResponse, cacheable: false };
  }

  if (responseError) {
    if (logEnabled) {
      logger.debug(
        `Not caching ${getRequestUrlForLog(url)} because it contains an 'error' key: ${sanitizeResponse ? serializedResponse : responseError}`,
      );
    }
    return { receivedAt, response: serializedResponse, cacheable: false };
  }

  if (logEnabled) {
    logger.debug(
      `Storing ${getRequestUrlForLog(url)} response in cache with latencyMs=${fetchLatencyMs}: ${serializedResponse}`,
    );
  }
  return { receivedAt, response: serializedResponse, cacheable: true };
}

/**
 * Fetch a URL with automatic caching.
 *
 * Caches HTTP responses with configurable TTL. Useful for fetching external
 * data files, embeddings, or API responses that don't change frequently.
 *
 * @param url URL to fetch
 * @param options Fetch options (method, headers, body, etc.)
 * @param timeout Request timeout in milliseconds (default: standard timeout)
 * @param format Response format: 'json' or 'text' (default: 'json')
 * @param bustOrOptions Bypass cache or provide cache options for this request
 * @param maxRetries Maximum number of retries on transient errors
 * @param onResponsePrepared Observe each caller's fresh, fully read response before waiting for cache publication
 * @param onRateLimitBackoff Observe this request's selected live fetch backoff before its wait
 *
 * @returns FetchWithCacheResult with data, cache status, and HTTP metadata
 *
 * @example
 * ```typescript
 * import { cache } from 'promptfoo';
 *
 * // Fetch with 1-hour TTL
 * const result = await cache.fetchWithCache(
 *   'https://api.example.com/data',
 *   { method: 'GET' },
 *   undefined,
 *   'json'
 * );
 *
 * console.log(result.cached); // true if from cache
 * console.log(result.data); // the fetched data
 * console.log(result.status); // HTTP status code
 * ```
 *
 * @see withCacheNamespace for cache isolation
 * @see enableCache / disableCache for cache control
 */
export function fetchWithCache<T = unknown>(
  ...args: Parameters<typeof fetchWithCacheInternal<T>>
): Promise<FetchWithCacheResult<T>> {
  const options = args[4];
  // Scope the credential name around cache reads, retries and response handling.
  // Keep it out of the wire options and preserve the original URL in the cache key.
  if (typeof options === 'object' && options?.sensitiveQueryKey !== undefined) {
    return withSensitiveQueryKey(options.sensitiveQueryKey, () =>
      fetchWithCacheInternal<T>(...args),
    );
  }
  return fetchWithCacheInternal<T>(...args);
}

async function fetchWithCacheInternal<T>(
  url: RequestInfo,
  options: FetchOptions = {},
  timeout: number | `${number}` = getRequestTimeoutMs(),
  format: 'json' | 'text' = 'json',
  bustOrOptions: boolean | CacheOptions | undefined = false,
  maxRetries?: number,
  onResponsePrepared?: (response: FetchWithCacheResult<T>) => void,
  onRateLimitBackoff?: (observation: FetchRateLimitObservation) => void,
): Promise<FetchWithCacheResult<T>> {
  const timeoutMs = Number(timeout);
  const signal = getEffectiveRequestSignal(url, options);
  throwIfAborted(signal);
  // fetchWithTimeout composes RequestInit.signal with its timeout signal.
  // Forward a Request-owned signal too, while retaining an explicit override.
  const fetchOptions = preserveCloudAuthRedirects(
    url,
    signal === options.signal ? options : { ...options, signal },
  );
  const cacheOptions: CacheOptions =
    typeof bustOrOptions === 'boolean' ? { bust: bustOrOptions } : (bustOrOptions ?? {});
  const { bust = false, repeatIndex, cacheKey: providedCacheKey, sanitizeResponse } = cacheOptions;
  const logEnabled =
    new Headers(getFetchWithProxyHeaders(url, fetchOptions)).get('x-promptfoo-silent') !== 'true';

  // Only retry body-read for idempotent methods to avoid double-submitting
  // POST/PATCH requests (the server already processed the request once
  // headers arrived; only the response body stream failed).
  const method = (
    fetchOptions.method ?? (url instanceof Request ? url.method : 'GET')
  ).toUpperCase();
  const isIdempotent = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'].includes(method);

  const cacheEnabled = getEffectiveCacheEnabled();
  if (cacheEnabled && !bust && fetchOptions.getAuthHeaders && !providedCacheKey) {
    throw new Error(
      'Request-time authentication requires cache bypass or an explicit principal-scoped cache key.',
    );
  }
  if (cacheEnabled && !bust && sanitizeResponse && !providedCacheKey) {
    throw new Error(
      'Response sanitization requires cache bypass or an explicit cache key identifying the sanitizer policy.',
    );
  }
  const repeatSuffix = shouldApplyRepeatCacheSuffix(repeatIndex) ? `:repeat${repeatIndex}` : '';
  // Caller-provided keys must not reuse responses accepted without the same redirect protection.
  const providedKeyPrefix = fetchOptions.restrictAuthRedirects
    ? `fetch:${fetchOptions.restrictAuthRedirects}-auth:v3`
    : 'fetch:v3';
  const cacheKey =
    cacheEnabled && !bust
      ? providedCacheKey
        ? getScopedCacheKey(`${providedKeyPrefix}:${providedCacheKey}${repeatSuffix}`)
        : getFetchCacheKey(url, fetchOptions, method, format, repeatSuffix)
      : null;

  let notifyRateLimitBackoff: typeof onRateLimitBackoff;
  const observerFailure = onRateLimitBackoff
    ? new Promise<never>((_resolve, reject) => {
        let failed = false;
        notifyRateLimitBackoff = (observation) => {
          if (failed) {
            return;
          }
          try {
            onRateLimitBackoff(observation);
          } catch (error) {
            failed = true;
            reject(error);
          }
        };
      })
    : undefined;
  // An observer belongs to its caller, not the shared transport/retry loop.
  void observerFailure?.catch(() => undefined);

  if (!cacheEnabled || bust || cacheKey == null) {
    const response = fetchAndReadBody(
      url,
      fetchOptions,
      timeoutMs,
      maxRetries,
      isIdempotent,
      logEnabled,
      notifyRateLimitBackoff,
    );
    const { respText, resp, fetchLatencyMs, receivedAt } = await (observerFailure
      ? Promise.race([response, observerFailure])
      : response);
    const parsedData = parseFetchResponse(url, resp, respText, format, sanitizeResponse);
    const sanitized = getSanitizedResponse(
      parsedData,
      resp.statusText,
      Object.fromEntries(resp.headers.entries()),
      sanitizeResponse,
    );
    const result: FetchWithCacheResult<T> = {
      cached: false,
      data: sanitized.data as T,
      status: resp.status,
      statusText: sanitized.statusText,
      headers: sanitized.headers,
      latencyMs: fetchLatencyMs,
      deleteFromCache: async () => {},
    };
    recordHeaderReceipt(result.headers, receivedAt);
    onResponsePrepared?.(result);
    return result;
  }

  const cache = getCacheInstance();

  const cachedResponse = await waitForPromiseWithAbort(
    cache.get<SerializedFetchResponse>(cacheKey),
    signal,
  );
  throwIfAborted(signal);
  if (cachedResponse != null) {
    const result = deserializeFetchResponse<T>(
      cachedResponse,
      true,
      cache,
      cacheKey,
      sanitizeResponse,
    );
    if (logEnabled) {
      const loggedResponse = sanitizeResponse
        ? serializeFetchResponse(
            result.data,
            result.status,
            result.statusText,
            result.headers,
            result.latencyMs,
          )
        : cachedResponse;
      logger.debug(`Returning cached response for ${getRequestUrlForLog(url)}: ${loggedResponse}`);
    }
    return result;
  }

  // Only share an active transport when its deadline works for both callers.
  const inflightCacheKey = `${timeoutMs}:${getAbortSignalScopedKey(cacheKey, signal)}`;
  let inflightResponse = inflightFetchResponses.get(inflightCacheKey);
  const coalesced = inflightResponse !== undefined;
  if (!inflightResponse) {
    const rateLimitBackoff: InflightFetchResponse['rateLimitBackoff'] = { observers: new Set() };
    const response = prepareFetchResponse(
      url,
      fetchOptions,
      timeoutMs,
      maxRetries,
      isIdempotent,
      format,
      logEnabled,
      cacheOptions,
      (observation) => {
        rateLimitBackoff.latest = observation;
        for (const observer of rateLimitBackoff.observers) {
          observer(observation);
        }
      },
    );
    const publication = response
      .then(async (preparedResponse) => {
        if (preparedResponse.cacheable) {
          await cache.set(cacheKey, preparedResponse.response);
        }
      })
      .finally(() => {
        inflightFetchResponses.delete(inflightCacheKey);
      });
    // Publication may reject after a caller stops waiting or the transport fails.
    void publication.catch(() => undefined);
    inflightResponse = { response, publication, rateLimitBackoff };
    inflightFetchResponses.set(inflightCacheKey, inflightResponse);
  }

  if (notifyRateLimitBackoff) {
    inflightResponse.rateLimitBackoff.observers.add(notifyRateLimitBackoff);
    const latest = inflightResponse.rateLimitBackoff.latest;
    // A late joiner learns the original selected deadline. Expired quota and
    // jitter-only wait remainders must not create a fresh quota window.
    if (latest && latest.resetAt > Date.now()) {
      notifyRateLimitBackoff(latest);
    }
  }

  try {
    // Transport and body reading already own the signal. Race only this caller's
    // observer failure; an abort race here would discard completed diagnostics.
    const { response, cacheable, receivedAt } = await (observerFailure
      ? Promise.race([inflightResponse.response, observerFailure])
      : inflightResponse.response);
    const result: FetchWithCacheResult<T> = deserializeFetchResponse<T>(
      response,
      false,
      cache,
      cacheKey,
      sanitizeResponse,
    );
    if (coalesced) {
      result.coalesced = true;
    }
    // Each consumer owns its observation, including callers sharing the transport.
    // Stored cache hits never represent a fresh completion or a new quota window.
    recordHeaderReceipt(result.headers, receivedAt);
    onResponsePrepared?.(result);
    if (cacheable) {
      // Keep publication alive for other callers while this caller can stop waiting.
      await waitForPromiseWithAbort(inflightResponse.publication, signal);
      throwIfAborted(signal);
    } else {
      // Noncacheable diagnostics are never published. Finish inflight cleanup
      // before another caller can join this completed result, without racing abort.
      await inflightResponse.publication;
    }
    return result;
  } finally {
    if (notifyRateLimitBackoff) {
      inflightResponse.rateLimitBackoff.observers.delete(notifyRateLimitBackoff);
    }
  }
}

/**
 * Enable caching for all provider calls (default behavior).
 *
 * @example
 * ```typescript
 * import { cache } from 'promptfoo';
 * cache.enableCache();
 * ```
 */
export function enableCache() {
  enabled = true;
}

/**
 * Disable caching. Provider calls will hit the API every time.
 *
 * Useful during development or testing when you want fresh results.
 *
 * @example
 * ```typescript
 * import { cache, evaluate } from 'promptfoo';
 *
 * cache.disableCache();
 * const results = await evaluate(testSuite);  // Always fresh
 * cache.enableCache();
 * ```
 */
export function disableCache() {
  enabled = false;
}

/**
 * Clear all cached results.
 *
 * Removes all cached provider responses. The cache will refetch on next access.
 *
 * @example
 * ```typescript
 * import { cache, evaluate } from 'promptfoo';
 *
 * await cache.clearCache();
 * const results = await evaluate(testSuite);  // Refetches all
 * ```
 */
export async function clearCache() {
  inflightFetchResponses.clear();
  namespacedCacheInstances.clear();
  const result = await getCacheInstance().clear();
  claimedCacheKeys.clear();
  if (cacheType === 'disk') {
    const cachePath = getCacheDirectory();
    // The active instance may be a memory cache when caching is disabled, so
    // its clear() does not touch persisted responses. Remove the disk file too.
    fs.rmSync(path.join(cachePath, 'cache.json'), { force: true });
    fs.rmSync(path.join(cachePath, 'claims'), { force: true, recursive: true });
  }
  return result;
}

/**
 * Check if caching is currently enabled.
 *
 * @returns true if cache is enabled, false otherwise
 *
 * @example
 * ```typescript
 * import { cache } from 'promptfoo';
 *
 * if (cache.isCacheEnabled()) {
 *   console.log('Cache is active');
 * }
 * ```
 */
export function isCacheEnabled() {
  return getEffectiveCacheEnabled();
}
