import { beforeEach, expect, it, vi } from 'vitest';
import { parseXlsxFile } from '../../src/util/xlsx';

const read = vi.hoisted(() => vi.fn());
vi.mock('read-excel-file/node', () => ({ default: read }));

beforeEach(() => {
  read.mockReset();
});

function workbook(...names: string[]) {
  read.mockResolvedValueOnce(names.map((sheet) => ({ sheet, data: [['origin'], [sheet]] })));
}

it('maps headers and stringifies cells, using empty strings for missing values', async () => {
  read.mockResolvedValueOnce([
    {
      sheet: 'Cells',
      data: [
        ['amount', 'flag', 'note'],
        [0, false, null],
        [12, true],
      ],
    },
  ]);
  expect(await parseXlsxFile('file.xlsx')).toEqual([
    { amount: '0', flag: 'false', note: '' },
    { amount: '12', flag: 'true', note: '' },
  ]);
});

it('writes dates and times as ISO text without a time zone', async () => {
  read.mockResolvedValueOnce([
    {
      sheet: 'Cells',
      data: [
        ['date', 'datetime', 'time', new Date('2026-02-01T00:00:00Z')],
        [
          new Date('2026-01-05T00:00:00Z'),
          new Date('2026-01-05T14:30:00Z'),
          new Date('1899-12-31T09:15:00Z'),
          5,
        ],
      ],
    },
  ]);
  expect(await parseXlsxFile('file.xlsx')).toEqual([
    { date: '2026-01-05', datetime: '2026-01-05T14:30:00', time: '09:15:00', '2026-02-01': '5' },
  ]);
});

it('preserves fractions of a second, including just after midnight', async () => {
  read.mockResolvedValueOnce([
    {
      sheet: 'Cells',
      data: [
        ['timestamp', 'time'],
        [new Date('2024-01-02T00:00:00.500Z'), new Date('1899-12-31T06:00:00.125Z')],
      ],
    },
  ]);
  expect(await parseXlsxFile('file.xlsx')).toEqual([
    { timestamp: '2024-01-02T00:00:00.500', time: '06:00:00.125' },
  ]);
});

it('preserves the string fallback for invalid dates', async () => {
  read.mockResolvedValueOnce([{ sheet: 'Cells', data: [['date'], [new Date(NaN)]] }]);
  expect(await parseXlsxFile('file.xlsx')).toEqual([{ date: 'Invalid Date' }]);
});

it('reads a time from a workbook with the 1904 date system', async () => {
  read.mockResolvedValueOnce([
    {
      sheet: 'Cells',
      data: [
        ['time', 'date'],
        [new Date('1904-01-01T06:00:00Z'), new Date('1904-01-01T00:00:00Z')],
      ],
    },
  ]);
  expect(await parseXlsxFile('file.xlsx')).toEqual([{ time: '06:00:00', date: '1904-01-01' }]);
});

it('preserves prototype-named headers as ordinary cells', async () => {
  read.mockResolvedValueOnce([
    {
      sheet: 'Input',
      data: [
        ['__proto__', 'constructor'],
        ['value', 'other'],
      ],
    },
  ]);
  expect(await parseXlsxFile('book.xlsx')).toEqual([
    { ['__proto__']: 'value', constructor: 'other' },
  ]);
});

it.each([
  ['', 'Summary'],
  ['#', 'Summary'],
  ['#2', 'Raw data'],
  ['#+2', 'Raw data'],
  ['#Raw data', 'Raw data'],
  ['#1H', '1H'],
  ['#2024-Q1', '2024-Q1'],
  ['#2.9', '2.9'],
])('opens the workbook itself and selects the sheet specified by %j', async (suffix, origin) => {
  workbook('Summary', 'Raw data', '1H', '2024-Q1', '2.9');
  expect(await parseXlsxFile('book.xlsx' + suffix)).toEqual([{ origin }]);
  expect(read.mock.lastCall?.[0]).toBe('book.xlsx');
});

it.each([0, -1, 3])('rejects out-of-range sheet index %i', async (index) => {
  workbook('Summary', 'Raw data');
  await expect(parseXlsxFile('book.xlsx#' + index)).rejects.toThrow(
    'Sheet index ' + index + ' is out of range',
  );
});

it('lists available sheets for a missing digit-prefixed name', async () => {
  workbook('Summary', 'Raw data');
  await expect(parseXlsxFile('book.xlsx#1H')).rejects.toThrow(
    'Sheet "1H" not found. Available sheets: Summary, Raw data',
  );
});

it.each([
  { rows: [], error: 'is empty' },
  { rows: [[null, ''], ['data']], error: 'has no valid column headers' },
  { rows: [['header']], error: 'is empty' },
  { rows: [['header'], [' '], [null]], error: 'contains only empty data' },
])('reports that the selected sheet $error', async ({ rows, error }) => {
  read.mockResolvedValueOnce([{ sheet: 'Broken', data: rows }]);
  await expect(parseXlsxFile('book.xlsx')).rejects.toThrow('Sheet "Broken" ' + error);
});

it('reports an empty workbook and attributes read failures to the requested file', async () => {
  workbook();
  await expect(parseXlsxFile('file.xlsx')).rejects.toThrow('Excel file has no sheets');
  read.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  await expect(parseXlsxFile('file.xlsx#2')).rejects.toThrow(/^File not found: file\.xlsx$/);
  read.mockRejectedValueOnce(new Error('malformed XML'));
  await expect(parseXlsxFile('file.xlsx#2')).rejects.toThrow(
    'Failed to parse Excel file file.xlsx#2: malformed XML',
  );
});

it('reads the first matching sheet when names repeat', async () => {
  read.mockResolvedValueOnce(
    ['first', 'second'].map((origin) => ({ sheet: 'Raw', data: [['origin'], [origin]] })),
  );
  expect(await parseXlsxFile('book.xlsx#Raw')).toEqual([{ origin: 'first' }]);
});
