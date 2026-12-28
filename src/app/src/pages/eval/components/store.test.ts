import { deferred } from '@app/tests/apiMocks';
import { useTestTimers } from '@app/tests/timers';
import { act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useResultsViewSettingsStore, useTableStore } from './store';

const state = useTableStore.getState;
const emptyTable = { head: { prompts: [], vars: [] }, body: [] };
const send = vi.fn<typeof fetch>();
const reply = (data: unknown, status = 200) =>
  send.mockResolvedValueOnce(Response.json(data, { status }));
function respondWithTable(fields: Record<string, unknown> = {}) {
  reply({ table: emptyTable, ...fields });
}

function holdResponse() {
  const { promise, resolve: finish } = deferred<Response>();
  send.mockReturnValueOnce(promise);
  return finish;
}

beforeEach(() => {
  useTableStore.setState(useTableStore.getInitialState(), true);
  send.mockReset();
  vi.spyOn(globalThis, 'fetch').mockImplementation(send);
});

it('counts rated outputs across rows on fetch, unload and local replacement', async () => {
  const grade = { pass: true, score: 1, reason: 'manual' };
  const rated = {
    gradingResult: { ...grade, componentResults: [{ ...grade, assertion: { type: 'human' } }] },
  };
  const unrated = {
    gradingResult: { ...grade, componentResults: [{ ...grade, assertion: { type: 'equals' } }] },
  };
  respondWithTable({
    table: { ...emptyTable, body: [{ outputs: [rated, unrated] }, { outputs: [rated, rated] }] },
  });
  const data = await state().fetchEvalData('eval');
  expect(state().userRatedResultsCount).toBe(3);
  state().setTable(null);
  expect(state().userRatedResultsCount).toBe(0);
  state().setTable(data!.table);
  expect(state().userRatedResultsCount).toBe(3);
});

