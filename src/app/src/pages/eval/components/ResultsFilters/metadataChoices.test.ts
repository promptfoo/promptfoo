import { callApi } from '@app/utils/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useResultsViewSettingsStore, useTableStore } from '../store';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));
const initialState = useTableStore.getState();
const initialSettings = useResultsViewSettingsStore.getState();

const response = (data: unknown) => ({ ok: true, json: async () => data }) as Response;
const tableResponse = () =>
  response({
    table: { head: { prompts: [], vars: [] }, body: [] },
    config: {},
    totalCount: 0,
    filteredCount: 0,
  });

describe('eval metadata choices', () => {
  beforeEach(() => {
    useTableStore.setState(initialState);
    useResultsViewSettingsStore.setState({ comparisonEvalIds: [] });
  });
  afterEach(() => {
    useTableStore.setState(initialState);
    useResultsViewSettingsStore.setState(initialSettings);
    vi.resetAllMocks();
  });

  it('retains all keys and values through filtering and pagination of the same eval', async () => {
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('first');
    useTableStore.setState({
      metadataKeys: ['modelFamily'],
      metadataValues: { modelFamily: ['GPT', 'Claude'] },
    });
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('first', { pageIndex: 2, searchText: 'GPT' });
    expect(useTableStore.getState().metadataKeys).toEqual(['modelFamily']);
    expect(useTableStore.getState().metadataValues.modelFamily).toEqual(['GPT', 'Claude']);
  });

  it('clears choices when changing evals and ignores late responses from the old eval', async () => {
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('first');
    let finish!: (value: Response) => void;
    vi.mocked(callApi).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const stale = useTableStore.getState().fetchMetadataValues('first', 'modelFamily');
    const controller = useTableStore.getState().currentMetadataValuesRequests.modelFamily;
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('second');
    expect(controller?.signal.aborted).toBe(true);
    finish(response({ values: ['Old family'] }));
    await stale;
    expect(useTableStore.getState().metadataValues).toEqual({});
    vi.mocked(callApi).mockClear();
    expect(await useTableStore.getState().fetchMetadataValues('first', 'modelFamily')).toEqual([]);
    expect(await useTableStore.getState().fetchMetadataKeys('first')).toEqual([]);
    expect(callApi).not.toHaveBeenCalled();
  });

  it('clears cached choices when comparison evals change', async () => {
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('first');
    useTableStore.setState({ metadataValues: { modelFamily: ['GPT'] } });
    useResultsViewSettingsStore.setState({ comparisonEvalIds: ['comparison'] });
    vi.mocked(callApi).mockResolvedValueOnce(tableResponse());
    await useTableStore.getState().fetchEvalData('first');
    expect(useTableStore.getState().metadataValues).toEqual({});
  });
});
