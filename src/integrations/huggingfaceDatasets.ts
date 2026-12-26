import cliProgress from 'cli-progress';
import dedent from 'dedent';
import { fetchWithCache } from '../cache';
import cliState from '../cliState';
import { getEnvString, isCI } from '../envars';
import logger from '../logger';

import type { TestCase, Vars } from '../types/index';

function toTestCase(row: Record<string, unknown>): TestCase {
  // Remote dataset values must stay literal.
  return { vars: row as Vars, options: { disableVarExpansion: true } };
}

// Constants for performance optimization thresholds
/** Largest page the datasets server returns; it rejects a larger `length` with 422 */
const MAX_PAGE_SIZE = 100;

/** Minimum pages remaining to trigger concurrent fetching */
const CONCURRENT_FETCH_PAGES_THRESHOLD = 2;

/** Progress threshold (80%) below which concurrent fetching is enabled */
const CONCURRENT_FETCH_PROGRESS_THRESHOLD = 0.8;

/** Maximum number of concurrent requests to make */
const MAX_CONCURRENT_REQUESTS = 3;

/** Frequency of progress logging (every N pages) */
const PROGRESS_LOG_FREQUENCY_PAGES = 5;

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
  rows: Array<{
    row: Record<string, unknown>;
  }>;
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

  // Bounded reads take the first response as-is, with no pagination or 422 backoff.
  const singleRequest = userLimit !== undefined && userLimit <= MAX_PAGE_SIZE;
  const isWebUI = Boolean(cliState.webUI);
  let progressBar: cliProgress.SingleBar | undefined;

  function updateProgress() {
    if (progressBar && !isCI()) {
      progressBar.update(Math.min(tests.length, userLimit ?? totalRows ?? tests.length));
    }
  }

  function initialize(data: HuggingFaceResponse, cached: boolean) {
    // Smart logging: contextual info with cache status on first successful request
    const config = queryParams.get('config') || 'default';
    const split = queryParams.get('split') || 'test';
    const limitStr = userLimit ? ` (limit: ${userLimit})` : '';
    const cacheStr = cached ? ' [cached]' : '';

    logger.info(
      `[HF Dataset] ${owner}/${repo} [${split}/${config}]: ${data.num_rows_total} rows${limitStr}${cacheStr}`,
    );

    if (singleRequest) {
      return;
    }

    totalRows = data.num_rows_total;
    const progressTotal = userLimit ?? totalRows;
    if (!isWebUI && !isCI() && progressTotal > MAX_PAGE_SIZE) {
      progressBar = new cliProgress.SingleBar(
        {
          format: 'Downloading dataset [{bar}] {percentage}% | {value}/{total} rows | ETA: {eta}s',
          hideCursor: true,
          stopOnComplete: true,
        },
        cliProgress.Presets.shades_classic,
      );
      progressBar.start(progressTotal, 0);
    }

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
  }

  async function prefetchPages(
    pagesRemaining: number,
    totalNeeded: number,
    headers: Record<string, string>,
  ) {
    const offsets = Array.from(
      { length: Math.min(MAX_CONCURRENT_REQUESTS, pagesRemaining) - 1 },
      (_, i) => tests.length + i * pageSize,
    );
    const prefetches = offsets.map((futureOffset) => {
      const url = getPageUrl(futureOffset, Math.min(pageSize, totalNeeded - futureOffset));
      return fetchWithCache<HuggingFaceResponse>(url, { headers });
    });
    logger.debug(`[HF Dataset] Fetching ${prefetches.length} pages concurrently`);

    // allSettled preserves request order. Accept only contiguous rows so the
    // main loop retries from the gap after a failed, empty or short page.
    const results = await Promise.allSettled(prefetches);
    for (const [i, result] of results.entries()) {
      const pageOffset = offsets[i];
      if (pageOffset !== tests.length) {
        break;
      }
      if (
        result.status === 'rejected' ||
        !(result.value.status >= 200 && result.value.status < 300)
      ) {
        const errorInfo =
          result.status === 'rejected'
            ? String(result.reason || 'HTTP unknown')
            : `HTTP ${result.value.status ?? 'unknown'}`;
        logger.warn(`[HF Dataset] Concurrent fetch at offset ${pageOffset} failed: ${errorInfo}`);
        break;
      }
      const concurrentData = result.value.data;
      if (!concurrentData) {
        logger.warn(
          `[HF Dataset] Concurrent fetch at offset ${pageOffset} returned success but no data`,
        );
        break;
      }
      if (totalRows === undefined && typeof concurrentData.num_rows_total === 'number') {
        totalRows = concurrentData.num_rows_total;
      }
      for (const { row } of concurrentData.rows) {
        if (tests.length >= totalNeeded) {
          break;
        }
        tests.push(toTestCase(row));
      }
    }
    updateProgress();
    logger.debug(
      `[HF Dataset] Processed ${prefetches.length} concurrent pages, now at offset ${tests.length}`,
    );
  }

  try {
    while (true) {
      const offset = tests.length;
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
      logger.debug(
        singleRequest
          ? `[HF Dataset] Single request optimization for ${owner}/${repo} (limit: ${userLimit})`
          : `[HF Dataset] Fetching page from ${url}`,
      );

      const hfToken =
        getEnvString('HF_TOKEN') ||
        getEnvString('HF_API_TOKEN') ||
        getEnvString('HUGGING_FACE_HUB_TOKEN');
      const headers: Record<string, string> = {};
      if (hfToken) {
        if (!singleRequest) {
          logger.debug('[HF Dataset] Using token for authentication');
        }
        headers.Authorization = `Bearer ${hfToken}`;
      }

      // Use fetchWithCache defaults (30s timeout, json format, 4 retries)
      const response = await fetchWithCache<HuggingFaceResponse>(url, { headers });

      if (response.status < 200 || response.status >= 300) {
        if (!singleRequest && response.status === 422) {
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
      if (!singleRequest && data.rows.length === 0 && !isDatasetExhausted) {
        const error = `[HF Dataset] Received an empty page at offset ${offset} before reaching ${data.num_rows_total} total rows. Aborting to avoid retrying the same page indefinitely.\nFetched ${url}`;
        logger.error(error);
        throw new Error(error);
      }

      if (offset === 0) {
        initialize(data, response.cached);
      }

      for (const { row } of data.rows) {
        tests.push(toTestCase(row));
      }
      if (singleRequest) {
        break;
      }
      updateProgress();
      if (offset > 0) {
        logger.debug(
          `[HF Dataset] Received ${data.rows.length} rows (${tests.length}/${userLimit || data.num_rows_total})`,
        );
        totalRows ??= data.num_rows_total;
      }

      // Check if we've reached user's limit or end of dataset
      if (userLimit && tests.length >= userLimit) {
        logger.debug(`[HF Dataset] Reached user-specified limit of ${userLimit}`);
        break;
      }

      // Check if we've fetched all rows
      if (tests.length >= data.num_rows_total) {
        logger.debug(`[HF Dataset] Finished fetching all rows`);
        break;
      }

      // Concurrent fetching optimization for large datasets
      const totalNeeded = userLimit || data.num_rows_total;
      const remainingRows = totalNeeded - tests.length;
      const pagesRemaining = Math.ceil(remainingRows / pageSize);

      if (
        pagesRemaining > CONCURRENT_FETCH_PAGES_THRESHOLD &&
        tests.length < totalNeeded * CONCURRENT_FETCH_PROGRESS_THRESHOLD
      ) {
        await prefetchPages(pagesRemaining, totalNeeded, headers);
      }

      // Progress logging for large datasets (every PROGRESS_LOG_FREQUENCY_PAGES pages)
      if (tests.length > 0 && tests.length % (pageSize * PROGRESS_LOG_FREQUENCY_PAGES) === 0) {
        const progress = Math.round((tests.length / totalNeeded) * 100);
        logger.info(
          `[HF Dataset] ${owner}/${repo}: ${progress}% (${tests.length}/${totalNeeded} rows)`,
        );
      } else {
        logger.debug(`[HF Dataset] Fetching next page starting at offset ${tests.length}`);
      }
    }
  } finally {
    progressBar?.stop();
  }

  const finalTests =
    !singleRequest && userLimit && tests.length > userLimit ? tests.slice(0, userLimit) : tests;
  logger.debug(`[HF Dataset] Successfully loaded ${finalTests.length} test cases`);
  return finalTests;
}
