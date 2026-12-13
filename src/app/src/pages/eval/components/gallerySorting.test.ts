import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GALLERY_SORT,
  insertGalleryItem,
  mergeGalleryOrder,
  moveGalleryItem,
  sortGalleryEntries,
} from './gallerySorting';

const entries = [
  { key: 'missing', sortValues: {} },
  { key: 'ten', sortValues: { score: 10, model: 'GPT-10' } },
  { key: 'two', sortValues: { score: 2, model: 'GPT-2' } },
  { key: 'zero', sortValues: { score: 0, model: 'GPT-2' } },
];

describe('gallery sorting', () => {
  it('uses every secondary level only to break ties and supports custom orders at each level', () => {
    const values = [
      { key: 'a-low', sortValues: { model: 'A', effort: 'low', attempt: 1 } },
      { key: 'b-low', sortValues: { model: 'B', effort: 'low', attempt: 2 } },
      { key: 'a-high-1', sortValues: { model: 'A', effort: 'high', attempt: 1 } },
      { key: 'a-high-2', sortValues: { model: 'A', effort: 'high', attempt: 2 } },
    ];
    expect(
      sortGalleryEntries(values, {
        ...DEFAULT_GALLERY_SORT,
        mode: 'custom',
        secondary: [
          { field: 'effort', mode: 'custom' },
          { field: 'attempt', mode: 'desc' },
        ],
        valueOrders: { model: ['A', 'B'], effort: ['high', 'low'] },
      }).map((entry) => entry.key),
    ).toEqual(['a-high-2', 'a-high-1', 'a-low', 'b-low']);
  });

  it('continues to secondary levels when both primary values are missing', () => {
    const values = [
      { key: 'a', sortValues: { score: 1 } },
      { key: 'b', sortValues: { score: 2 } },
    ];
    expect(
      sortGalleryEntries(values, {
        ...DEFAULT_GALLERY_SORT,
        mode: 'asc',
        secondary: [{ field: 'score', mode: 'desc' }],
      }).map((entry) => entry.key),
    ).toEqual(['b', 'a']);
  });

  it('inserts at the indicated gap in either direction', () => {
    expect(insertGalleryItem(['a', 'b', 'c', 'd'], 'a', 'c', 'before')).toEqual([
      'b',
      'a',
      'c',
      'd',
    ]);
    expect(insertGalleryItem(['a', 'b', 'c', 'd'], 'a', 'c', 'after')).toEqual([
      'b',
      'c',
      'a',
      'd',
    ]);
    expect(insertGalleryItem(['a', 'b', 'c', 'd'], 'd', 'b', 'after')).toEqual([
      'a',
      'b',
      'd',
      'c',
    ]);
    expect(insertGalleryItem(['a', 'b'], 'a', 'a', 'after')).toEqual(['a', 'b']);
  });
  it('sorts numbers numerically, keeps missing values last and leaves the source untouched', () => {
    expect(
      sortGalleryEntries(entries, { ...DEFAULT_GALLERY_SORT, field: 'score', mode: 'asc' }).map(
        (entry) => entry.key,
      ),
    ).toEqual(['zero', 'two', 'ten', 'missing']);
    expect(
      sortGalleryEntries(entries, { ...DEFAULT_GALLERY_SORT, field: 'score', mode: 'desc' }).map(
        (entry) => entry.key,
      ),
    ).toEqual(['ten', 'two', 'zero', 'missing']);
    expect(entries[0].key).toBe('missing');
  });

  it('uses natural model names and preserves ties', () => {
    expect(
      sortGalleryEntries(entries, { ...DEFAULT_GALLERY_SORT, mode: 'asc' }).map(
        (entry) => entry.key,
      ),
    ).toEqual(['two', 'zero', 'ten', 'missing']);
  });

  it('uses custom field values, appending new values and placing missing values last', () => {
    expect(
      sortGalleryEntries(entries, {
        ...DEFAULT_GALLERY_SORT,
        mode: 'custom',
        valueOrders: { model: ['GPT-10', 'GPT-2'] },
      }).map((entry) => entry.key),
    ).toEqual(['ten', 'two', 'zero', 'missing']);
  });

  it('retains hidden cards and values when reordering a filtered subset', () => {
    expect(mergeGalleryOrder(['a', 'hidden', 'b', 'c'], ['c', 'a', 'b', 'new'])).toEqual([
      'c',
      'hidden',
      'a',
      'b',
      'new',
    ]);
    expect(moveGalleryItem(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a']);
    expect(moveGalleryItem(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
  });

  it('restores manually ordered cards and appends results added later', () => {
    expect(
      sortGalleryEntries(entries, {
        ...DEFAULT_GALLERY_SORT,
        mode: 'manual',
        cardOrder: ['two', 'ten'],
      }).map((entry) => entry.key),
    ).toEqual(['two', 'ten', 'missing', 'zero']);
  });
});
