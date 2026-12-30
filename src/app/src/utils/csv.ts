import { csvCellOptions } from '@promptfoo/presentation/csv';
import { type Input, type Options, stringify } from 'csv-stringify/browser/esm/sync';
import { downloadBlob } from './downloadBlob';

/** Apply the eval text policy to all strings before quoting CSV fields. */
export function stringifyCsv(rows: Input, options?: Options): string {
  return stringify(rows, { ...options, ...csvCellOptions() });
}

export function downloadCsv(filename: string, rows: Input) {
  downloadBlob(new Blob([stringifyCsv(rows)], { type: 'text/csv;charset=utf-8;' }), filename);
}
