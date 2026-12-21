import {
  deferred,
  delayedJsonResponse,
  getCallApiMock,
  resetCallApiMock,
} from '@app/tests/apiMocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useModelAuditHistoryStore as history } from './useModelAuditHistoryStore';

vi.mock('@app/utils/api');

const api = getCallApiMock();
const state = history.getState;
const failed = () => new Response(null, { status: 500 });
const abort = AbortSignal.abort().reason;
const scan = (id: string) => ({
  id,
  createdAt: 1,
  updatedAt: 2,
  modelPath: `/models/${id}.bin`,
  hasErrors: true,
  results: { path: `/models/${id}.bin`, success: false, issues: [] },
});
const alpha = scan('alpha');
const bravo = scan('bravo');
const charlie = scan('charlie');

beforeEach(() => {
  resetCallApiMock();
  history.setState(history.getInitialState());
});

describe('first page', () => {
  it('ends loading after a fetch error, suppressing aborts', async () => {
    api.mockResolvedValueOnce(failed()).mockRejectedValueOnce(abort);
    await state().fetchHistoricalScans();
    expect(state()).toMatchObject({
      historyError: 'Failed to fetch historical scans',
      isLoadingHistory: false,
    });
    await state().fetchHistoricalScans();
    expect(state()).toMatchObject({ historyError: null, isLoadingHistory: false });
  });

  it('keeps a newer request loading when an older request is aborted', async () => {
    const older = deferred<Response>();
    const newer = deferred<Response>();
    api.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const first = state().fetchHistoricalScans();
    const second = state().fetchHistoricalScans();
    older.reject(abort);
    await first;
    expect(state().isLoadingHistory).toBe(true);
    newer.resolve(Response.json({ scans: [bravo, alpha], total: 35 }));
    await second;
    expect(state()).toMatchObject({
      historicalScans: [bravo, alpha],
      totalCount: 35,
      isLoadingHistory: false,
      historyError: null,
    });
  });

  it.each(['success', 'failure'])('ignores an older %s after a newer response', async (outcome) => {
    const older = deferred<unknown>();
    const response = delayedJsonResponse(older.promise);
    api.mockResolvedValueOnce(response);
    const first = state().fetchHistoricalScans();
    await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
    api.mockResolvedValueOnce(Response.json({ scans: [bravo], total: 1 }));
    await state().fetchHistoricalScans();
    if (outcome === 'success') {
      older.resolve({ scans: [], total: 0 });
    } else {
      older.reject(new Error('Stale failure'));
    }
    await first;
    expect(state()).toMatchObject({
      historicalScans: [bravo],
      totalCount: 1,
      isLoadingHistory: false,
      historyError: null,
    });
  });
});

describe('virtualized rows', () => {
  it('retries the final range without replacing the first page', async () => {
    const signal = new AbortController().signal;
    const last = { startIndex: 50, endIndex: 84 };
    history.setState({ historicalScans: [alpha] });
    state().setSortModel([{ field: 'name', sort: 'asc' }]);
    api
      .mockResolvedValueOnce(failed())
      .mockResolvedValueOnce(Response.json({ scans: [bravo], total: 85 }));
    await expect(state().fetchHistoricalScanRange(last, signal)).rejects.toThrow(
      'Failed to fetch historical scans',
    );
    expect(state().historyError).toBe('Failed to fetch historical scans');

    const rows = await state().fetchHistoricalScanRange(last, signal);
    const [path, options] = api.mock.calls[1];
    const url = new URL(path, window.location.origin);
    expect(url.pathname).toBe('/model-audit/scans');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      offset: '50',
      limit: '35',
      sort: 'name',
      order: 'asc',
    });
    expect(options?.signal).toBe(signal);
    expect(rows).toEqual({ scans: [bravo], offset: 50, total: 85 });
    expect(state()).toMatchObject({
      historicalScans: [alpha],
      totalCount: 85,
      historyError: null,
      isLoadingHistory: false,
    });
  });

  it.each([
    [new Error('Offline'), 'Offline'],
    [abort, 'Previous error'],
    ['Offline', 'Failed to fetch history'],
  ] as const)('propagates %s and keeps the row count', async (error, historyError) => {
    history.setState({ historyError: 'Previous error', totalCount: 10 });
    api.mockRejectedValueOnce(error);
    await expect(state().fetchHistoricalScanRange({ startIndex: 0, endIndex: 24 })).rejects.toBe(
      error,
    );
    expect(state()).toMatchObject({ historyError, totalCount: 10, isLoadingHistory: false });
  });
});

