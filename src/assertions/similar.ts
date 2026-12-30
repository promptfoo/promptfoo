import { normalizeMatcherTokenUsage } from '../matchers/shared';
import { matchesSimilarity } from '../matchers/similarity';
import invariant from '../util/invariant';
import { accumulateTokenUsage } from '../util/tokenUsageUtils';

import type { AssertionParams, GradingResult } from '../types/index';

export const handleSimilar = async ({
  assertion,
  renderedValue,
  outputString,
  inverse,
  test,
  providerCallContext,
}: AssertionParams): Promise<GradingResult> => {
  invariant(
    typeof renderedValue === 'string' || Array.isArray(renderedValue),
    'Similarity assertion type must have a string or array of strings value',
  );
  invariant(
    !Array.isArray(renderedValue) || renderedValue.length > 0,
    'Similarity assertion must have at least one value to compare against',
  );
  const threshold = assertion.threshold ?? 0.75;

  // Parse metric from assertion type (e.g., 'similar:dot' -> 'dot_product')
  let metric: 'cosine' | 'dot_product' | 'euclidean' = 'cosine';
  if (assertion.type.includes(':')) {
    const metricSuffix = assertion.type.split(':')[1];
    switch (metricSuffix) {
      case 'cosine':
        metric = 'cosine';
        break;
      case 'dot':
        metric = 'dot_product';
        break;
      case 'euclidean':
        metric = 'euclidean';
        break;
      default:
        throw new Error(`Unknown similarity metric: ${metricSuffix}`);
    }
  }

  const compare = (value: string) =>
    matchesSimilarity(
      value,
      outputString,
      threshold,
      inverse,
      test.options,
      metric,
      providerCallContext,
    );
  if (typeof renderedValue === 'string') {
    return { assertion, ...(await compare(renderedValue)) };
  }

  const tokensUsed = normalizeMatcherTokenUsage(undefined);
  let closest: Omit<GradingResult, 'assertion'> | undefined;
  let unavailable: typeof closest;
  for (const value of renderedValue) {
    const result = await compare(value);
    accumulateTokenUsage(tokensUsed, result.tokensUsed);
    // A single match decides both "similar to any" and "not similar to any".
    if (result.pass !== inverse) {
      return { assertion, ...result, tokensUsed };
    }
    if (result.metadata?.graderError) {
      unavailable = result;
    }
    if (!closest || (inverse ? result.score < closest.score : result.score > closest.score)) {
      closest = result;
    }
  }
  if (unavailable) {
    // A value that could not be compared might have matched.
    return { assertion, ...unavailable, tokensUsed };
  }
  invariant(closest, 'Similarity result missing');
  return {
    assertion,
    ...closest,
    tokensUsed,
    reason: inverse ? closest.reason : 'None of the provided values met the similarity threshold',
  };
};
