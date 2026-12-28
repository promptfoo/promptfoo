/** CSV quoting alone cannot stop spreadsheets from evaluating formulas (CWE-1236). */
export function escapeCsvFormula(value: string): string {
  // Some spreadsheets discard padding and recognize fullwidth operators. Detect
  // those without changing the original text or escaping finite signed numbers.
  const text = value.replace(/^[\s\p{Cf}\p{Cc}]+/u, '');
  const formula =
    /^[=@＝＋－＠]/.test(text) || (/^[+-]/.test(text) && !Number.isFinite(Number(text)));
  return formula ? `'${value}` : value;
}

// A bare carriage return can start a new row in spreadsheet readers.
export const csvCellOptions = (escapeFormulas = true) => ({
  quoted_match: /\r/,
  cast: { boolean: String, string: escapeFormulas ? escapeCsvFormula : String },
});
