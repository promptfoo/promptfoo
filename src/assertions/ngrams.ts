/**
 * Utility function to generate contiguous n-grams from an array of words.
 *
 * @param words - Array of words.
 * @param n - The n-gram length.
 * @returns An array of n-grams, each represented as a string.
 */

export function getNGrams(words: string[], n: number): string[] {
  // Return empty array for invalid n values
  if (n <= 0 || n > words.length) {
    return [];
  }

  const ngrams: string[] = [];
  for (let i = 0; i <= words.length - n; i++) {
    ngrams.push(words.slice(i, i + n).join(' '));
  }
  return ngrams;
}

/**
 * Counts how many times each n-gram occurs.
 *
 * @internal
 */
export function countNGrams(ngrams: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const gram of ngrams) {
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

const TRAILING_FULL_STOPS = '.。．';

/**
 * Removes the full stops a sentence can end with, in the ASCII, ideographic and fullwidth
 * forms, so that a word is matched by the metrics whichever form the text uses.
 */
export function stripTrailingFullStops(word: string): string {
  let end = word.length;
  while (end > 0 && TRAILING_FULL_STOPS.includes(word[end - 1])) {
    end--;
  }
  return word.slice(0, end);
}
