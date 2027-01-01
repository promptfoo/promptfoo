import {
  flushPendingScriptProviderCacheWrites,
  trackScriptProviderCacheWrite,
} from '../cache/scriptWrites';
import logger from '../logger';
import type { Cache } from 'cache-manager';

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

export { flushPendingScriptProviderCacheWrites };

type ScriptCache = { set: (key: string, value: string) => unknown };
type Batch = Map<ScriptCache, Map<string, { value: string; providerLabel: string }>>;

let queued: Batch | undefined;
let active: Batch | undefined;
let tail = Promise.resolve();

async function publish(batch: Batch) {
  // KeyvFile shares a pending save even after serializing its snapshot. Group
  // arrivals during a save into the next one, across namespaces on the same file.
  queued = undefined;
  active = batch;
  await Promise.all(
    [...batch].flatMap(([cache, entries]) =>
      [...entries].map(async ([key, { value, providerLabel }]) => {
        try {
          await cache.set(key, value);
        } catch {
          logger.warn(`${providerLabel} failed to cache result`);
        }
      }),
    ),
  );
  active = undefined;
}

export function publishScriptProviderCacheWrite(
  cache: ScriptCache,
  key: string,
  value: string,
  providerLabel: string,
): void {
  if (!queued) {
    const batch: Batch = new Map();
    queued = batch;
    const done = tail.then(() => publish(batch));
    tail = done;
    trackScriptProviderCacheWrite(done);
  }
  const entries = queued.get(cache) ?? new Map();
  entries.set(key, { value, providerLabel });
  queued.set(cache, entries);
}

/** Replay the newest submitted value without waiting for disk or reading an older snapshot. */
export async function readScriptProviderCache(cache: Cache, key: string) {
  return (
    queued?.get(cache)?.get(key)?.value ?? active?.get(cache)?.get(key)?.value ?? cache.get(key)
  );
}
