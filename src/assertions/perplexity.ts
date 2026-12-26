import { formatAgainstThreshold } from './thresholdFormat';

import type { AssertionParams, GradingResult } from '../types/index';

const toFixed = (value: number, digits: number) => value.toFixed(digits);

export function handlePerplexity({ logProbs, assertion, inverse }: AssertionParams): GradingResult {
  if (!logProbs || logProbs.length === 0) {
    throw new Error('Perplexity assertion does not support providers that do not return logProbs');
  }
  const sumLogProbs = logProbs.reduce((acc, logProb) => acc + logProb, 0);
  const avgLogProb = sumLogProbs / logProbs.length;
  const perplexity = Math.exp(-avgLogProb);

  const { threshold } = assertion;
  const pass = threshold === undefined ? true : perplexity <= threshold !== inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason:
      pass || threshold === undefined
        ? 'Assertion passed'
        : `Perplexity ${formatAgainstThreshold(perplexity, threshold, toFixed, 2)} is ${
            inverse ? 'less than or equal to' : 'greater than'
          } threshold ${threshold}`,
    assertion,
  };
}

export function handlePerplexityScore({
  logProbs,
  assertion,
  inverse,
}: AssertionParams): GradingResult {
  if (!logProbs || logProbs.length === 0) {
    throw new Error(
      'perplexity-score assertion does not support providers that do not return logProbs',
    );
  }
  const sumLogProbs = logProbs.reduce((acc, logProb) => acc + logProb, 0);
  const avgLogProb = sumLogProbs / logProbs.length;
  const perplexity = Math.exp(-avgLogProb);
  const perplexityNorm = 1 / (1 + perplexity);

  const { threshold } = assertion;
  const pass = threshold === undefined ? true : perplexityNorm >= threshold !== inverse;
  return {
    pass,
    // Invert the graded score under `not-` so a passing inverse assertion contributes a high
    // score and a failing one a low score, matching the sibling graded assertions (bleu/gleu/
    // rouge/similarity) and keeping `perplexity-score` aggregate-friendly ("higher is better").
    score: inverse ? 1 - perplexityNorm : perplexityNorm,
    reason:
      pass || threshold === undefined
        ? 'Assertion passed'
        : `Perplexity score ${formatAgainstThreshold(perplexityNorm, threshold, toFixed, 2)} is ${
            inverse ? 'greater than or equal to' : 'less than'
          } threshold ${threshold}`,
    assertion,
  };
}
