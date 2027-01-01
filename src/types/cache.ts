type SanitizableResponse = {
  data: unknown;
  statusText: string;
  headers: Record<string, string>;
};

/**
 * Options for cache behavior in fetchWithCache.
 * Supports per-repeat caching when evaluations use repeat > 1.
 */
export type CacheOptions = {
  /** Whether to bypass cache usage for this fetch */
  bust?: boolean;
  /** Measure through the response body and replay that duration on cache hits. */
  includeBodyInLatency?: boolean;
  /** Name of a credential parameter to redact in cache and transport logs for this request. */
  sensitiveQueryKey?: string;
  /** Repeat index for per-repeat caching. Repeats > 0 get unique cache keys. */
  repeatIndex?: number;
  /** Precomputed, credential-free cache identity for callers with tenant-scoped keys. */
  cacheKey?: string;
  /** Validate the fresh successful body before a shared write. Use one policy per cache key. */
  canCacheResponse?: (data: unknown) => boolean;
  /**
   * Source-only, idempotent sanitizer applied before response data and metadata are stored or returned.
   * Caching requires an explicit cacheKey identifying the request and sanitizer policy.
   */
  sanitizeResponse?: (response: SanitizableResponse) => SanitizableResponse;
};
