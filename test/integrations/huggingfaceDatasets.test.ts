import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../src/cache';
import { fetchHuggingFaceDataset } from '../../src/integrations/huggingfaceDatasets';
import telemetry from '../../src/telemetry';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { readStandaloneTestsFile } from '../../src/util/testCaseReader';

const path = 'huggingface://datasets/team/corpus';
const fetch = vi.fn<typeof globalThis.fetch>();
const keys = ['HF_TOKEN', 'HF_API_TOKEN', 'HUGGING_FACE_HUB_TOKEN'];
const run = (query = '', limit?: number, dataset = path) =>
  withFetchRetryContext(0, () =>
    withCacheEnabled(false, () => fetchHuggingFaceDataset(dataset + query, limit)),
  );

beforeEach(() => {
  fetch.mockReset().mockRejectedValue(new Error('Unexpected request'));
  vi.stubGlobal('fetch', fetch);
  for (const key of keys) {
    vi.stubEnv(key, undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);
function page(total: number, offset: number, length: number, text?: string) {
  const count = Math.min(length, total - offset);
  return Response.json({
    num_rows_total: total,
    rows: numbers(count).map((i) => ({ row: { n: offset + i, text } })),
  });
}
function query(url: unknown) {
  const { searchParams } = new URL(String(url));
  return { offset: Number(searchParams.get('offset')), length: Number(searchParams.get('length')) };
}
const error = (status: number, statusText = 'Denied') => Response.json({}, { status, statusText });

it('loads literal rows and their options with the dataset server defaults', async () => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  const row = { q: '{{env.SENTINEL}}', tags: ['a', 'b'], valid: false };
  fetch.mockResolvedValueOnce(Response.json({ num_rows_total: 1, rows: [{ row }] }));
  const result = await withFetchRetryContext(0, () =>
    withCacheEnabled(false, () => readStandaloneTestsFile(path)),
  );
  expect(result).toMatchObject([{ vars: row, options: { disableVarExpansion: true } }]);
  const url = new URL(String(fetch.mock.calls[0][0]));
  expect(url.origin + url.pathname).toBe('https://datasets-server.huggingface.co/rows');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    dataset: 'team/corpus',
    split: 'test',
    config: 'default',
    offset: '0',
    length: '100',
  });
  expect(new Headers(fetch.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
});

it('sends user selection with a single bounded request', async () => {
  fetch.mockResolvedValueOnce(page(500, 0, 1));
  expect(await run('?config=my+set&split=dev&limit=1')).toEqual([
    { vars: { n: 0 }, options: { disableVarExpansion: true } },
  ]);
  expect(fetch).toHaveBeenCalledOnce();
  const params = new URL(String(fetch.mock.calls[0][0])).searchParams;
  expect(Object.fromEntries(params)).toMatchObject({
    config: 'my set',
    split: 'dev',
    length: '1',
    offset: '0',
  });
});

it.each(keys)(
  'authenticates both bounded and paged reads using the first nonempty key %s',
  async (key) => {
    keys.forEach((name, i) => vi.stubEnv(name, i < keys.indexOf(key) ? '' : name));
    fetch.mockImplementation(async (url) => {
      const { offset, length } = query(url);
      return page(400, offset, length);
    });
    await run('', 1);
    await run();
    expect(fetch.mock.calls.length).toBeGreaterThan(2);
    for (const [, opts] of fetch.mock.calls) {
      expect(new Headers(opts?.headers).get('authorization')).toBe('Bearer ' + key);
    }
  },
);

it.each([
  ['?limit=0', undefined],
  ['?limit=invalid', 0],
] as const)('honors zero without a request for %s (argument %s)', async (q, n) => {
  expect(await run(q, n)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
it.each([
  ['?limit=2x', undefined],
  ['?limit=+', undefined],
  ['?limit=', undefined],
  ['?limit=1e309', undefined],
  ['?limit=9007199254740993', undefined],
  ['', -1],
  ['', 1.5],
  ['?limit=2', NaN],
] as const)('rejects malformed limit %s (%s) before downloading', async (q, n) => {
  await expect(run(q, n)).rejects.toThrow('Invalid limit');
  expect(fetch).not.toHaveBeenCalled();
});

it('overrides the query limit and includes the final partial page', async () => {
  fetch.mockImplementation(async (u) => {
    const { offset, length } = query(u);
    return page(420, offset, length);
  });
  const result = await run('?limit=0', 317);
  expect(result.map((t) => t.vars?.n)).toEqual(numbers(317));
  expect(result.every((t) => t.options?.disableVarExpansion)).toBe(true);
  expect(fetch.mock.calls.map(([u]) => query(u))).toEqual([
    { offset: 0, length: 100 },
    { offset: 100, length: 100 },
    { offset: 200, length: 100 },
    { offset: 300, length: 17 },
  ]);
});

it.each([
  ['empty', 0],
  ['short', 23],
  ['denied', -1],
] as const)('fills the gap after a %s prefetch', async (_name, count) => {
  let interrupted = false;
  fetch.mockImplementation(async (url) => {
    const { offset, length } = query(url);
    if (offset === 100 && !interrupted) {
      interrupted = true;
      return count < 0 ? error(403) : page(360, offset, count);
    }
    return page(360, offset, length);
  });
  const tests = await withCacheNamespace(randomUUID(), () =>
    withCacheEnabled(true, () => fetchHuggingFaceDataset(path)),
  );
  expect(interrupted).toBe(true);
  expect(tests.map((t) => t.vars?.n)).toEqual(numbers(360));
});

it.each([
  ['empty', 'empty page at offset 100'],
  ['denied', 'HF_TOKEN'],
] as const)('fails on a persistent %s gap', async (kind, message) => {
  fetch.mockImplementation(async (url) => {
    const { offset, length } = query(url);
    if (offset === 100) {
      return kind === 'empty' ? page(360, offset, 0) : error(403);
    }
    return page(360, offset, length);
  });
  await expect(run()).rejects.toThrow(message);
});
it.each([
  [206, '', 'Try again later'],
  [401, 'ExternalUnauthenticatedError', 'HF_TOKEN'],
  [403, 'GatedRepo', 'HF_TOKEN'],
  [501, 'StorageQuotaExceededError', 'storage'],
  [404, 'NotFound', 'split'],
] as const)(
  'explains a dataset error (HTTP %i) without exposing sensitive data',
  async (status, code, hint) => {
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: 'private value' },
        {
          status,
          statusText: 'private value',
          headers: { 'x-error-code': code },
        },
      ),
    );
    const result = run('?token=private-value', 2);
    await expect(result).rejects.toThrow(new RegExp(`team/corpus.*HTTP ${status}.*${hint}`));
    await expect(result).rejects.not.toThrow(/private/);
  },
);

it.each([
  [{ rows: [], num_rows_total: 500 }, 'empty page at offset 0'],
  [{ error: 'no rows' }, 'invalid rows for team/corpus'],
  [{ rows: [] }, 'invalid rows for team/corpus'],
  [{ rows: [null], num_rows_total: 1 }, 'invalid rows for team/corpus'],
] as const)('rejects %j without caching it for the next request', async (data, message) => {
  fetch.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(page(5, 0, 5));
  await withCacheNamespace(randomUUID(), () =>
    withCacheEnabled(true, async () => {
      await expect(fetchHuggingFaceDataset(path, 5)).rejects.toThrow(message);
      expect(fetch).toHaveBeenCalledOnce();
      await expect(fetchHuggingFaceDataset(path, 5)).resolves.toHaveLength(5);
    }),
  );
});
it('returns an empty dataset without hiding later records', async () => {
  fetch.mockResolvedValueOnce(page(0, 0, 0)).mockResolvedValueOnce(page(1, 0, 1));
  await withCacheNamespace(randomUUID(), () =>
    withCacheEnabled(true, async () => {
      expect(await fetchHuggingFaceDataset(path)).toEqual([]);
      expect(await fetchHuggingFaceDataset(path)).toHaveLength(1);
    }),
  );
});
it('recovers from the server rejecting large pages and keeps each row in order', async () => {
  fetch.mockImplementation(async (url) => {
    const { offset, length } = query(url);
    return offset > 0 && length > 40 ? error(422) : page(414, offset, length);
  });
  expect((await run()).map((t) => t.vars?.n)).toEqual(numbers(414));
  const retries = fetch.mock.calls.map(([url]) => query(url)).filter((q) => q.offset === 100);
  expect(retries.map((q) => q.length)).toEqual([100, 50, 25]);
});
it('fails when even the smallest request is rejected', async () => {
  fetch.mockImplementation(async () => error(422));
  await expect(run()).rejects.toThrow(/HTTP 422.*split/);
  expect(query(fetch.mock.calls.at(-1)![0]).length).toBe(1);
});
it('reduces page size for large rows', async () => {
  fetch.mockImplementation(async (url) => {
    const { offset, length } = query(url);
    return page(200, offset, length, 'x'.repeat(3000));
  });
  expect((await run()).map((t) => t.vars?.n)).toEqual(numbers(200));
  expect(query(fetch.mock.calls[1][0]).length).toBeLessThanOrEqual(50);
});

it.each([105, 150])(
  'bounds the second page by the dataset size %s and a 120-row limit',
  async (total) => {
    fetch.mockImplementation(async (url) => {
      const { offset, length } = query(url);
      return page(total, offset, length);
    });
    const count = Math.min(120, total);
    expect((await run('', 120)).map((row) => row.vars?.n)).toEqual(numbers(count));
    expect(fetch.mock.calls.map(([u]) => query(u))).toEqual([
      { offset: 0, length: 100 },
      { offset: 100, length: count - 100 },
    ]);
  },
);

it('keeps the URI dataset and paging authoritative during prefetch', async () => {
  fetch.mockImplementation(async (url) => {
    const { offset, length } = query(url);
    return page(400, offset, length);
  });
  const tests = await run(
    '?length=7&dataset=legacy&offset=50&tag=full+set',
    undefined,
    'huggingface://datasets/test owner/data+set',
  );
  expect(tests.map((row) => row.vars?.n)).toEqual(numbers(400));
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(
    [0, 100, 200, 300].map(
      (offset) =>
        'https://datasets-server.huggingface.co/rows?dataset=test%20owner%2Fdata%2Bset&split=test&config=default&length=100&offset=' +
        offset +
        '&tag=full+set',
    ),
  );
});

it('handles a non-JSON denial without surfacing the response body', async () => {
  fetch.mockResolvedValueOnce(new Response('private account', { status: 403 }));
  const response = run();
  await expect(response).rejects.toThrow(/403.*HF_TOKEN/);
  await expect(response).rejects.not.toThrow(/private/);
});

it('skips null records without replaying their offsets', async () => {
  fetch.mockResolvedValueOnce(Response.json({ num_rows_total: 2, rows: [{ row: null }] }));
  fetch.mockResolvedValueOnce(page(2, 1, 1));
  expect((await run()).map((t) => t.vars?.n)).toEqual([1]);
  expect(query(fetch.mock.calls[1][0]).offset).toBe(1);
});
