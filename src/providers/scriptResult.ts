import logger from '../logger';

import type { ProviderOptions } from '../types/providers';

const RESULT_FIELDS = {
  call_api: 'output',
  call_embedding_api: 'embedding',
  call_classification_api: 'classification',
} as const;

export type ScriptApiType = keyof typeof RESULT_FIELDS;
type ScriptLanguage = 'Python' | 'Ruby';

export function buildScriptArgs(
  apiType: ScriptApiType,
  prompt: string,
  options: ProviderOptions | undefined,
  sanitizedContext: unknown,
  resolvedConfig?: object,
) {
  // Resolved file references take precedence over the original provider options.
  const scriptOptions = resolvedConfig
    ? { ...options, config: { ...options?.config, ...resolvedConfig } }
    : options;
  return apiType === 'call_api'
    ? [prompt, scriptOptions, sanitizedContext]
    : [prompt, scriptOptions];
}

function hasScriptResultProperty(
  result: any,
  propertyName: 'output' | 'error' | 'embedding' | 'classification',
): boolean {
  return (
    Boolean(result) &&
    typeof result === 'object' &&
    Object.prototype.hasOwnProperty.call(result, propertyName)
  );
}

export function hasScriptResultError(result: any): boolean {
  // Match validation's own-property check so prototype errors cannot change
  // whether a script result is considered successful and eligible for caching.
  return (
    hasScriptResultProperty(result, 'error') &&
    result.error !== null &&
    result.error !== undefined &&
    result.error !== ''
  );
}

export function parseCachedScriptResult(
  apiType: ScriptApiType,
  cachedResult: unknown,
  absPath: string,
  language: ScriptLanguage,
) {
  logger.debug(`Returning cached ${apiType} result for script ${absPath}`);
  const parsedResult = JSON.parse(cachedResult as string);
  if (apiType !== 'call_api' || typeof parsedResult !== 'object' || parsedResult === null) {
    return parsedResult;
  }

  logger.debug(`${language}Provider setting cached=true for cached ${apiType} result`);
  parsedResult.cached = true;

  if (parsedResult.tokenUsage) {
    const total = parsedResult.tokenUsage.total || 0;
    parsedResult.tokenUsage = {
      cached: total,
      total,
      numRequests: parsedResult.tokenUsage.numRequests ?? 1,
    };
    logger.debug(
      `Updated token usage for cached result: ${JSON.stringify(parsedResult.tokenUsage)}`,
    );
  }

  return parsedResult;
}

/** Annotate validated responses after any cache write to keep the stored script result intact. */
export function applyFreshCallApiMetadata(
  apiType: ScriptApiType,
  result: any,
  language: ScriptLanguage,
) {
  if (apiType !== 'call_api') {
    return result;
  }

  logger.debug(`${language}Provider explicitly setting cached=false for fresh result`);
  result.cached = false;
  // Ruby preserves the request count supplied by the script, including missing counts.
  if (language === 'Python' && result.tokenUsage && !result.tokenUsage.numRequests) {
    result.tokenUsage.numRequests = 1;
    logger.debug(
      `Added numRequests to fresh result token usage: ${JSON.stringify(result.tokenUsage)}`,
    );
  }
  return result;
}

export function validateScriptResult(
  apiType: ScriptApiType,
  functionName: string,
  result: any,
  language: ScriptLanguage,
): void {
  const propertyName = RESULT_FIELDS[apiType];
  if (!propertyName) {
    throw new Error(`Unsupported apiType: ${apiType}`);
  }

  if (apiType === 'call_api') {
    const resultType = result === null ? 'null' : typeof result;
    const resultKeys =
      result && typeof result === 'object' ? Object.keys(result).join(',') : 'none';
    logger.debug(`${language} provider result structure: ${resultType}, keys: ${resultKeys}`);
    if (hasScriptResultProperty(result, 'output')) {
      logger.debug(
        `${language} provider output type: ${typeof result.output}, isArray: ${Array.isArray(result.output)}`,
      );
    }
  }

  if (!hasScriptResultProperty(result, propertyName) && !hasScriptResultProperty(result, 'error')) {
    const containerName = language === 'Python' ? 'dict' : 'hash';
    throw new Error(
      `The ${language} script \`${functionName}\` function must return a ${containerName} with an own \`${propertyName}\` or \`error\` property (inherited prototype properties are rejected), instead got: ${JSON.stringify(result)}`,
    );
  }
}

// A CLI-loaded provider can import the separately bundled public API. Both
// module copies must publish to the set that process shutdown drains.
const PENDING_WRITES = Symbol.for('promptfoo.scriptProvider.pendingCacheWrites.v1');
const processState = globalThis as typeof globalThis & {
  [PENDING_WRITES]?: Set<Promise<unknown>>;
};
const pendingScriptProviderCacheWrites = (processState[PENDING_WRITES] ??= new Set());

export async function flushPendingScriptProviderCacheWrites(): Promise<void> {
  while (pendingScriptProviderCacheWrites.size > 0) {
    await Promise.allSettled([...pendingScriptProviderCacheWrites]);
  }
}

/**
 * Persist a script-provider result without blocking the caller.
 * Matches fetchWithCache: keyv-file rewrites of a large cache.json can take
 * 100ms+ per write, so Python/Ruby must not await. Failures are logged and must
 * not reject the call. Executable scriptCompletion still awaits cache.set (#11198).
 *
 * Pending writes are tracked so providerRegistry.shutdownForProcess (graceful
 * shutdown and SIGTERM) can flush them before exit, without putting the wait back
 * on each provider call.
 */
export function publishScriptProviderCacheWrite(
  cache: { set: (key: string, value: string) => unknown },
  cacheKey: string,
  value: string,
  providerLabel: string,
): void {
  const write = Promise.resolve()
    .then(() => cache.set(cacheKey, value))
    .catch(() => {
      logger.warn(`${providerLabel} failed to cache result`);
    });
  pendingScriptProviderCacheWrites.add(write);
  void write.finally(() => {
    pendingScriptProviderCacheWrites.delete(write);
  });
}
