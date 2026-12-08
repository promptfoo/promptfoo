import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parseXlsxFile } from '../../src/util/xlsx';

const FIXTURE = path.join(__dirname, '../fixtures/xlsx-date-formats.xlsx');

describe('parseXlsxFile custom date formats', () => {
  it.each(['', '#Dates', '#1'])(
    'decodes escaped date formats with selector "%s"',
    async (selector) => {
      const rows = await parseXlsxFile(`${FIXTURE}${selector}`);
      const date = String(new Date(Date.UTC(2024, 0, 2)));

      // All three cells store serial 45293. Only the first two have date formats;
      // the first encodes each "y" as the XLSX escape _x0079_.
      expect(rows).toEqual([{ escaped_date: date, plain_date: date, number: '45293' }]);
    },
  );
});
