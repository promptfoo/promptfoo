export interface ParsedRateLimitHeaders {
  remainingRequests?: number;
  remainingTokens?: number;
  limitRequests?: number;
  limitTokens?: number;
  resetAt?: number; // Absolute Unix timestamp in milliseconds
  resetAtRequests?: number; // Absolute Unix timestamp in milliseconds
  resetAtTokens?: number; // Absolute Unix timestamp in milliseconds
  retryAfterMs?: number; // Relative duration in milliseconds
}

/**
 * Parse rate limit headers from response.
 */
export function parseRateLimitHeaders(
  headers: Record<string, string>,
  now = Date.now(),
): ParsedRateLimitHeaders {
  const result: ParsedRateLimitHeaders = {};
  const h = lowercaseKeys(headers);

  // --- Remaining counts (ordered: OpenAI, Anthropic, Standard) ---
  result.remainingRequests = parseFirstMatch(h, [
    'x-ratelimit-remaining-requests',
    'anthropic-ratelimit-requests-remaining',
    'x-ratelimit-remaining',
    'ratelimit-remaining',
  ]);

  result.remainingTokens = parseFirstMatch(h, [
    'x-ratelimit-remaining-tokens',
    'anthropic-ratelimit-tokens-remaining',
  ]);

  // --- Limits (ordered: OpenAI, Anthropic, Standard) ---
  result.limitRequests = parseFirstMatch(h, [
    'x-ratelimit-limit-requests',
    'anthropic-ratelimit-requests-limit',
    'x-ratelimit-limit',
    'ratelimit-limit',
  ]);

  result.limitTokens = parseFirstMatch(h, [
    'x-ratelimit-limit-tokens',
    'anthropic-ratelimit-tokens-limit',
  ]);

  // --- Reset time (ordered: OpenAI, Anthropic, Standard) ---
  result.resetAtRequests = parseFirstReset(h, [
    OPENAI_HEADERS.resetRequests,
    ANTHROPIC_HEADERS.resetRequests,
  ]);
  result.resetAtTokens = parseFirstReset(h, [
    OPENAI_HEADERS.resetTokens,
    ANTHROPIC_HEADERS.resetTokens,
  ]);

  // Preserve the legacy shared reset clock for non-scheduler consumers.
  for (const name of [
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
    'anthropic-ratelimit-requests-reset',
    // Token limits bind before request limits on eval workloads, and a
    // token-limited 429 may carry only the tokens reset.
    'anthropic-ratelimit-tokens-reset',
    'x-ratelimit-reset',
    'ratelimit-reset',
  ]) {
    if (h[name] !== undefined) {
      const parsed = parseResetTime(h[name], now);
      if (parsed !== null) {
        result.resetAt = parsed;
        break;
      }
    }
  }

  const retryAfterMs = parseRetryHeaders(h, (value) => value !== undefined, now);
  if (retryAfterMs !== null) {
    result.retryAfterMs = retryAfterMs;
    if (result.resetAt === undefined) {
      result.resetAt = now + retryAfterMs;
    }
  }

  return result;
}

// Legacy provider metadata can contain falsy non-string values. Ignore them,
// while still accepting the string '0' for an immediate retry.
export function parseProviderRetryAfter(headers: Record<string, string>): number | null {
  return parseRetryHeaders(lowercaseKeys(headers), Boolean);
}

function parseRetryHeaders(
  headers: Record<string, string>,
  isPresent: (value: string | undefined) => boolean,
  now = Date.now(),
): number | null {
  if (isPresent(headers['retry-after-ms'])) {
    const ms = Number.parseInt(headers['retry-after-ms'], 10);
    if (Number.isFinite(ms) && ms >= 0) {
      return ms;
    }
  }
  return isPresent(headers['retry-after']) ? parseRetryAfter(headers['retry-after'], now) : null;
}

/**
 * Parse Retry-After header value.
 * Returns duration in milliseconds.
 * Exported for integration use.
 */
export function parseRetryAfter(value: string, now = Date.now()): number | null {
  // Try as integer seconds (must be non-negative)
  const seconds = Number.parseInt(value, 10);
  const durationMs = seconds * 1000;
  if (
    Number.isFinite(seconds) &&
    seconds >= 0 &&
    String(seconds) === value.trim() &&
    Number.isFinite(durationMs)
  ) {
    return durationMs;
  }

  // Try HTTP-date format
  const httpDate = parseHttpDate(value);
  if (httpDate !== null) {
    return Math.max(0, httpDate - now);
  }

  return null;
}