it('loads a scan by its timestamped ID and returns null when it has been removed', async () => {
  const saved = scan('scan-2025-12-06T10:30:45');
  api
    .mockResolvedValueOnce(Response.json(saved))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(state().fetchScanById(saved.id)).resolves.toEqual(saved);
  expect(api.mock.calls[0][0]).toBe('/model-audit/scans/' + saved.id);
  await expect(state().fetchScanById(saved.id)).resolves.toBeNull();
});

it('propagates cancellation of a scan lookup', async () => {
  api.mockRejectedValueOnce(abort);
  await expect(state().fetchScanById('cancelled')).rejects.toBe(abort);
});

describe('optimistic deletion', () => {
  const message = 'Failed to delete scan';

  function beginDelete(id: string) {
    const { promise, resolve } = deferred<Response>();
    api.mockReturnValueOnce(promise);
    const result = state().deleteHistoricalScan(id);
    return {
      commit: async () => {
        resolve(new Response(null, { status: 204 }));
        await result;
      },
      rollback: async () => {
        resolve(failed());
        await expect(result).rejects.toThrow(message);
      },
    };
  }

  it('restores the count when an off-page deletion fails', async () => {
    history.setState({ historicalScans: [alpha], totalCount: 35 });
    const deletion = beginDelete('bravo');
    const optimistic = state();
    await deletion.rollback();
    expect(optimistic.totalCount).toBe(34);
    expect(state()).toMatchObject({
      historicalScans: [alpha],
      totalCount: 35,
      historyError: message,
    });
  });

  it('keeps the server total when a range refreshes during an off-page deletion', async () => {
    history.setState({ historicalScans: [alpha], totalCount: 30 });
    const deletion = beginDelete('bravo');
    api.mockResolvedValueOnce(Response.json({ scans: [bravo], total: 31 }));
    await state().fetchHistoricalScanRange({ startIndex: 25, endIndex: 29 });
    await deletion.rollback();
    expect(state()).toMatchObject({ historicalScans: [alpha], totalCount: 31 });
  });

  it.each([
    ['still off the first page', [bravo], [bravo]],
    ['newly on the first page', [bravo], [bravo, alpha]],
    ['back on the first page', [alpha, bravo], [bravo, alpha]],
  ] as const)(
    'keeps the refresh when deletion fails for a scan %s',
    async (_position, initial, refreshed) => {
      history.setState({ historicalScans: [...initial], totalCount: 30 });
      const deletion = beginDelete('alpha');
      api.mockResolvedValueOnce(Response.json({ scans: refreshed, total: 31 }));
      await state().fetchHistoricalScans();
      await deletion.rollback();
      expect(state()).toMatchObject({
        historicalScans: refreshed,
        totalCount: 31,
        historyError: message,
      });
    },
  );

  it.each(['before', 'after'])(
    'restores only the failed deletion when it settles %s a successful one',
    async (order) => {
      history.setState({ historicalScans: [alpha, bravo, charlie], totalCount: 35 });
      const failedDelete = beginDelete('bravo');
      const committed = beginDelete('alpha');
      const optimistic = state();
      if (order === 'before') {
        await failedDelete.rollback();
        await committed.commit();
      } else {
        await committed.commit();
        await failedDelete.rollback();
      }
      expect(optimistic).toMatchObject({ historicalScans: [charlie], totalCount: 33 });
      expect(state()).toMatchObject({
        historicalScans: [bravo, charlie],
        totalCount: 34,
        historyError: message,
      });
    },
  );

  it('restores server order after two failed deletions, even after a sort change', async () => {
    for (const rows of [
      [charlie, alpha, bravo],
      [bravo, alpha, charlie],
    ]) {
      history.setState({ historicalScans: rows, totalCount: 3 });
      const middle = beginDelete(rows[1].id);
      const first = beginDelete(rows[0].id);
      await middle.rollback();
      await first.rollback();
      expect(state()).toMatchObject({ historicalScans: rows, totalCount: 3 });
    }
  });

  it('restores server order when the second deletion fails first', async () => {
    history.setState({ historicalScans: [alpha, bravo, charlie], totalCount: 3 });
    const first = beginDelete('alpha');
    const second = beginDelete('bravo');
    await second.rollback();
    await first.rollback();
    expect(state()).toMatchObject({ historicalScans: [alpha, bravo, charlie], totalCount: 3 });
  });
});
