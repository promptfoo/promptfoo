/** CSV quoting alone cannot stop spreadsheets from evaluating formulas (CWE-1236). */
export function escapeCsvFormula(value: string): string {
  // Some spreadsheets discard padding and recognize fullwidth operators. Detect
  // those without changing the original text or escaping finite signed numbers.
  const text = value.replace(/^[\s\u200B-\u200D]+/, '');
  const formula =
    /^[=@＝＋－＠]/.test(text) || (/^[+-]/.test(text) && !Number.isFinite(Number(text)));
  return formula ? `'${value}` : value;
}
