import { escapeCsvFormula } from '@promptfoo/presentation/csv';

/** Apply the same text policy as eval downloads before quoting a CSV field. */
export function formatCsvCell(value: string, alwaysQuote = false): string {
  const text = escapeCsvFormula(value);
  return alwaysQuote || /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
