/**
 * Truncates a string to a maximum length, adding an ellipsis (...) if truncated.
 * @param str The string to truncate
 * @param maxLen The maximum length in UTF-16 code units, including the ellipsis
 * @returns The truncated string, with ellipsis if necessary
 */
export function ellipsize(str: string, maxLen: number): string {
  if (str.length > maxLen) {
    const suffix = maxLen < 3 ? '' : '...';
    const end = Math.max(0, Math.trunc(maxLen - suffix.length));
    // Back up when the cutoff falls inside a surrogate pair.
    const codePoint = str.codePointAt(end - 1) ?? 0;
    const safeEnd = codePoint > 0xffff ? end - 1 : end;
    return str.slice(0, safeEnd) + suffix;
  }
  return str;
}

/**
 * Escapes special regex characters in a string.
 * Use this when building regex patterns from dynamic input to prevent ReDoS attacks.
 */
export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Full stop characters stripped from the end of a word before scorers match words:
 * ASCII, ideographic (CJK) and fullwidth.
 */
const TRAILING_FULL_STOPS = '.。．';

/**
 * Strips trailing full stops from a single word, in every form listed in
 * {@link TRAILING_FULL_STOPS}, so that scorers which match whole words are not thrown off by the
 * punctuation that ends a sentence. Returns an empty string for a word that is nothing but full
 * stops; callers decide whether to keep such a word.
 */
export function stripTrailingFullStops(word: string): string {
  let end = word.length;
  while (end > 0 && TRAILING_FULL_STOPS.includes(word[end - 1])) {
    end--;
  }
  return word.slice(0, end);
}
