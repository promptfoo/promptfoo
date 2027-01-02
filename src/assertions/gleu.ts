import { countNGrams, countOverlap, ngramGrader } from './ngrams';

function tokenizeForGleu(text: string): string[] {
  const words = text
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .map((word) => {
      let end = word.length;
      while (end > 0 && '.。．'.includes(word[end - 1])) {
        end--;
      }
      return word.slice(0, end);
    });

  return words.some(Boolean) ? words : [];
}

/**
 * Calculates the Google-BLEU (GLEU) score for a candidate string against reference strings.
 *
 * GLEU is a variant of BLEU that shows better correlation with human judgments on sentence-level
 * evaluation. It calculates n-gram matches between the candidate and reference texts.
 *
 * For the GLEU score, we record all sub-sequences of 1, 2, 3 or 4 tokens in output and target sequence.
 * We then compute:
 * - Precision: the ratio of matching n-grams to total n-grams in the generated output sequence
 * - Recall: the ratio of matching n-grams to total n-grams in the target (ground truth) sequence
 *
 * The GLEU score is the minimum of precision and recall.
 *
 * For multiple references, we calculate the GLEU score against each reference and return the maximum score.
 * This reflects the intuition that if the candidate matches well with any of the valid references,
 * it should be considered a good translation.
 *
 * Implementation details:
 * - n-grams from n=1 to n=4 are considered by default
 * - The calculation is case-insensitive
 * - Identical strings with at least one normalized token will always receive a score of 1
 * - Text that is empty after normalization has no n-grams and scores 0
 * - If there are no n-grams in common, the score will be 0
 *
 * @param candidate - The string to evaluate
 * @param references - Array of reference strings to compare against
 * @param minN - Minimum n-gram length to consider (default: 1)
 * @param maxN - Maximum n-gram length to consider (default: 4)
 * @returns GLEU score between 0 and 1, where higher scores indicate better matches
 * @throws When the candidate is null/undefined or there are no references
 */
export function calculateGleuScore(
  candidate: string,
  references: string[],
  minN: number = 1,
  maxN: number = 4,
): number {
  if (candidate == null || references.length === 0) {
    throw new Error('Invalid inputs');
  }

  const candidateWords = tokenizeForGleu(candidate);
  if (candidateWords.length === 0) {
    return 0;
  }

  // Retain at most the four standard orders when comparing multiple references.
  const orders =
    references.length > 1 && maxN <= 4
      ? new Map<number, ReturnType<typeof countNGrams>>()
      : undefined;
  let best = 0;
  for (const reference of references) {
    const referenceWords = tokenizeForGleu(reference);

    // For identical strings, return 1 directly
    if (
      candidateWords.length === referenceWords.length &&
      candidateWords.every((word, idx) => word === referenceWords[idx])
    ) {
      return 1;
    }

    let matchCount = 0;
    let longerTextTotal = 0;

    // Consider all n-gram orders from minN to maxN
    const last = Math.min(maxN, Math.max(candidateWords.length, referenceWords.length));
    for (let n = Math.max(minN, 1); n <= last; n++) {
      let output = orders?.get(n);
      if (!output) {
        output = countNGrams(candidateWords, n);
        orders?.set(n, output);
      }
      const target = countNGrams(referenceWords, n);
      matchCount += countOverlap(output.counts, target.counts);
      longerTextTotal += Math.max(output.total, target.total);
    }

    // The minimum of precision and recall uses the larger denominator.
    if (longerTextTotal) {
      best = Math.max(best, matchCount / longerTextTotal);
    }
  }
  return best;
}

export const handleGleuScore = ngramGrader('gleu', calculateGleuScore);
