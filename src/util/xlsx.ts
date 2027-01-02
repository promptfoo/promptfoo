import path from 'node:path';

import type { CellValue, Sheet } from 'read-excel-file/node';

import type { CsvRow } from '../types/index';

/** Only a hash after the workbook extension in the filename starts a sheet selector. */
export function getExcelWorkbookPath(reference: string): string | undefined {
  const match = /\.xlsx?(#[\s\S]*)?$/i.exec(path.basename(reference));
  if (!match) {
    return undefined;
  }
  return match[1] ? reference.slice(0, -match[1].length) : reference;
}

function selectSheet(sheets: Sheet[], selector: string): Sheet {
  if (sheets.length === 0) {
    throw new Error('Excel file has no sheets');
  }
  if (!selector) {
    return sheets[0];
  }

  // A leading number is valid in a sheet name. Only a complete integer is a 1-based index.
  if (/^[+-]?\d+$/.test(selector.trim())) {
    const index = Number(selector);
    if (index < 1 || index > sheets.length) {
      throw new Error(
        `Sheet index ${index} is out of range. Available sheets: ${sheets.length} (1-${sheets.length})`,
      );
    }
    return sheets[index - 1];
  }

  const sheet = sheets.find((entry) => entry.sheet === selector);
  if (!sheet) {
    const names = sheets.map((entry) => entry.sheet).join(', ');
    throw new Error(`Sheet "${selector}" not found. Available sheets: ${names}`);
  }
  return sheet;
}

/**
 * Excel dates have no time zone and are read as UTC. `String(date)` would move them into the time
 * zone of this machine, which can be the day before.
 */
function stringifyCell(cell: CellValue | null | undefined): string {
  if (!(cell instanceof Date) || Number.isNaN(cell.getTime())) {
    return String(cell ?? '');
  }
  const [date, time] = cell
    .toISOString()
    .replace(/(?:\.000)?Z$/, '')
    .split('T');
  // A time without a date is on day zero of the workbook's date system, 1900 or 1904. The reader does
  // not say which system that is, so midnight on 1904-01-01 stays a date.
  if (date === '1899-12-31' || (date === '1904-01-01' && time !== '00:00:00')) {
    return time;
  }
  return time === '00:00:00' ? date : `${date}T${time}`;
}

export async function parseXlsxFile(filePath: string): Promise<CsvRow[]> {
  const actualFilePath = getExcelWorkbookPath(filePath) ?? filePath;
  const sheetSpecifier = filePath.slice(actualFilePath.length + 1);
  const { default: readXlsxFile } = await import('read-excel-file/node').catch(() => {
    throw new Error(
      'read-excel-file is not installed. Please install it with: npm install read-excel-file\n' +
        'Note: read-excel-file is an optional peer dependency for reading Excel files.',
    );
  });

  let sheets: Sheet[];
  try {
    sheets = await readXlsxFile(actualFilePath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`File not found: ${actualFilePath}`);
    }
    throw new Error(
      `Failed to parse Excel file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const { sheet: sheetName, data: rows } = selectSheet(sheets, sheetSpecifier);
  const headers = rows[0]?.map(stringifyCell);
  if (headers && !headers.some(Boolean)) {
    throw new Error(`Sheet "${sheetName}" has no valid column headers`);
  }
  if (!headers || rows.length === 1) {
    throw new Error(`Sheet "${sheetName}" is empty or contains no valid data rows`);
  }

  // Treat every workbook header, including __proto__, as an own data property.
  const data = rows
    .slice(1)
    .map((row) =>
      Object.fromEntries(headers.map((header, index) => [header, stringifyCell(row[index])])),
    );
  if (!data.some((row) => headers.some((header) => row[header].trim()))) {
    throw new Error(
      `Sheet "${sheetName}" contains only empty data. Please ensure the sheet has both headers and data rows.`,
    );
  }
  return data;
}
