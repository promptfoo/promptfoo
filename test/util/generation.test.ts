import { describe, expect, it, vi } from 'vitest';
import { retryWithDeduplication, sampleArray } from '../../src/util/generation';
import { sampleEachShufflePath } from './utils';

describe('retryWithDeduplication', () => {
  it('resets the retry budget after progress and stops when enough unique items arrive', async () => {
    const operation = vi
      .fn()
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1 }, { id: 2 }])
      .mockResolvedValueOnce([{ id: 2 }])
      .mockResolvedValueOnce([{ id: 3 }]);
    await expect(retryWithDeduplication(operation, 3, 1)).resolves.toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
    expect(operation).toHaveBeenCalledTimes(5);
  });

  it('returns partial results after exhausting consecutive retries', async () => {
    const operation = vi
      .fn()
      .mockResolvedValueOnce([1, 2])
      .mockResolvedValueOnce([2, 3])
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue([3]);
    await expect(retryWithDeduplication(operation, 4)).resolves.toEqual([1, 2, 3]);
    expect(operation).toHaveBeenCalledTimes(5);
  });

  it('applies the caller’s deduplication rule across batches', async () => {
    const operation = vi.fn().mockResolvedValueOnce(['A']).mockResolvedValueOnce(['a', 'b']);
    const caseInsensitive = (items: string[]) =>
      Array.from(new Set(items.map((item) => item.toLowerCase())));
    await expect(retryWithDeduplication(operation, 2, 1, caseInsensitive)).resolves.toEqual([
      'a',
      'b',
    ]);
  });
});

describe('sampleArray', () => {
  it('returns no items from an empty population', () => {
    expect(sampleArray([], 3)).toEqual([]);
  });

  it.each([3, Infinity])('returns every item once for count %s', (count) => {
    expect(sampleArray([1, 2, 3], count).sort()).toEqual([1, 2, 3]);
  });

  it.each([0, 0.5, -1, NaN])('skips shuffling for count %s', (n) => {
    using random = vi.spyOn(Math, 'random');
    expect(sampleArray([1, 2, 3], n)).toEqual([]);
    expect(random).not.toHaveBeenCalled();
  });

  it('samples every ordered pair equally without rearranging the input', async () => {
    const samples = await sampleEachShufflePath(async () => {
      const input = ['a', 'b', 'c'];
      const sample = sampleArray(input, 2);
      expect(input).toEqual(['a', 'b', 'c']);
      return sample.join('');
    });
    expect(samples).toEqual(['ab', 'ac', 'ba', 'bc', 'ca', 'cb']);
  });
});
