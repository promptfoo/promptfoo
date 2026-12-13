import cliProgress from 'cli-progress';
import dedent from 'dedent';
import { fetchWithCache } from '../cache';
import cliState from '../cliState';
import { getEnvString, isCI } from '../envars';
import logger from '../logger';

import type { TestCase, Vars } from '../types/index';

function toTestCase(row: Vars): TestCase {
  return { vars: row, options: { disableVarExpansion: true } };
}

function getDatasetHeaders(): Record<string, string> {
  const token =
    getEnvString('HF_TOKEN') ||
    getEnvString('HF_API_TOKEN') ||
    getEnvString('HUGGING_FACE_HUB_TOKEN');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Constants for performance optimization thresholds
/** Largest page the datasets server returns; it rejects a larger `length` with 422 */
const MAX_PAGE_SIZE = 100;

/** Progress threshold (80%) below which concurrent fetching is enabled */
const CONCURRENT_FETCH_PROGRESS_THRESHOLD = 0.8;

/** Frequency of progress logging (every N pages) */
const PROGRESS_LOG_FREQUENCY_PAGES = 5;

/**
 * Manages progress bar for HuggingFace dataset downloads
 */
class DatasetProgressBar {
  private progressBar: cliProgress.SingleBar | undefined;
  private isWebUI: boolean;
  private totalRows: number = 0;
  private fetchedRows: number = 0;

  constructor() {
    this.isWebUI = Boolean(cliState.webUI);
  }

  /**
   * Initialize progress bar for dataset fetching
   */
  initialize(totalRows: number, userLimit?: number): void {
    if (this.isWebUI || isCI()) {
      return;
    }

    this.totalRows = userLimit || totalRows;
    this.fetchedRows = 0;

    // Only show progress bar for datasets with multiple pages (>100 rows)
    if (this.totalRows <= 100) {
      return;
    }

    this.progressBar = new cliProgress.SingleBar(
      {
        format: 'Downloading dataset [{bar}] {percentage}% | {value}/{total} rows | ETA: {eta}s',
        hideCursor: true,
        stopOnComplete: true,
      },
      cliProgress.Presets.shades_classic,
    );

    this.progressBar.start(this.totalRows, 0);
  }

  /**
   * Update progress with newly fetched rows
   */
  update(newRows: number): void {
    if (this.isWebUI || isCI() || !this.progressBar) {
      return;
    }

    this.fetchedRows += newRows;
    this.progressBar.update(Math.min(this.fetchedRows, this.totalRows));
  }

  /**
   * Complete and stop the progress bar
   */
  stop(): void {
    if (this.progressBar) {
      this.progressBar.stop();
    }
  }
}

interface HuggingFaceResponse {
  num_rows_total: number;
  num_rows_per_page: number;
  features: Array<{
    name: string;
    type: {
      dtype: string;
      _type: string;
    };
  }>;
  rows: Array<{ row: Vars }>;
}

export function parseDatasetPath(path: string): {
  owner: string;
  repo: string;
  queryParams: URLSearchParams;
} {
  // Remove the huggingface://datasets/ prefix and split into path and query
  const [pathPart, queryPart] = path.replace('huggingface://datasets/', '').split('?');
  const [owner, repo] = pathPart.split('/');

  // Start with default parameters
  const queryParams = new URLSearchParams({
    split: 'test',
    config: 'default',
  });

  // Parse user query parameters
  const userParams = new URLSearchParams(queryPart || '');

  // Merge user params into defaults (user params override defaults)
  for (const [key, value] of userParams) {
    queryParams.set(key, value);
  }

  return { owner, repo, queryParams };
}

export async function fetchHuggingFaceDataset(
  datasetPath: string,
  limit?: number,
): Promise<TestCase[]> {
  const baseUrl = 'https://datasets-server.huggingface.co/rows';
  const { owner, repo, queryParams } = parseDatasetPath(datasetPath);

  const tests: TestCase[] = [];
  let offset = 0;
  let pageSize = MAX_PAGE_SIZE; // Number of rows per request (adaptive)
  const queryParamLimit = queryParams.get('limit');
  let userLimit = limit;
  if (userLimit === undefined && queryParamLimit !== null) {
    userLimit = queryParamLimit.trim() === '' ? Number.NaN : Number(queryParamLimit);
  }
  if (userLimit !== undefined && (!Number.isInteger(userLimit) || userLimit < 0)) {
    throw new Error('[HF Dataset] Invalid limit: expected a finite non-negative integer');
  }
  let totalRows: number | undefined;

  // Honor explicit 0 limit and avoid network traffic
  if (userLimit === 0) {
    logger.debug('[HF Dataset] User-specified limit is 0; returning no test cases');
    return [];
  }

  const pageParams = new URLSearchParams(queryParams);
  function getPageUrl(offset: number, length: number): string {
    pageParams.set('offset', offset.toString());
    pageParams.set('length', length.toString());
    return `${baseUrl}?dataset=${encodeURIComponent(`${owner}/${repo}`)}&${pageParams.toString()}`;
  }

  // Single request optimization for small datasets
  if (userLimit !== undefined && userLimit <= pageSize) {
    logger.debug(
      `[HF Dataset] Single request optimization for ${owner}/${repo} (limit: ${userLimit})`,
    );

    const url = getPageUrl(0, userLimit);

    const response = await fetchWithCache<HuggingFaceResponse>(url, {
      headers: getDatasetHeaders(),
    });

    if (response.status < 200 || response.status >= 300) {
      const error = `[HF Dataset] Failed to fetch dataset: ${response.statusText}.\nFetched ${url}`;
      logger.error(error);
      throw new Error(error);
    }

    const data = response.data;
    const config = queryParams.get('config') || 'default';
    const split = queryParams.get('split') || 'test';
    const cacheStr = response.cached ? ' [cached]' : '';

    logger.info(
      `[HF Dataset] ${owner}/${repo} [${split}/${config}]: ${data.num_rows_total} rows (limit: ${userLimit})${cacheStr}`,
    );

    for (const { row } of data.rows) {
      tests.push(toTestCase(row));
    }

    logger.debug(`[HF Dataset] Successfully loaded ${tests.length} test cases`);
    return tests;
  }

  // Initialize progress bar for multi-page datasets
  const progressBar = new DatasetProgressBar();

  try {
    while (true) {
      const rowLimit = userLimit ?? totalRows;
      const requestedLength =
        rowLimit === undefined ? pageSize : Math.min(pageSize, Math.max(rowLimit - offset, 0));

      if (requestedLength <= 0) {
        logger.debug(
          `[HF Dataset] No remaining rows to fetch for ${owner}/${repo} (offset ${offset})`,
        );
        break;
      }

      const url = getPageUrl(offset, requestedLength);
      logger.debug(`[HF Dataset] Fetching page from ${url}`);

      const headers = getDatasetHeaders();
      if (headers.Authorization) {
        logger.debug('[HF Dataset] Using token for authentication');
      }

      const response = await fetchWithCache<HuggingFaceResponse>(url, { headers });

      if (response.status < 200 || response.status >= 300) {
        if (response.status === 422) {
          const previousPageSize = pageSize;
          pageSize = Math.max(1, Math.floor(pageSize / 2));
          logger.warn(
            `[HF Dataset] ${owner}/${repo}: received 422 Unprocessable Entity at offset ${offset} (requested length ${requestedLength}). Reducing page size from ${previousPageSize} to ${pageSize} and retrying.`,
          );

          if (pageSize === previousPageSize) {
            const error = `[HF Dataset] Failed to fetch dataset: ${response.statusText} after reducing page size.\nFetched ${url}`;
            logger.error(error);
            throw new Error(error);
          }

          continue;
        }

        const error = `[HF Dataset] Failed to fetch dataset: ${response.statusText}.\nFetched ${url}`;
        logger.error(error);
        throw new Error(error);
      }

      const data = response.data;
      const isDatasetExhausted = offset >= data.num_rows_total;
      if (data.rows.length === 0 && !isDatasetExhausted) {
        const error = `[HF Dataset] Received an empty page at offset ${offset} before reaching ${data.num_rows_total} total rows. Aborting to avoid retrying the same page indefinitely.\nFetched ${url}`;
        logger.error(error);
        throw new Error(error);
      }

      if (offset === 0) {
        // Smart logging: contextual info with cache status on first successful request
        const config = queryParams.get('config') || 'default';
        const split = queryParams.get('split') || 'test';
        const limitStr = userLimit ? ` (limit: ${userLimit})` : '';
        const cacheStr = response.cached ? ' [cached]' : '';

        logger.info(
          `[HF Dataset] ${owner}/${repo} [${split}/${config}]: ${data.num_rows_total} rows${limitStr}${cacheStr}`,
        );

        totalRows = data.num_rows_total;

        // Initialize progress bar now that we know the total row count
        progressBar.initialize(data.num_rows_total, userLimit);

        // Log features at debug level
        logger.debug(`[HF Dataset] Dataset features: ${JSON.stringify(data.features)}`);
        logger.debug(
          dedent`[HF Dataset] Using query parameters:
        ${Object.fromEntries(queryParams)}`,
        );

        // Memory-aware adaptive page sizing based on actual row size
        if (data.rows.length > 0) {
          const avgRowSize = JSON.stringify(data.rows).length / data.rows.length;
          const previousPageSize = pageSize;

          if (avgRowSize > 2048) {
            // Large rows (>2KB each)
            pageSize = Math.max(25, Math.min(pageSize, 50)); // Reduce to 25-50 rows
          } else if (avgRowSize > 1024) {
            // Medium rows (>1KB each)
            pageSize = Math.max(50, Math.min(pageSize, 75)); // Reduce to 50-75 rows
          }

          if (pageSize !== previousPageSize) {
            logger.debug(
              `[HF Dataset] Adjusted page size from ${previousPageSize} to ${pageSize} (avg row: ${Math.round(avgRowSize)}B)`,
            );
          }
        }

        // Update progress with first batch of rows
        progressBar.update(data.rows.length);
      } else {
        // Update progress for subsequent pages
        progressBar.update(data.rows.length);

        // Progress logging for subsequent pages (debug level)
        logger.debug(
          `[HF Dataset] Received ${data.rows.length} rows (${tests.length + data.rows.length}/${userLimit || data.num_rows_total})`,
        );

        if (totalRows === undefined) {
          totalRows = data.num_rows_total;
        }
      }

      for (const { row } of data.rows) {
        tests.push(toTestCase(row));
      }

      // Check if we've reached user's limit or end of dataset
      if (userLimit && tests.length >= userLimit) {
        logger.debug(`[HF Dataset] Reached user-specified limit of ${userLimit}`);
        break;
      }

      // Check if we've fetched all rows
      if (offset + data.rows.length >= data.num_rows_total) {
        logger.debug(`[HF Dataset] Finished fetching all rows`);
        break;
      }

      offset += data.rows.length;

      // Concurrent fetching optimization for large datasets
      const totalNeeded = userLimit || data.num_rows_total;
      const remainingRows = totalNeeded - tests.length;
      const pagesRemaining = Math.ceil(remainingRows / pageSize);

      if (pagesRemaining > 2 && tests.length < totalNeeded * CONCURRENT_FETCH_PROGRESS_THRESHOLD) {
        // Prefetch the next two pages using the same credentials as the current page.
        const pages = [offset, offset + pageSize].map((pageOffset) => {
          const pageUrl = getPageUrl(pageOffset, Math.min(pageSize, totalNeeded - pageOffset));
          return fetchWithCache<HuggingFaceResponse>(pageUrl, { headers })
            .then((response) => ({
              offset: pageOffset,
              response,
              success: response.status >= 200 && response.status < 300,
            }))
            .catch((error: unknown) => ({
              offset: pageOffset,
              response: null,
              success: false,
              error,
            }));
        });

        logger.debug(`[HF Dataset] Fetching ${pages.length} pages concurrently`);
        let concurrentRowCount = 0;
        for (const page of await Promise.all(pages)) {
          // Consume only contiguous rows. The main loop retries gaps left by short or failed pages.
          if (page.offset !== offset + concurrentRowCount) {
            break;
          }

          if (!page.success) {
            const errorInfo =
              'error' in page && page.error
                ? String(page.error)
                : `HTTP ${page.response?.status ?? 'unknown'}`;
            logger.warn(
              `[HF Dataset] Concurrent fetch at offset ${page.offset} failed: ${errorInfo}`,
            );
            continue;
          }

          const concurrentData = page.response?.data;
          if (!concurrentData) {
            logger.warn(
              `[HF Dataset] Concurrent fetch at offset ${page.offset} returned success but no data`,
            );
            continue;
          }
          if (totalRows === undefined && typeof concurrentData.num_rows_total === 'number') {
            totalRows = concurrentData.num_rows_total;
          }
          for (const { row } of concurrentData.rows) {
            if (tests.length >= totalNeeded) {
              break;
            }
            tests.push(toTestCase(row));
            concurrentRowCount++;
          }
        }

        progressBar.update(concurrentRowCount);
        offset += concurrentRowCount;
        logger.debug(
          `[HF Dataset] Processed ${pages.length} concurrent pages, now at offset ${offset}`,
        );
      }

      // Progress logging for large datasets (every PROGRESS_LOG_FREQUENCY_PAGES pages)
      if (offset > 0 && offset % (pageSize * PROGRESS_LOG_FREQUENCY_PAGES) === 0) {
        const progress = Math.round((tests.length / (userLimit || data.num_rows_total)) * 100);
        logger.info(
          `[HF Dataset] ${owner}/${repo}: ${progress}% (${tests.length}/${userLimit || data.num_rows_total} rows)`,
        );
      } else {
        logger.debug(`[HF Dataset] Fetching next page starting at offset ${offset}`);
      }
    }

    // Stop the progress bar
    progressBar.stop();

    // If user specified a limit, ensure we don't return more than that
    const finalTests = userLimit ? tests.slice(0, userLimit) : tests;

    logger.debug(`[HF Dataset] Successfully loaded ${finalTests.length} test cases`);
    return finalTests;
  } catch (error) {
    // Ensure progress bar is stopped even if an error occurs
    progressBar.stop();
    throw error;
  }
}
