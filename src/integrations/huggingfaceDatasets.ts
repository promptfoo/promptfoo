import cliProgress from 'cli-progress';
import { fetchWithCache } from '../cache';
import cliState from '../cliState';
import { getEnvString, isCI } from '../envars';
import logger from '../logger';

import type { TestCase, Vars } from '../types/index';

export function getDatasetHeaders(): Record<string, string> {
  const token =
    getEnvString('HF_TOKEN') ||
    getEnvString('HF_API_TOKEN') ||
    getEnvString('HUGGING_FACE_HUB_TOKEN');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Largest page the datasets server returns; it rejects a larger `length` with 422 */
const MAX_PAGE_SIZE = 100;

/** Progress threshold (80%) below which concurrent fetching is enabled */
const CONCURRENT_FETCH_PROGRESS_THRESHOLD = 0.8;

/** Frequency of progress logging (every N pages) */
const PROGRESS_LOG_FREQUENCY_PAGES = 5;

function startProgress(total: number) {
  if (cliState.webUI || isCI() || total <= MAX_PAGE_SIZE) {
    return;
  }
  const bar = new cliProgress.SingleBar(
    {
      format: 'Downloading dataset [{bar}] {percentage}% | {value}/{total} rows | ETA: {eta}s',
      hideCursor: true,
      stopOnComplete: true,
    },
    cliProgress.Presets.shades_classic,
  );
  bar.start(total, 0);
  return bar;
}

interface HuggingFaceResponse {
  num_rows_total: number;
  rows: Array<{ row: Vars | null }>;
}

export function parseDatasetPath(path: string): {
  owner: string;
  repo: string;
  queryParams: URLSearchParams;
} {
  // Remove the huggingface://datasets/ prefix and split into path and query
  const [pathPart, queryPart] = path.replace('huggingface://datasets/', '').split('?');
  const [owner, repo] = pathPart.split('/');

  const queryParams = new URLSearchParams({ split: 'test', config: 'default' });
  for (const [key, value] of new URLSearchParams(queryPart)) {
    queryParams.set(key, value);
  }
  // The dataset in the path must match the one fetched with the caller's token.
  queryParams.delete('dataset');
  return { owner, repo, queryParams };
}

function rowLimit(param: string | null, limit?: number): number {
  if (limit === undefined) {
    if (param === null) {
      return Infinity;
    }
    limit = param.trim() === '' ? Number.NaN : Number(param);
  }
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error('[HF Dataset] Invalid limit: expected a finite non-negative integer');
  }
  return limit;
}

function pageSizeForRows(rows: HuggingFaceResponse['rows']): number {
  const averageSize = JSON.stringify(rows).length / rows.length;
  if (averageSize > 2048) {
    return 50;
  }
  return averageSize > 1024 ? 75 : MAX_PAGE_SIZE;
}

export async function fetchHuggingFaceDataset(
  datasetPath: string,
  limit?: number,
): Promise<TestCase[]> {
  const { owner, repo, queryParams } = parseDatasetPath(datasetPath);
  const dataset = `${owner}/${repo}`;
  const baseUrl = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}`;
  const headers = getDatasetHeaders();
  const tests: TestCase[] = [];
  let total = rowLimit(queryParams.get('limit'), limit);
  let pageSize = MAX_PAGE_SIZE;
  let offset = 0;
  let progress: cliProgress.SingleBar | undefined;

  async function requestPage(offset: number, length: number) {
    queryParams.set('offset', String(offset));
    queryParams.set('length', String(length));
    const response = await fetchWithCache<HuggingFaceResponse>(`${baseUrl}&${queryParams}`, {
      headers,
    });
    if (response.status !== 200) {
      await response.deleteFromCache?.();
      if (response.status === 422 && length > 1) {
        return undefined;
      }
      const detail = response.status === 422 ? ' after reducing page size' : '';
      throw new Error(`[HF Dataset] Failed to fetch ${dataset}: HTTP ${response.status}${detail}`);
    }
    const { rows, num_rows_total: count } = response.data ?? {};
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !Array.isArray(rows) ||
      rows.some((item) => typeof item?.row !== 'object' || Array.isArray(item.row))
    ) {
      await response.deleteFromCache?.();
      throw new Error(`[HF Dataset] Invalid page at offset ${offset} for ${dataset}.`);
    }
    if (!rows.length && offset < count) {
      await response.deleteFromCache?.();
      throw new Error(`[HF Dataset] Received an empty page at offset ${offset} for ${dataset}.`);
    }
    return response;
  }

  function appendRows(rows: HuggingFaceResponse['rows']) {
    for (const { row } of rows) {
      if (offset >= total) {
        break;
      }
      offset++;
      if (row !== null) {
        tests.push({ vars: row, options: { disableVarExpansion: true } });
      }
    }
    progress?.update(offset);
  }

  async function prefetch() {
    const pages = [offset, offset + pageSize].map((i) => requestPage(i, pageSize));
    // Consume only contiguous rows. Retry any gap through the normal request path.
    for (const result of await Promise.allSettled(pages)) {
      if (result.status === 'rejected' || !result.value) {
        logger.warn(`[HF Dataset] Retrying failed prefetch at offset ${offset}`);
        break;
      }
      const rows = result.value.data.rows;
      appendRows(rows);
      if (rows.length !== pageSize) {
        break;
      }
    }
  }

  async function fetchPage(offset: number) {
    const length = Math.min(pageSize, total - offset);
    const response = await requestPage(offset, length);
    if (!response) {
      pageSize = Math.floor(length / 2);
      logger.warn(
        `[HF Dataset] Received 422 at offset ${offset}. Retrying with page size ${pageSize}.`,
      );
      return;
    }
    const { num_rows_total, rows } = response.data;
    total = Math.min(total, num_rows_total);
    if (offset === 0) {
      logger.info(
        `[HF Dataset] ${dataset} [${queryParams.get('split')}/${queryParams.get('config')}]: ${total} of ${num_rows_total} rows${response.cached ? ' [cached]' : ''}`,
      );
      progress = startProgress(total);
      if (rows.length < total) {
        pageSize = Math.min(pageSize, pageSizeForRows(rows));
      }
    }
    return rows;
  }

  try {
    while (offset < total) {
      const rows = await fetchPage(offset);
      if (!rows) {
        continue;
      }
      appendRows(rows);
      if (total - offset > pageSize * 2 && offset < total * CONCURRENT_FETCH_PROGRESS_THRESHOLD) {
        await prefetch();
      }
      if (offset && offset % (pageSize * PROGRESS_LOG_FREQUENCY_PAGES) === 0) {
        logger.info(`[HF Dataset] ${dataset}: ${offset}/${total} rows`);
      }
    }
    return tests;
  } finally {
    progress?.stop();
  }
}
