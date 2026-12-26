import cliProgress from 'cli-progress';
import { type FetchWithCacheResult, fetchWithCache } from '../cache';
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

function assertHuggingFaceDatasetResponse(
  dataset: string,
  { status, headers }: FetchWithCacheResult<unknown>,
): void {
  if (status >= 200 && status < 300) {
    return;
  }

  // The response body and query string can contain credentials or private data.
  let hint = 'Try again later.';
  if (status === 401 || status === 403) {
    hint = 'Confirm dataset access and set HF_TOKEN with read permission.';
  } else if (headers?.['x-error-code'] === 'StorageQuotaExceededError') {
    hint = 'The dataset owner has run out of storage. Choose another dataset.';
  } else if (status === 404 || status === 422) {
    hint = 'Check the dataset name, split and configuration.';
  }
  throw new DatasetError(`Could not load ${dataset} from Hugging Face (HTTP ${status}). ${hint}`);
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
  if (retrySmallerPage && response.status === 422) {
    return undefined;
  }
  assertHuggingFaceDatasetResponse(dataset, response);
  try {
    return { ...response, data: JSON.parse(response.data) as T };
  } catch {
    await response.deleteFromCache?.();
    throw new DatasetError(`Invalid JSON from Hugging Face for ${dataset}. Try again later.`);
  }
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

  const dataset = `${owner}/${repo}`;
  const pageParams = new URLSearchParams(queryParams);
  async function fetchPage(offset: number, length: number) {
    pageParams.set('offset', offset.toString());
    pageParams.set('length', length.toString());
    const url = `${baseUrl}?dataset=${encodeURIComponent(dataset)}&${pageParams.toString()}`;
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

      logger.debug(`[HF Dataset] Fetching ${dataset} at offset ${offset}`);

      const response = prefetched.get(offset) ?? (await fetchPage(offset, requestedLength));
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

        progressBar.initialize(data.num_rows_total, userLimit);

        // Reduce memory use for large rows. Never increase a page size that
        // the server already forced us to reduce.
        const average = JSON.stringify(data.rows).length / (data.rows.length || 1);
        if (average > 1024) {
          pageSize = Math.min(pageSize, average > 2048 ? 50 : 75);
        }
      }

      for (const { row } of data.rows) {
        // Some datasets contain null records. Count them for pagination only.
        if (row === null) {
          continue;
        }
        tests.push({ vars: row as Vars, options: { disableVarExpansion: true } });
      }
      progressBar.update(data.rows.length);
      offset += data.rows.length;
      const totalNeeded = Math.min(userLimit ?? data.num_rows_total, data.num_rows_total);
      if (offset >= totalNeeded) {
        break;
      }

      // Never skip a gap after a short or failed speculative request.
      // Every page is consumed and validated by the same sequential loop.
      if (!prefetched.has(offset)) {
        prefetched.clear();
        if (
          totalNeeded - offset > CONCURRENT_FETCH_PAGES_THRESHOLD * pageSize &&
          offset < totalNeeded * CONCURRENT_FETCH_PROGRESS_THRESHOLD
        ) {
          const pages = Array.from({ length: MAX_CONCURRENT_REQUESTS - 1 }, (_, i) =>
            fetchPage(offset + i * pageSize, pageSize),
          );
          const responses = await Promise.allSettled(pages);
          for (const [i, result] of responses.entries()) {
            if (result.status === 'fulfilled' && result.value) {
              prefetched.set(offset + i * pageSize, result.value);
            }
          }
        }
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

    return userLimit ? tests.slice(0, userLimit) : tests;
  } finally {
    progressBar.stop();
  }
}
