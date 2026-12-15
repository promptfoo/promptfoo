/**
 * BLEU (Bilingual Evaluation Understudy) Score Implementation
 *
 * Implementation based on:
 * Papineni, K., Roukos, S., Ward, T., & Zhu, W. J. (2002).
 * "BLEU: a method for automatic evaluation of machine translation."
 * In Proceedings of the 40th Annual Meeting of the ACL, pp. 311-318.
 *
 * {@link https://doi.org/10.3115/1073083.1073135}
 */

import invariant from '../util/invariant';
import { countNGrams, getNGrams } from './ngrams';

import type { AssertionParams, GradingResult } from '../types/index';

/**
 * Calculates the brevity penalty for BLEU score.
 * Penalizes translations that are shorter than the reference.
 *
 * @param candidateLength - Length of candidate translation
 * @param referenceLength - Length of reference translation
 * @returns Brevity penalty in (0, 1] (1 when the candidate is at least as long as the reference)
 * @internal
 */
function calculateBrevityPenalty(candidateLength: number, referenceLength: number): number {
  if (candidateLength > referenceLength) {
    return 1;
  }
  return Math.exp(1 - referenceLength / candidateLength);
}

// Kana and CJK ideographs. Chinese and Japanese are written without spaces between
// words, so each of these characters is a token of its own, as in sacreBLEU's `zh`
// tokenizer. Otherwise a whole clause is one "word" and a one-character difference
// leaves no n-gram in common with the reference.
const CJK_CHARACTERS =
  '\\u3040-\\u309f\\u30a0-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const CJK_CHARACTER = new RegExp(`[${CJK_CHARACTERS}]`);
const CJK_CHARACTER_OR_RUN = new RegExp(`[${CJK_CHARACTERS}]|[^${CJK_CHARACTERS}]+`, 'g');

/**
 * Tokenizes text into lowercased, whitespace-delimited words, with each Chinese or
 * Japanese character (kana or CJK ideograph) as a separate token.
 *
 * @internal
 */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .flatMap((word) =>
      CJK_CHARACTER.test(word) ? (word.match(CJK_CHARACTER_OR_RUN) ?? [word]) : [word],
    );
}

/**
 * Calculates BLEU score for a candidate string against reference strings.
 *
 * @param candidate - The string to evaluate
 * @param references - Array of reference strings to compare against
 * @param weights - Weights for each n-gram precision (1-gram to 4-gram). Must be
 *   non-negative and sum to 1 (BLEU weights are non-negative by definition).
 * @returns BLEU score between 0 and 1 (0 for an empty or whitespace-only candidate,
 *   or when every reference is blank)
 * @throws When the candidate is null/undefined, references is empty, weights are
 *   not four finite numbers, are negative, or don't sum to 1
 */
