import logger from '../logger';
import { withResponseCacheMetadata } from './shared';

import type { ProviderOptions, ProviderResponse } from '../types/providers';

const RESULT_FIELDS = {
  call_api: 'output',
  call_embedding_api: 'embedding',
  call_classification_api: 'classification',
} as const;

export type ScriptApiType = keyof typeof RESULT_FIELDS;

export function buildScriptArgs(
  apiType: ScriptApiType,
  prompt: string,
  options: ProviderOptions | undefined,
  sanitizedContext: unknown,
) {
  return apiType === 'call_api' ? [prompt, options, sanitizedContext] : [prompt, options];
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

export function applyCachedCallApiMetadata(
  apiType: ScriptApiType,
  parsedResult: unknown,
  language: 'Python' | 'Ruby',
) {
  if (apiType !== 'call_api' || typeof parsedResult !== 'object' || parsedResult === null) {
    return parsedResult;
  }

  logger.debug(`${language}Provider setting cached=true for cached ${apiType} result`);
  const cachedResult = withResponseCacheMetadata<ProviderResponse>(parsedResult, true);
  // A full replay did no work. An explicit incurred cost overrides the evaluator's
  // cached-response default, so reset it without changing the reported cost.
  if (cachedResult.incurredCost !== undefined) {
    cachedResult.incurredCost = 0;
  }

  // Keep a script's logical call count separate from its incurred usage.
  const usage = 'tokenUsage' in parsedResult ? parsedResult.tokenUsage : undefined;
  if (
    cachedResult.tokenUsage &&
    usage &&
    typeof usage === 'object' &&
    'numRequests' in usage &&
    typeof usage.numRequests === 'number'
  ) {
    cachedResult.tokenUsage.numRequests = usage.numRequests;
  }
  return cachedResult;
}

export function validateScriptResult(
  apiType: ScriptApiType,
  functionName: string,
  result: any,
  language: 'Python' | 'Ruby',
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