describe('filter options from the table response', () => {
  it.each([{}, { strategies: null, plugins: [] }])(
    'offers only the basic strategy when the red team config is %j',
    async (redteam) => {
      respondWithTable({ config: { redteam } });
      await state().fetchEvalData('redteam');
      expect(state().filters.options).toMatchObject({
        strategy: ['basic'],
        plugin: [],
        severity: [],
      });
    },
  );

  it('lists each policy once and uses the last matching name or inline position', async () => {
    const policy = (value?: unknown) => ({ id: 'policy', config: { policy: value } });
    const plugins = [
      policy({ id: 'bbbbbbbbbbbb', name: 'old' }),
      'pii',
      policy('hello'),
      policy(),
      policy({ id: 'aaaaaaaaaaaa' }),
      policy('hello'),
      policy({ id: 'bbbbbbbbbbbb', name: 'new' }),
    ];
    respondWithTable({ config: { redteam: { plugins } } });
    await state().fetchEvalData('redteam');
    const { options, policyIdToNameMap } = state().filters;
    expect(options.policy).toEqual(['2cf24dba5fb0', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
    expect(policyIdToNameMap).toStrictEqual({
      '2cf24dba5fb0': 'Custom Policy 5',
      aaaaaaaaaaaa: undefined,
      bbbbbbbbbbbb: 'new',
    });
  });

  it('discards red team, metric and metadata options when switching to a regular eval', async () => {
    respondWithTable({
      config: { redteam: { plugins: ['pii'] } },
      table: { ...emptyTable, head: { prompts: [{ metrics: { namedScores: { pii: 1 } } }] } },
    });
    await state().fetchEvalData('redteam');
    expect(state().filters.options.severity).not.toContain('informational');
    reply({ keys: ['owner'] });
    await state().fetchMetadataKeys('redteam');
    expect(state().metadataKeys).toEqual(['owner']);
    respondWithTable();
    await state().fetchEvalData('regular');
    const { options } = state().filters;
    expect(options.strategy).toBeUndefined();
    expect(options.plugin).toBeUndefined();
    expect(options.severity).toBeUndefined();
    expect(options.metric).toEqual([]);
    expect(state().metadataKeys).toEqual([]);
  });
});

describe('filter editing', () => {
  const metric = { type: 'metric', field: 'accuracy', operator: 'gt', value: '0' } as const;
  const filters = () => state().filters.values;

  it('resets both applied and unfinished filters', () => {
    state().addFilter(metric);
    state().addFilter({ ...metric, field: 'recall' });
    state().updateFilter({ ...filters()[1], value: '' });
    expect(state().filters.appliedCount).toBe(1);

    state().resetFilters();
    expect(state().filters).toMatchObject({ appliedCount: 0 });
    expect(filters()).toEqual([]);
  });

  it('uses current positions for delayed edits and ignores events after reset', () => {
    state().addFilter(metric);
    state().addFilter({ ...metric, field: 'recall', value: '' });
    const [first, second] = filters();
    state().removeFilter(first.id);
    state().updateFilter({ ...second, value: '1' });
    expect(filters()).toEqual([{ ...second, sortIndex: 0, value: '1' }]);
    expect(state().filters.appliedCount).toBe(1);

    state().resetFilters();
    const cleared = state();
    state().updateFilter(second);
    state().removeFilter(second.id);
    expect(state()).toBe(cleared);
  });

  it('inherits the edited first operator until there is a second filter', () => {
    state().addFilter(metric);
    state().updateFilter({ ...filters()[0], logicOperator: 'or' });
    state().addFilter(metric);
    expect(filters()[1].logicOperator).toBe('or');
  });

  it('inherits the second operator even after an explicit override on a later filter', () => {
    state().addFilter(metric);
    state().addFilter({ ...metric, logicOperator: 'or' });
    state().addFilter({ ...metric, logicOperator: 'and' });
    state().addFilter(metric);
    expect(filters().map((filter) => filter.logicOperator)).toEqual(['and', 'or', 'and', 'or']);
  });
});

describe('fetchEvalData', () => {
  it('sends the selected mode and filter value intact without eagerly fetching metadata', async () => {
    state().addFilter({
      type: 'metadata',
      field: 'plugin',
      operator: 'equals',
      value: 'a+b & "c" #1',
      logicOperator: 'or',
    });
    expect(state().filters.appliedCount).toBe(1);
    respondWithTable();

    await state().fetchEvalData('eval', {
      filterMode: 'user-rated',
      filters: state().filters.values,
    });

    expect(send).toHaveBeenCalledTimes(1);
    const url = new URL(String(send.mock.calls[0][0]), window.location.origin);
    expect(url.pathname).toBe('/api/eval/eval/table');
    expect(url.searchParams.get('filterMode')).toBe('user-rated');
    expect(JSON.parse(url.searchParams.get('filter')!)).toEqual({
      type: 'metadata',
      field: 'plugin',
      operator: 'equals',
      value: 'a+b & "c" #1',
      logicOperator: 'or',
    });
    expect(state().activeEvalQuery?.options.filterMode).toBe('user-rated');
    respondWithTable();
    await state().fetchEvalData('eval');
    expect(state().activeEvalQuery?.options.filterMode).toBe('all');
  });

  it('hides previous highlights during a new search and when clearing it', async () => {
    respondWithTable();
    await state().fetchEvalData('eval', { searchText: 'previous' });
    expect(state().shouldHighlightSearchText).toBe(true);
    respondWithTable();
    const search = state().fetchEvalData('eval', { searchText: 'new search' });
    expect(state().shouldHighlightSearchText).toBe(false);
    await search;
    expect(state().shouldHighlightSearchText).toBe(true);

    respondWithTable();
    await state().fetchEvalData('eval', { searchText: '' });
    expect(state().shouldHighlightSearchText).toBe(false);
  });

  it('keeps the foreground loading indicator through a failed background refresh', async () => {
    const finish = holdResponse();
    state().setIsStreaming(true);
    const loading = state().fetchEvalData('eval', { pageIndex: 1 });
    const late = holdResponse();
    const refresh = state().fetchEvalData('eval', { pageIndex: 1, skipLoadingState: true });
    expect(state()).toMatchObject({ isFetching: true, isStreaming: true });
    expect(send).toHaveBeenCalledTimes(1);
    finish(Response.json(withPage('second')));
    await loading;
    expect(state().table?.body[0].vars).toEqual(['second']);
    late(Response.json(null, { status: 500 }));
    expect(await refresh).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
    expect(state().table?.body[0].vars).toEqual(['second']);
    expect(state().activeEvalQuery?.options.pageIndex).toBe(1);
    expect(state().isFetching).toBe(false);
    state().setIsStreaming(false);
    expect(state().isStreaming).toBe(false);
  });

  const withPage = (name: string) => ({
    table: { head: emptyTable.head, body: [{ vars: [name], outputs: [], test: {} }] },
    totalCount: 120,
    filteredCount: 120,
  });

  it('does not let a delayed background refresh overwrite a newly selected page', async () => {
    const late = holdResponse();
    const refresh = state().fetchEvalData('eval', { pageIndex: 1, skipLoadingState: true });
    reply(withPage('third'));
    await state().fetchEvalData('eval', { pageIndex: 2 });
    late(Response.json(withPage('second')));
    await refresh;
    expect(state().table?.body[0].vars).toEqual(['third']);
    expect(state().activeEvalQuery?.options.pageIndex).toBe(2);
    expect(state().isFetching).toBe(false);
  });

  it('stops loading after HTTP rejection and ends the stream on disconnection', async () => {
    reply(null, 404);
    const pending = state().fetchEvalData('eval');
    expect(state().isFetching).toBe(true);
    expect(await pending).toBeNull();
    expect(state().isFetching).toBe(false);

    state().setIsStreaming(true);
    send.mockRejectedValueOnce(new Error('disconnected'));
    expect(await state().fetchEvalData('eval')).toBeNull();
    expect(state()).toMatchObject({ isStreaming: false, isFetching: false });
  });

  it('returns the table without flashing the loading indicator for a background refresh', async () => {
    respondWithTable({ id: 'refreshed' });
    const pending = state().fetchEvalData('eval', { skipLoadingState: true });
    expect(state().isFetching).toBe(false);
    expect((await pending)?.id).toBe('refreshed');
    expect(state().isFetching).toBe(false);
  });
});

it('keeps filtered scores on local edits and clears them when unfiltered or switching evals', async () => {
  const scores = [{ testPassCount: 0, namedScores: { accuracy: 0.9 } }];
  respondWithTable({ filteredMetrics: scores });
  await state().fetchEvalData('eval', { filterMode: 'failures' });
  expect(state().filteredMetrics).toEqual(scores);
  state().setTable(emptyTable);
  expect(state().filteredMetrics).toEqual(scores);
  respondWithTable({ filteredMetrics: null });
  await state().fetchEvalData('eval');
  expect(state().filteredMetrics).toBeNull();
  respondWithTable({ filteredMetrics: scores });
  await state().fetchEvalData('eval', { filterMode: 'failures' });
  expect(state().filteredMetrics).toEqual(scores);
  state().setEvalId('next');
  expect(state().filteredMetrics).toBeNull();
});

describe('fetchMetadataKeys', () => {
  it('keeps only public keys of the last requested evaluation', async () => {
    reply({
      keys: ['topic', '_promptfooFileMetadata', 'citations', 'author', '__promptfoo'],
    });

    expect(await state().fetchMetadataKeys('eval')).toEqual(['topic', 'author']);
    expect(state().metadataKeys).toEqual(['topic', 'author']);

    const finish = holdResponse();
    const late = state().fetchMetadataKeys('eval');
    reply({ keys: ['__promptfoo'] });
    expect(await state().fetchMetadataKeys('next')).toEqual([]);
    finish(Response.json({ keys: ['stale'] }));
    await late;
    expect(state().metadataKeys).toEqual([]);
  });

  it('reports a network error and stops loading', async () => {
    send.mockRejectedValueOnce(new Error('disconnected'));
    await state().fetchMetadataKeys('eval');
    expect(state()).toMatchObject({ metadataKeysError: true, currentMetadataKeysRequest: null });
  });

  it('aborts a stalled response body after 30 seconds without displaying an error', async () => {
    const timers = useTestTimers();
    try {
      send.mockImplementationOnce(
        async (_url, options) =>
          new Response(
            new ReadableStream({
              start(controller) {
                options?.signal?.addEventListener('abort', () =>
                  controller.error(new DOMException('', 'AbortError')),
                );
              },
            }),
          ),
      );

      const pending = state().fetchMetadataKeys('eval');
      await timers.advanceByAsync(29_999);
      expect(state().currentMetadataKeysRequest).not.toBeNull();
      await timers.advanceByAsync(1);
      expect(state()).toMatchObject({
        currentMetadataKeysRequest: null,
        metadataKeysError: false,
      });
      await pending;
    } finally {
      timers.restore();
    }
  });
});

describe('useResultsViewSettingsStore', () => {
  beforeEach(() => {
    localStorage.removeItem('eval-settings');
    act(() => {
      useResultsViewSettingsStore.setState(useResultsViewSettingsStore.getInitialState(), true);
    });
  });

  it('defaults chart visibility to auto mode until the user toggles it', () => {
    expect(useResultsViewSettingsStore.getState().showCharts).toBeNull();

    act(() => {
      useResultsViewSettingsStore.getState().toggleShowCharts(false);
    });
    expect(useResultsViewSettingsStore.getState().showCharts).toBe(true);
  });

  it('toggles repeatedly against the latest explicit preference', () => {
    expect(useResultsViewSettingsStore.getState().showCharts).toBeNull();

    act(() => {
      useResultsViewSettingsStore.getState().toggleShowCharts(true);
      useResultsViewSettingsStore.getState().toggleShowCharts(true);
    });
    expect(useResultsViewSettingsStore.getState().showCharts).toBe(true);
  });

  it('rehydrates an explicit chart preference from persisted settings', async () => {
    localStorage.setItem(
      'eval-settings',
      JSON.stringify({ state: { showCharts: false }, version: 2 }),
    );

    await act(async () => {
      await useResultsViewSettingsStore.persist.rehydrate();
    });

    expect(useResultsViewSettingsStore.getState().showCharts).toBe(false);
  });
});
