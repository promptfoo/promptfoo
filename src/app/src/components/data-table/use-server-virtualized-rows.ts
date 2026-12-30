import * as React from 'react';

import type { DataTableServerVirtualization } from './types';

type ServerVirtualizedRowsRange = {
  startIndex: number;
  endIndex: number;
  signal: AbortSignal;
};

type ServerVirtualizedRowsResult<TData> = {
  rows: TData[];
  offset?: number;
};

const EMPTY_INITIAL_ROWS: never[] = [];

interface UseServerVirtualizedRowsOptions<TData> {
  initialRows?: TData[];
  rowCount: number;
  pageSize: number;
  fetchRows: (range: ServerVirtualizedRowsRange) => Promise<ServerVirtualizedRowsResult<TData>>;
  prunePages?: number;
  resetKey?: unknown;
}

interface UseServerVirtualizedRowsResult<TData> {
  serverVirtualization: DataTableServerVirtualization<TData>;
  loadedRowCount: number;
}

function indexRows<TData>(rows: TData[] = []) {
  return new Map(rows.map((row, index) => [index, row]));
}

export function useServerVirtualizedRows<TData>({
  initialRows = EMPTY_INITIAL_ROWS,
  rowCount,
  pageSize,
  fetchRows,
  prunePages = 2,
  resetKey,
}: UseServerVirtualizedRowsOptions<TData>): UseServerVirtualizedRowsResult<TData> {
  const [rowsByIndex, setRowsByIndex] = React.useState<Map<number, TData>>(() =>
    indexRows(initialRows),
  );
  const [loadingIndexes, setLoadingIndexes] = React.useState<Map<number, number>>(new Map());

  const rowsByIndexRef = React.useRef(rowsByIndex);
  rowsByIndexRef.current = rowsByIndex;
  const loadingIndexesRef = React.useRef(loadingIndexes);
  loadingIndexesRef.current = loadingIndexes;
  const previousSeed = React.useRef({ initialRows, rowCount, resetKey });
  const requestIdRef = React.useRef(0);
  const resetGenerationRef = React.useRef(0);

  React.useLayoutEffect(() => {
    const previous = previousSeed.current;
    const reset = !Object.is(previous.resetKey, resetKey);
    const changed =
      initialRows.length !== previous.initialRows.length ||
      initialRows.some((row, i) => !Object.is(row, previous.initialRows[i]));
    previousSeed.current = { initialRows, rowCount, resetKey };
    if (!reset && !changed && rowCount === previous.rowCount) {
      return;
    }
    // Retire every pending request, even if the first page hasn't arrived yet.
    resetGenerationRef.current++;
    setLoadingIndexes(new Map());
    // A sort change can arrive before its new seed. Don't render the old order.
    setRowsByIndex(reset && !changed ? new Map() : indexRows(initialRows));
  }, [initialRows, rowCount, resetKey]);

  const loadRows = React.useCallback(
    async ({ startIndex, endIndex, signal }: ServerVirtualizedRowsRange) => {
      if (rowCount <= 0 || pageSize <= 0 || signal.aborted) {
        return;
      }

      const alignedStart = Math.max(0, Math.floor(startIndex / pageSize) * pageSize);
      const alignedEnd = Math.ceil((endIndex + 1) / pageSize) * pageSize - 1;
      const cappedEnd = Math.min(Math.max(alignedStart, alignedEnd), rowCount - 1);
      if (cappedEnd < alignedStart) {
        return;
      }

      let needsLoad = false;
      for (let index = alignedStart; index <= cappedEnd; index += 1) {
        if (!rowsByIndexRef.current.has(index) && !loadingIndexesRef.current.has(index)) {
          needsLoad = true;
          break;
        }
      }
      if (!needsLoad) {
        return;
      }

      const requestId = (requestIdRef.current += 1);
      const requestGeneration = resetGenerationRef.current;

      setLoadingIndexes((prev) => {
        const next = new Map(prev);
        for (let index = alignedStart; index <= cappedEnd; index += 1) {
          next.set(index, requestId);
        }
        return next;
      });

      try {
        const { rows, offset = alignedStart } = await fetchRows({
          startIndex: alignedStart,
          endIndex: cappedEnd,
          signal,
        });

        if (signal.aborted || requestGeneration !== resetGenerationRef.current) {
          return;
        }

        setRowsByIndex((prev) => {
          const next = new Map(prev);
          rows.forEach((row, index) => {
            next.set(offset + index, row);
          });

          const pruneStart = Math.max(0, alignedStart - pageSize * prunePages);
          const pruneEnd = cappedEnd + pageSize * prunePages;
          for (const index of next.keys()) {
            if (index < pruneStart || index > pruneEnd) {
              next.delete(index);
            }
          }
          return next;
        });
      } finally {
        setLoadingIndexes((prev) => {
          const next = new Map(prev);
          let changed = false;
          for (let index = alignedStart; index <= cappedEnd; index += 1) {
            if (next.get(index) === requestId) {
              next.delete(index);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    },
    [fetchRows, pageSize, prunePages, rowCount],
  );

  const serverVirtualization = React.useMemo<DataTableServerVirtualization<TData>>(
    () => ({
      rowCount,
      pageSize,
      getRow: (index) => rowsByIndex.get(index),
      loadRows,
      isRowLoading: (index) => loadingIndexes.has(index),
    }),
    [loadRows, loadingIndexes, pageSize, rowCount, rowsByIndex],
  );

  return {
    serverVirtualization,
    loadedRowCount: rowsByIndex.size,
  };
}
