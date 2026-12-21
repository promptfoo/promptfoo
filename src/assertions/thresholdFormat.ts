/**
 * Formats a measured value for a threshold failure reason.
 *
 * Reasons round the value to a few digits, which can make a value that is just past the
 * threshold print as the threshold itself, or even on the other side of it (for example, a
 * cost of 0.00203 against a threshold of 0.002 prints as "0.0020"). When the rounded value
 * would sit on a different side of the threshold than the real one, more digits are added
 * until it doesn't. Values within floating-point noise (Number.EPSILON) of the threshold count
 * as equal to it, matching the tolerance some matchers use for pass/fail.
 */
export function formatAgainstThreshold(
  value: number,
  threshold: number,
  format: (value: number, digits: number) => string,
  digits: number,
): string {
  let text = format(value, digits);
  if (!Number.isFinite(value) || !Number.isFinite(threshold)) {
    return text;
  }
  const side = (n: number) =>
    Math.abs(n - threshold) <= Number.EPSILON ? 0 : Math.sign(n - threshold);
  const actual = side(value);
  while (side(Number(text)) !== actual && digits < 17) {
    digits += 1;
    text = format(value, digits);
  }
  return text;
}
