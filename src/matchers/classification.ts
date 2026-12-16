import {
  callGradingProvider,
  getAndCheckProvider,
  getGradingProviderCallOptions,
} from './providers';
import { graderFail, normalizeMatcherTokenUsage } from './shared';

import type { ApiClassificationProvider, GradingConfig, GradingResult } from '../types/index';

/**
 *
 * @param expected Expected classification. If undefined, matches any classification.
 * @param output Text to classify.
 * @param threshold Value between 0 and 1. If the expected classification is undefined, the threshold is the minimum score for any classification. If the expected classification is defined, the threshold is the minimum score for that classification.
 * @param grading
 * @returns Pass if the output matches the classification with a score greater than or equal to the threshold.
 */
export async function matchesClassification(
  expected: string | undefined,
  output: string,
  threshold: number,
  grading?: GradingConfig,
): Promise<Omit<GradingResult, 'assertion'>> {
  const finalProvider = (await getAndCheckProvider(
    'classification',
    grading?.provider,
    null,
    'classification check',
  )) as ApiClassificationProvider;

  const callApiOptions = getGradingProviderCallOptions();
  const resp = await callGradingProvider(finalProvider, 'classification', () =>
    callApiOptions
      ? finalProvider.callClassificationApi(output, callApiOptions)
      : finalProvider.callClassificationApi(output),
  );

  const fail = (reason: string) => {
    const failure = graderFail(reason, resp.tokenUsage);
    return {
      ...failure,
      ...(resp.cached && { metadata: { ...failure.metadata, cachedResponse: true } }),
    };
  };
  const { classification } = resp;
  if (resp.error || !classification) {
    return fail(resp.error || 'Unknown error fetching classification');
  }
  const invalid =
    'Invalid classification scores: expected a label map of finite numbers between 0 and 1';
  if (typeof classification !== 'object' || Array.isArray(classification)) {
    return fail(invalid);
  }
  const entries = Object.entries(classification);
  if (!entries.length) {
    return fail('No classification scores returned');
  }
  let score = 0;
  for (const [label, value] of entries) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      return fail(invalid);
    }
    if (expected === undefined || label === expected) {
      score = Math.max(score, value);
    }
  }
  const pass = score >= threshold - Number.EPSILON;
  const subject =
    expected === undefined
      ? 'Maximum classification score'
      : `Classification ${expected} has score`;
  return {
    pass,
    score,
    reason: `${subject} ${score.toFixed(2)} ${pass ? '>=' : '<'} ${threshold}`,
    ...(resp.tokenUsage && { tokensUsed: normalizeMatcherTokenUsage(resp.tokenUsage) }),
    metadata: {
      // Retain the provider's full distribution for each class. The grading
      // result otherwise keeps only the expected class's score, which makes
      // the classifier's predicted class unrecoverable from stored results,
      // and with it any confusion matrix or calibration summary over
      // classifier assertions (see util/eval/graderCalibration).
      classification: resp.classification,
      ...(resp.cached && { cachedResponse: true }),
    },
  };
}
