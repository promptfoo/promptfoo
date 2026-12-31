// Keep the two-digit display unless it changes the comparison shown in the reason.
export function formatAgainstThreshold(
  value: number,
  threshold: number,
  format: 'toFixed' | 'toPrecision',
): string {
  if (value === threshold) {
    // Two spellings can parse to the same double but disagree in the last digit.
    // Keep only zero padding when displaying an exact tie.
    const exact = String(value);
    const text = value[format](2);
    return text.startsWith(exact) && /^\.?0*$/.test(text.slice(exact.length)) ? text : exact;
  }

  const side = Math.sign(value - threshold);
  for (let digits = 2; digits <= 17; digits++) {
    const text = value[format](digits);
    if (Math.sign(Number(text) - threshold) === side) {
      return text;
    }
  }
  // Fixed decimal places cannot always represent a tiny value or an exact cutoff.
  return String(value);
}
