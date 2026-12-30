import { deferred } from '@app/tests/apiMocks';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useServerVirtualizedRows } from './use-server-virtualized-rows';

type Options = Parameters<typeof useServerVirtualizedRows<string>>[0];
type CacheOptions = Partial<Omit<Options, 'fetchRows'>>;

type ResponsePage = Awaited<ReturnType<Options['fetchRows']>>;

function mountCache(initialProps: CacheOptions = {}) {
  const fetchRows = vi.fn<Options['fetchRows']>().mockResolvedValue({ rows: [] });
  const { result, rerender } = renderHook(
    (options) => useServerVirtualizedRows({ rowCount: 12, pageSize: 2, fetchRows, ...options }),
    { initialProps },
  );
  const cache = () => result.current.serverVirtualization;

  async function load(
    startIndex: number,
    endIndex = startIndex,
    signal = new AbortController().signal,
  ) {
    await act(async () => {
      await cache().loadRows({ startIndex, endIndex, signal });
    });
  }

  function startLoad(
    startIndex: number,
    endIndex = startIndex,
    signal = new AbortController().signal,
  ) {
    const { promise, resolve } = deferred<ResponsePage>();
    fetchRows.mockReturnValueOnce(promise);
    let pending: void | Promise<void>;
    act(() => {
      pending = cache().loadRows({ startIndex, endIndex, signal });
    });
    return async (page: ResponsePage) => {
      await act(async () => {
        resolve(page);
        await pending;
      });
    };
  }

  return {
    fetchRows,
    load,
    startLoad,
    rerender,
    row: (index: number) => cache().getRow(index),
    count: () => result.current.loadedRowCount,
    loading: (index: number) => cache().isRowLoading?.(index),
  };
}

it('aligns the inclusive range to pages and places results at the response offset', async () => {
  const { fetchRows, row, load, loading, startLoad } = mountCache();
  const { signal } = new AbortController();
  const finish = startLoad(3, 4, signal);
  expect(fetchRows).toHaveBeenCalledWith({ startIndex: 2, endIndex: 5, signal });
  expect(loading(2)).toBe(true);
  expect(loading(5)).toBe(true);
  expect(loading(6)).toBe(false);
  await load(4, 5);
  expect(fetchRows).toHaveBeenCalledTimes(1);

  await finish({ rows: ['first', 'second'], offset: 3 });
  expect(row(2)).toBeUndefined();
  expect(row(3)).toBe('first');
  expect(row(4)).toBe('second');
  expect(loading(2)).toBe(false);
  expect(loading(5)).toBe(false);
});

it('caps the last page at the final row and skips ranges entirely beyond the table', async () => {
  const { fetchRows, load } = mountCache({ rowCount: 5 });
  await load(6, 7);
  const { signal } = new AbortController();
  await load(4, 7, signal);
  expect(fetchRows).toHaveBeenCalledExactlyOnceWith({ startIndex: 4, endIndex: 4, signal });
});

it('drops cached and pending rows after a sort reset while the replacement page stays loading', async () => {
  const { startLoad, row, rerender, loading } = mountCache({
    initialRows: ['seed'],
    resetKey: 'date',
  });
  const finishOld = startLoad(1);
  rerender({ initialRows: ['seed'], resetKey: 'name' });
  expect(row(0)).toBeUndefined();
  const finishNew = startLoad(1);
  await finishOld({ rows: ['stale'] });
  expect(row(0)).toBeUndefined();
  expect(loading(0)).toBe(true);
  await finishNew({ rows: ['fresh'] });
  expect(row(0)).toBe('fresh');
  expect(loading(0)).toBe(false);
});

it.each([undefined, 'sorted'])(
  'keeps a fresh seed over a pending first page with reset=%s',
  async (resetKey) => {
    const { row, loading, startLoad, rerender } = mountCache();
    const finishOld = startLoad(0);
    rerender({ initialRows: ['fresh'], resetKey });
    expect(loading(0)).toBe(false);
    await finishOld({ rows: ['stale'] });
    expect(row(0)).toBe('fresh');
  },
);

it('discards a response after abort and allows the range to be retried', async () => {
  const { fetchRows, row, load, startLoad } = mountCache();
  const controller = new AbortController();
  const finish = startLoad(0, 1, controller.signal);
  controller.abort();
  await finish({ rows: ['aborted', 'aborted'] });
  fetchRows.mockResolvedValueOnce({ rows: ['retried'] });
  expect(row(0)).toBeUndefined();
  await load(0);
  expect(row(0)).toBe('retried');
});

it('retains indexed and fetched rows when the parent copies the seed array', async () => {
  const { fetchRows, row, count, load, rerender } = mountCache({ initialRows: ['a', 'b'] });
  await load(0);
  expect(fetchRows).not.toHaveBeenCalled();
  fetchRows.mockResolvedValue({ rows: ['c', 'd'] });
  await load(3);
  rerender({ initialRows: ['a', 'b'] });
  expect([row(0), row(1), row(2), row(3)]).toEqual(['a', 'b', 'c', 'd']);
  expect(count()).toBe(4);
  await load(0, 3);
  expect(fetchRows).toHaveBeenCalledTimes(1);
});

it.each([
  { change: 'seed order', initialRows: ['b', 'a'], rowCount: 12 },
  { change: 'seed length', initialRows: ['a'], rowCount: 12 },
  { change: 'total count', initialRows: ['a', 'b'], rowCount: 10 },
])(
  'refreshes the prefix and invalidates later pages on a change in $change',
  async ({ initialRows, rowCount }) => {
    const { fetchRows, row, count, load, rerender } = mountCache({ initialRows: ['a', 'b'] });
    fetchRows
      .mockResolvedValueOnce({ rows: ['c', 'd'] })
      .mockResolvedValueOnce({ rows: ['replacement'] });
    await load(2);
    expect(row(2)).toBe('c');
    rerender({ initialRows, rowCount });
    expect(row(0)).toBe(initialRows[0]);
    expect(row(1)).toBe(initialRows[1]);
    expect(row(2)).toBeUndefined();
    expect(count()).toBe(initialRows.length);
    await load(2);
    expect(row(2)).toBe('replacement');
  },
);

it('prunes distant pages while retaining the pages bordering the requested window', async () => {
  const { fetchRows, row, count, load } = mountCache({ prunePages: 1 });
  fetchRows.mockResolvedValueOnce({ rows: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'] });
  await load(0, 9);
  expect(count()).toBe(10);
  fetchRows.mockResolvedValueOnce({ rows: ['k', 'l'] });
  await load(10);
  expect(row(7)).toBeUndefined();
  expect(row(8)).toBe('i');
  expect(count()).toBe(4);
  fetchRows.mockResolvedValueOnce({ rows: ['g', 'h'] });
  await load(6);
  expect(row(9)).toBe('j');
  expect(row(10)).toBeUndefined();
  expect(count()).toBe(4);
});

it('ignores empty tables, invalid page sizes and pre-aborted loads', async () => {
  const { fetchRows, load, rerender } = mountCache({ rowCount: 0 });
  await load(0);
  rerender({ pageSize: 0 });
  await load(0);
  rerender({});
  await load(0, 1, AbortSignal.abort());
  expect(fetchRows).not.toHaveBeenCalled();
});
