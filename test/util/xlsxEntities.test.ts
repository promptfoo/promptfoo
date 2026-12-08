import path from 'path';

import { expect, it, onTestFinished, vi } from 'vitest';
import { parseXlsxFile } from '../../src/util/xlsx';

// read-excel-file 9.3.0–9.3.2 left XML entities escaped in both headers and values.
it('decodes the entity-bearing workbook into literal headers and values', async () => {
  const file = path.join(__dirname, '../fixtures/xlsx-xml-entities.xlsx');
  expect(await parseXlsxFile(file)).toEqual([
    { 'q&a': 'Does AT&T <b> work?', expected: `5 > 3 && "quoted" 'ok'` },
  ]);
});

it('explains how to install the optional reader when its import fails', async () => {
  vi.doMock('read-excel-file/node', () => {
    throw new Error('unavailable');
  });
  onTestFinished(() => vi.doUnmock('read-excel-file/node'));
  await expect(parseXlsxFile('book.xlsx')).rejects.toThrow('npm install read-excel-file');
});
