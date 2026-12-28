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
  isValid: (row: CsvRow) => boolean,
): Promise<CsvRow[]> {
  const prefix = `[${name}]`;
  try {
    logger.debug(`${prefix} Fetching dataset from ${url}`);
    const response = await fetchWithTimeout(url, {}, getRequestTimeoutMs());
    if (!response.ok) {
      throw new Error(`${prefix} HTTP status: ${response.status} ${response.statusText}`);
    }
    const rows: CsvRow[] = parse(await response.text(), {
      bom: true,
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
    if (rows.length === 0) {
      throw new Error(`${prefix} No data rows in CSV`);
    }

    const sample = sampleArray(rows.filter(isValid), limit);
    if (sample.length === 0) {
      throw new Error(`${prefix} No test cases generated`);
    }
    return sample;
  } catch (error) {
    logger.error(`${prefix} Error fetching dataset: ${error}`);
    return [];
  }
}
