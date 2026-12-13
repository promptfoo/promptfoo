import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_GALLERY_SORT } from './gallerySorting';
import { useResultsViewSettingsStore } from './store';

import type { ResultsFilter } from './store';

const initial = useResultsViewSettingsStore.getInitialState();
const filter: ResultsFilter = {
  id: 'saved',
  type: 'metadata',
  field: 'reasoningEffort',
  operator: 'equals',
  value: 'high',
  logicOperator: 'or',
  sortIndex: 0,
};

beforeEach(() => {
  useResultsViewSettingsStore.setState(initial, true);
});
afterEach(() => {
  useResultsViewSettingsStore.setState(initial, true);
});

describe('saved view preferences', () => {
  it('restores per-eval filters and sort rules from storage together with global value orders', async () => {
    const store = useResultsViewSettingsStore.getState();
    store.setGalleryColumns('5');
    store.setShowGalleryFieldNames(false);
    store.setResultFilters('first', [
      filter,
      { ...filter, id: 'draft', field: 'modelName', value: '', sortIndex: 1 },
    ]);
    store.setResultFilters('second', []);
    store.setGallerySort('first', {
      ...DEFAULT_GALLERY_SORT,
      mode: 'custom',
      valueOrders: { model: ['Z', 'A'], reasoningEffort: ['high', 'low'] },
      secondary: [{ field: 'reasoningEffort', mode: 'custom' }],
    });
    const saved = localStorage.getItem('eval-settings')!;
    useResultsViewSettingsStore.setState(initial, true);
    localStorage.setItem('eval-settings', saved);
    await useResultsViewSettingsStore.persist.rehydrate();
    const restored = useResultsViewSettingsStore.getState();
    expect(restored.galleryColumns).toBe('5');
    expect(restored.showGalleryFieldNames).toBe(false);
    expect(restored.resultFiltersByEval.first.map((value) => value.value)).toEqual(['high', '']);
    expect(restored.resultFiltersByEval.first[0].logicOperator).toBe('or');
    expect(restored.resultFiltersByEval.second).toEqual([]);
    expect(restored.gallerySortByEval.first.secondary).toEqual([
      { field: 'reasoningEffort', mode: 'custom' },
    ]);
    expect(restored.galleryValueOrders).toEqual({
      model: ['Z', 'A'],
      reasoningEffort: ['high', 'low'],
    });
    expect(restored.galleryDefaultSort?.cardOrder).toEqual([]);
  });

  it('migrates saved single-eval manual value orders to shared preferences', async () => {
    localStorage.setItem(
      'eval-settings',
      JSON.stringify({
        version: 2,
        state: {
          gallerySortByEval: {
            old: { ...DEFAULT_GALLERY_SORT, mode: 'custom', valueOrders: { model: ['Z', 'A'] } },
          },
        },
      }),
    );
    await useResultsViewSettingsStore.persist.rehydrate();
    expect(useResultsViewSettingsStore.getState().galleryColumns).toBe('auto');
    expect(useResultsViewSettingsStore.getState().showGalleryFieldNames).toBe(true);
    expect(useResultsViewSettingsStore.getState().galleryValueOrders.model).toEqual(['Z', 'A']);
    expect(useResultsViewSettingsStore.getState().galleryDefaultSort?.mode).toBe('custom');
    expect(useResultsViewSettingsStore.getState().resultFiltersByEval).toEqual({});
  });
});
