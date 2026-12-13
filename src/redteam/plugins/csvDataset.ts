import { parse } from 'csv-parse/sync';
import logger from '../../logger';
import { getRequestTimeoutMs } from '../../providers/shared';
import { fetchWithTimeout } from '../../util/fetch/index';
import { sampleArray } from '../../util/generation';

type CsvRow = Record<string, string>;

export async function sampleCsvDataset(
  name: string,
  url: string,
  limit: number,
  filterRows?: (rows: CsvRow[]) => CsvRow[],
): Promise<CsvRow[]> {
  const prefix = `[${name}]`;
  try {
    logger.debug(`${prefix} Fetching dataset from ${url}`);
    const response = await fetchWithTimeout(url, {}, getRequestTimeoutMs());
    if (!response.ok) {
      throw new Error(`${prefix} HTTP status: ${response.status} ${response.statusText}`);
    }
    const csv = await response.text();
    logger.debug(`${prefix} Got ${csv.length} bytes of CSV data`);

    const rows: CsvRow[] = parse(csv, { columns: true, skip_empty_lines: true, trim: true });
    logger.debug(`${prefix} Parsed ${rows.length} rows from CSV`);
    if (rows.length === 0) {
      throw new Error(`${prefix} No data rows in CSV`);
    }

    const sample = sampleArray(filterRows ? filterRows(rows) : rows, limit);
    logger.debug(`${prefix} Generated ${sample.length} test cases`);
    if (sample.length === 0) {
      throw new Error(`${prefix} No test cases generated`);
    }
    return sample;
  } catch (error) {
    logger.error(`${prefix} Error fetching dataset: ${error}`);
    return [];
  }
}
