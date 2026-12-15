/**
 * Formats a measured value for a threshold failure reason.
 *
 * Reasons round the value to a few digits, which can make a value that is just past the
 * threshold print as the threshold itself (for example, a cost of 0.00203 against a
 * threshold of 0.002 prints as "0.0020"). When rounding would show the threshold for a value
 * that differs from it, more digits are added until the two can be told apart.
 */
export function formatAgainstThreshold(
  value: number,
  threshold: number,
  format: (value: number, digits: number) => string,
  digits: number,
): string {
  let text = format(value, digits);
  while (value !== threshold && Number(text) === threshold && digits < 17) {
    digits += 1;
    text = format(value, digits);
  }
  return text;
}