export function calculateBleuScore(
  candidate: string,
  references: string[],
  weights: number[] = [0.25, 0.25, 0.25, 0.25],
): number {
  if (candidate == null || references.length === 0 || weights.length !== 4) {
    throw new Error('Invalid inputs');
  }
  if (Array.from(weights).some((weight) => !Number.isFinite(weight))) {
    throw new Error('Weights must be finite numbers');
  }
  // BLEU weights are non-negative by definition. Rejecting negatives keeps the
  // score within the documented [0, 1] range (a negative weight on a smoothed
  // zero-precision order would otherwise blow the geometric mean far above 1)
  // and prevents the renormalization below from dividing by a usable-weight sum
  // that cancels to zero.
  if (weights.some((w) => w < 0)) {
    throw new Error('Weights must be non-negative');
  }
  if (Math.abs(weights.reduce((a, b) => a + b) - 1) > 1e-4) {
    throw new Error('Weights must sum to 1');
  }
  // An empty or whitespace-only candidate (a refusal or truncated generation) has
  // zero n-gram overlap with any reference, so its BLEU score is 0. Return before
  // `tokenize('   ')` (which yields `['']`) can smooth it to a misleadingly tiny
  // nonzero score.
  if (candidate.trim() === '') {
    return 0;
  }

  const candidateWords = tokenize(candidate);
  // A blank reference (an unset template var, an empty CSV cell) has no n-grams. Drop it so
  // tokenize('')'s one-token length cannot win the closest-length pick for the brevity penalty.
  const referenceWordsList = references.filter((r) => r.trim() !== '').map(tokenize);
  if (referenceWordsList.length === 0) {
    return 0;
  }

  // Find reference length closest to the candidate length for the brevity penalty.
  // On ties, prefer the shorter reference (BLEU / NLTK `closest_ref_length`
  // convention) so the score does not depend on the order references are provided in.
  const refLengths = referenceWordsList.map((words) => words.length);
  const closestRefLength = refLengths.reduce((prev, curr) => {
    const distCurr = Math.abs(curr - candidateWords.length);
    const distPrev = Math.abs(prev - candidateWords.length);
    return distCurr < distPrev || (distCurr === distPrev && curr < prev) ? curr : prev;
  });

  const maxN = 4;
  // One entry per scorable n-gram order, pairing its modified precision with its
  // weight. Kept as a single array (rather than two parallel ones) so a precision
  // can never become misaligned with its weight.
  const usableOrders: { precision: number; weight: number }[] = [];

  for (let n = 1; n <= maxN; n++) {
    const candidateNGrams = getNGrams(candidateWords, n);
    const totalCount = candidateNGrams.length;

    // If the candidate is shorter than n tokens, no n-grams of this order can
    // exist. Skip the order and renormalize the weights over the remaining
    // orders, rather than recording precision 0 — that would be smoothed to a
    // tiny value and collapse the whole score (e.g. a perfect 1-3 word match
    // scoring ~0). This mirrors NLTK's opt-in `auto_reweigh` option, which
    // renormalizes the weights when higher-order n-grams are unavailable.
    // (NLTK's default instead returns 0 for such short hypotheses; reweighting
    // is the more useful behavior for a thresholded assertion.) A genuine
    // zero-overlap precision (n-grams exist but none match) is still kept and
    // smoothed below.
    if (totalCount === 0) {
      continue;
    }

    const candidateNGramCounts = countNGrams(candidateNGrams);

    // BLEU modified precision caps each candidate n-gram count at the largest count
    // found in any single reference, allowing different references to supply matches.
    const maxReferenceNGramCounts = new Map<string, number>();
    for (const referenceWords of referenceWordsList) {
      const referenceNGramCounts = countNGrams(getNGrams(referenceWords, n));
      for (const [gram, count] of referenceNGramCounts) {
        if (candidateNGramCounts.has(gram) && count > (maxReferenceNGramCounts.get(gram) ?? 0)) {
          maxReferenceNGramCounts.set(gram, count);
        }
      }
    }

    let clippedCount = 0;
    for (const [gram, count] of candidateNGramCounts) {
      clippedCount += Math.min(count, maxReferenceNGramCounts.get(gram) ?? 0);
    }

    usableOrders.push({ precision: clippedCount / totalCount, weight: weights[n - 1] });
  }

  const bp = calculateBrevityPenalty(candidateWords.length, closestRefLength);

  // Renormalize the usable weights to sum to 1 so dropping unavailable higher
  // orders does not shrink the geometric mean. If every weighted order was
  // dropped — all weight sits on orders the candidate is too short to contain,
  // e.g. weights [0, 0, 0, 1] on a 3-word candidate — there is no scorable
  // signal, so the score is 0.
  const weightSum = usableOrders.reduce((acc, o) => acc + o.weight, 0);
  if (weightSum === 0) {
    return 0;
  }

  // Apply weights and calculate final score
  const weightedScore = usableOrders.reduce((acc, { precision, weight }) => {
    const smoothedP = precision === 0 ? 1e-7 : precision; // smoothing
    return acc + (weight / weightSum) * Math.log(smoothedP);
  }, 0);

  return bp * Math.exp(weightedScore);
}

/**
 * Handles BLEU score assertion for promptfoo.
 * Compares output against reference(s) using BLEU metric.
 *
 * @param assertion - The assertion configuration
 * @param inverse - Whether to invert the comparison
 * @param outputString - Actual output to evaluate
 * @param renderedValue - Expected output(s)
 * @returns Result of the BLEU score comparison
 */
export function handleBleuScore({
  assertion,
  inverse,
  outputString,
  renderedValue,
}: Pick<
  AssertionParams,
  'assertion' | 'renderedValue' | 'outputString' | 'inverse'
>): GradingResult {
  invariant(
    typeof renderedValue === 'string' ||
      (Array.isArray(renderedValue) && renderedValue.every((v) => typeof v === 'string')),
    '"bleu" assertion type must have a string or array of strings value',
  );

  const threshold: number = (assertion.threshold as number) ?? 0.5;
  const references = Array.isArray(renderedValue) ? renderedValue : [renderedValue];
  const score = calculateBleuScore(outputString, references);
  const pass = score >= threshold !== inverse;

  return {
    pass,
    score: inverse ? 1 - score : score,
    reason: pass
      ? 'Assertion passed'
      : `BLEU score ${score.toFixed(4)} is ${inverse ? 'greater than or equal to' : 'less than'} threshold ${threshold}`,
    assertion,
  };
}
