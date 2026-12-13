import { isCacheEnabled } from '../cache';
import logger from '../logger';

import type { CallApiContextParams, ProviderOptions } from '../types/providers';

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
  provider: { config: object },
  sanitizedContext: CallApiContextParams | undefined,
) {
  // Resolved file references take precedence over the original provider options.
  const resolvedOptions = { ...options, config: { ...options?.config, ...provider.config } };
  return apiType === 'call_api'
    ? [prompt, resolvedOptions, sanitizedContext]
    : [prompt, resolvedOptions];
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

export function shouldCacheScriptResult(result: any, language: ScriptLanguage): boolean {
  // Inherited errors cannot make an otherwise valid result ineligible for caching.
  const hasError =
    hasScriptResultProperty(result, 'error') &&
    result.error !== null &&
    result.error !== undefined &&
    result.error !== '';
  if (isCacheEnabled() && !hasError) {
    logger.debug(`${language}Provider caching result`);
    return true;
  }
  logger.debug(
    `${language}Provider not caching result: ${isCacheEnabled() ? (hasError ? 'has error' : 'unknown reason') : 'cache disabled'}`,
  );
  return false;
}

export function parseCachedScriptResult(
  apiType: ScriptApiType,
  cachedResult: unknown,
  absPath: string,
  language: ScriptLanguage,
) {
  logger.debug(`Returning cached ${apiType} result for script ${absPath}`);
  const parsedResult = JSON.parse(cachedResult as string);
  logger.debug(
    `${language}Provider parsed cached result type: ${typeof parsedResult}, keys: ${Object.keys(parsedResult).join(',')}`,
  );
  if (apiType !== 'call_api' || typeof parsedResult !== 'object') {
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