function parseFirstMatch(headers: Record<string, string>, names: string[]): number | undefined {
  for (const name of names) {
    const value = headers[name];
    if (value !== undefined) {
      const num = Number.parseInt(value, 10);
      if (Number.isFinite(num) && num >= 0) {
        return num;
      }
    }
  }
  return undefined;
}

function parseFirstReset(headers: Record<string, string>, names: string[]): number | undefined {
  for (const name of names) {
    const value = headers[name];
    if (value !== undefined) {
      const parsed = parseResetTime(value);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return undefined;
}

/**
 * A bare non-negative decimal number and nothing else: "0", "120", "1.5".
 *
 * `Number.parseFloat` stops at the first character it cannot consume, so
 * without this guard it silently reads the leading digits of a timestamp
 * ("2026-08-07T21:00:00Z" -> 2026) and the magnitude heuristic below then
 * treats them as relative seconds. Same intent as the `String(seconds) ===
 * value.trim()` check in `parseRetryAfter`.
 */
const BARE_NUMBER_RE = /^\d+(?:\.\d+)?$/;

/**
 * Parse reset time from various formats.
 * Returns absolute Unix timestamp in milliseconds.
 */
function parseResetTime(value: string, now: number): number | null {
  // Try duration format first (e.g., "1s", "100ms", "1m30s")
  const durationMs = parseDuration(value);
  if (durationMs !== null) {
    return now + durationMs;
  }

  // Try as numeric, but only when the whole value is a bare number
  if (BARE_NUMBER_RE.test(value.trim())) {
    const num = Number.parseFloat(value);
    if (Number.isFinite(num) && num >= 0) {
      // Disambiguate by magnitude:
      // - < 1 billion: relative seconds
      // - 1-10 billion: Unix seconds (10 digits)
      // - > 10 billion: Unix milliseconds (13 digits)
      if (num < 1_000_000_000) {
        return now + num * 1000;
      } else if (num < 10_000_000_000) {
        return num * 1000;
      } else {
        return num;
      }
    }
  }

  // Try HTTP-date format, plus the RFC 3339 timestamps Anthropic returns in
  // `anthropic-ratelimit-*-reset`.
  const httpDate = parseHttpDate(value);
  if (httpDate !== null) {
    return httpDate;
  }

  return null;
}

/**
 * Parse HTTP-date format (RFC 7231).
 */
function parseHttpDate(value: string): number | null {
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) {
    // Sanity check: within reasonable range (not too far past or future)
    const now = Date.now();
    const oneYearMs = 365 * 24 * 60 * 60 * 1000;
    if (timestamp > now - oneYearMs && timestamp < now + oneYearMs) {
      return timestamp;
    }
  }
  return null;
}

/**
 * Parse duration strings like "1s", "100ms", "1m30s", "1h30s", "2h15m30s".
 *
 * Supported formats:
 * - Xms (milliseconds)
 * - Xs or X.Xs (seconds)
 * - Xm or XmYs (minutes with optional seconds)
 * - Xh or XhYm or XhYs or XhYmZs (hours with optional minutes/seconds)
 */
function parseDuration(value: string): number | null {
  // Try comprehensive pattern: optional h, optional m, optional s/ms
  // Each component is optional, but at least one must be present
  const match = value.match(/^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)(ms|s))?$/);

  if (!match) {
    return null;
  }

  const [, hours, minutes, secondsValue, secondsUnit] = match;

  // At least one component must be present
  if (!hours && !minutes && !secondsValue) {
    return null;
  }

  let ms = 0;

  if (hours) {
    ms += Number.parseInt(hours, 10) * 3600_000;
  }
  if (minutes) {
    ms += Number.parseInt(minutes, 10) * 60_000;
  }
  if (secondsValue) {
    const num = Number.parseFloat(secondsValue);
    ms += secondsUnit === 'ms' ? num : num * 1000;
  }

  return Number.isFinite(ms) ? ms : null;
}

function lowercaseKeys(obj: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    result[key.toLowerCase()] = value;
  }
  return result;
}
