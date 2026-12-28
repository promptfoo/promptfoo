import cliProgress from 'cli-progress';
import {
  type FetchWithCacheResult,
  fetchWithCache,
  getHeadersForCacheKey,
  getScopedCacheKey,
} from '../cache';
import cliState from '../cliState';
import { getEnvString, isCI } from '../envars';
import logger from '../logger';
import { DatasetError, type TestCase, type Vars } from '../types/index';

export { DatasetError };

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
  rows: Array<{
    row: Record<string, unknown> | null;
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

function getHuggingFaceDatasetHeaders(): Record<string, string> {
  const token =
    getEnvString('HF_TOKEN') ||
    getEnvString('HF_API_TOKEN') ||
    getEnvString('HUGGING_FACE_HUB_TOKEN');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Processed images from gated datasets must respect the same credential
// fingerprint and cache namespace as the requests that authorized them.
export function datasetAccessKey() {
  const headers = getHuggingFaceDatasetHeaders();
  return getScopedCacheKey(
    JSON.stringify(
      getHeadersForCacheKey('https://datasets-server.huggingface.co/rows', { headers }),
    ),
  );
}

function datasetRequestError(
  dataset: string,
  { status, headers }: FetchWithCacheResult<unknown>,
): DatasetError {
  // The response body and query string can contain credentials or private data.
  let hint = 'Try again later.';
  if (status === 401 || status === 403) {
    hint = 'Confirm dataset access and set HF_TOKEN with read permission.';
  } else if (headers?.['x-error-code'] === 'StorageQuotaExceededError') {
    hint = 'The dataset owner has run out of storage. Choose another dataset.';
  } else if (status === 404 || status === 422) {
    hint = 'Check the dataset name, split and configuration.';
  }
  return new DatasetError(`Could not load ${dataset} from Hugging Face (HTTP ${status}). ${hint}`);
}

// Gated endpoints can return plain text, even on JSON routes. Check the
// status first so parser errors never expose a response body or private query.
export async function fetchDatasetJson<T>(dataset: string, url: string, retrySmallerPage = false) {
  if (
    !['https://huggingface.co', 'https://datasets-server.huggingface.co'].includes(
      new URL(url).origin,
    )
  ) {
    throw new DatasetError('Invalid Hugging Face dataset origin.');
  }
  const response = await fetchWithCache<string>(
    url,
    { headers: getHuggingFaceDatasetHeaders() },
    undefined,
    'text',
  );
  if (response.status !== 200) {
    await response.deleteFromCache?.();
    if (retrySmallerPage && response.status === 422) {
      return undefined;
    }
    throw datasetRequestError(dataset, response);
  }
  try {
    return { ...response, data: JSON.parse(response.data) as T };
  } catch {
    await response.deleteFromCache?.();
    throw new DatasetError(`Invalid JSON from Hugging Face for ${dataset}. Try again later.`);
  }
}

function datasetLimit(queryParams: URLSearchParams, limit?: number) {
  const queryParamLimit = queryParams.get('limit');
  let userLimit = limit;
  if (userLimit === undefined && queryParamLimit !== null) {
    userLimit = queryParamLimit.trim() === '' ? Number.NaN : Number(queryParamLimit);
  }
  if (userLimit !== undefined && (!Number.isSafeInteger(userLimit) || userLimit < 0)) {
    throw new Error('[HF Dataset] Invalid limit: expected a finite non-negative integer');
  }
  return userLimit;
}

// Only reduce the page size. The server may already have rejected larger pages.
function adjustPageSize({ rows }: HuggingFaceResponse, size: number) {
  const average = JSON.stringify(rows).length / (rows.length || 1);
  return average > 1024 ? Math.min(size, average > 2048 ? 50 : 75) : size;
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
  const userLimit = datasetLimit(queryParams, limit);
  let totalNeeded = userLimit ?? Number.POSITIVE_INFINITY;

  const dataset = `${owner}/${repo}`;
  // The URI path owns the dataset. Duplicate keys can select a different dataset on the server.
  queryParams.delete('dataset');
  async function fetchPage(offset: number, length: number) {
    queryParams.set('offset', offset.toString());
    queryParams.set('length', length.toString());
    const url = `${baseUrl}?dataset=${encodeURIComponent(dataset)}&${queryParams.toString()}`;
    const response = await fetchDatasetJson<HuggingFaceResponse>(dataset, url, length > 1);
    if (!response) {
      return response;
    }

    // Check prefetched pages too, so a retry can fetch the missing rows from the server.
    const { data } = response;
    if (
      !Array.isArray(data?.rows) ||
      data.rows.some((item) => typeof item?.row !== 'object' || Array.isArray(item.row)) ||
      !Number.isSafeInteger(data.num_rows_total) ||
      data.num_rows_total < 0
    ) {
      await response.deleteFromCache?.();
      throw new DatasetError(`Hugging Face returned invalid rows for ${dataset}.`);
    }
    if (data.rows.length === 0) {
      await response.deleteFromCache?.();
      if (offset >= data.num_rows_total) {
        return response;
      }
      throw new DatasetError(
        `Hugging Face returned an empty page at offset ${offset} for ${dataset} before the end of the dataset. Try again later.`,
      );
    }
    return response;
  }

  const progressBar = new DatasetProgressBar();
  const prefetched = new Map<number, Awaited<ReturnType<typeof fetchPage>>>();

  async function prefetch() {
    if (prefetched.has(offset)) {
      return;
    }
    prefetched.clear();
    if (
      totalNeeded - offset <= CONCURRENT_FETCH_PAGES_THRESHOLD * pageSize ||
      offset >= totalNeeded * CONCURRENT_FETCH_PROGRESS_THRESHOLD
    ) {
      return;
    }
    // Leave gaps after short or failed requests for the sequential loop to retry.
    await Promise.allSettled(
      Array.from({ length: MAX_CONCURRENT_REQUESTS - 1 }, async (_, i) => {
        const start = offset + i * pageSize;
        prefetched.set(start, await fetchPage(start, pageSize));
      }),
    );
  }

  try {
    while (offset < totalNeeded) {
      const requestedLength = Math.min(pageSize, totalNeeded - offset);
      logger.debug(`[HF Dataset] Fetching ${dataset} at offset ${offset}`);

      // A prefetched 422 is stored as undefined. Reduce the page size without resending it.
      const response = prefetched.has(offset)
        ? prefetched.get(offset)
        : await fetchPage(offset, requestedLength);
      prefetched.delete(offset);
      if (!response) {
        prefetched.clear();
        pageSize = Math.floor(requestedLength / 2);
        logger.warn(
          `[HF Dataset] ${dataset}: HTTP 422 at offset ${offset}. Reducing page size from ${requestedLength} to ${pageSize} and retrying.`,
        );
        continue;
      }

      const { data } = response;
      totalNeeded = Math.min(userLimit ?? data.num_rows_total, data.num_rows_total);
      if (offset === 0) {
        logger.info(
          `[HF Dataset] ${dataset} [${queryParams.get('split')}/${queryParams.get('config')}]: ${totalNeeded} of ${data.num_rows_total} rows${response.cached ? ' [cached]' : ''}`,
        );
        progressBar.initialize(data.num_rows_total, userLimit);
        pageSize = adjustPageSize(data, pageSize);
      }

      for (let i = 0; i < data.rows.length && offset + i < totalNeeded; i++) {
        const { row } = data.rows[i];
        // Some datasets contain null records. Count them for pagination only.
        if (row === null) {
          continue;
        }
        tests.push({ vars: row as Vars, options: { disableVarExpansion: true } });
      }
      progressBar.update(data.rows.length);
      offset += data.rows.length;
      if (offset < totalNeeded && offset % (pageSize * PROGRESS_LOG_FREQUENCY_PAGES) === 0) {
        const progress = Math.round((offset / totalNeeded) * 100);
        logger.info(`[HF Dataset] ${dataset}: ${progress}% (${offset}/${totalNeeded} rows)`);
      }
      await prefetch();
    }

    return tests.length > totalNeeded ? tests.slice(0, totalNeeded) : tests;
  } finally {
    progressBar.stop();
  }
}
