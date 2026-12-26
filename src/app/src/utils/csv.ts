import { escapeCsvFormula } from '@promptfoo/presentation/csv';
import { type Input, type Options, stringify } from 'csv-stringify/browser/esm/sync';

/** Apply the eval text policy to all strings before quoting CSV fields. */
export function stringifyCsv(rows: Input, options?: Options): string {
  return stringify(rows, {
    ...options,
    quoted_match: /\r/,
    cast: { boolean: String, string: escapeCsvFormula },
  });
}
