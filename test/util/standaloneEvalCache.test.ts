import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStandaloneEvalCache,
  getCachedStandaloneEvals,
  getStandaloneEvalCacheKey,
  setCachedStandaloneEvals,
} from '../../src/util/standaloneEvalCache';

import type { StandaloneEvalCacheKeyOptions } from '../../src/util/standaloneEvalCache';

afterEach(() => {
  clearStandaloneEvalCache();
});

describe('standalone history cache keys', () => {
  it.each<[StandaloneEvalCacheKeyOptions, StandaloneEvalCacheKeyOptions]>([
    [{ tag: { key: 'team_name', value: 'blue' } }, { tag: { key: 'team', value: 'name_blue' } }],
    [
      { tag: { key: 'team', value: 'blue_release' }, description: 'v1' },
      { tag: { key: 'team', value: 'blue' }, description: 'release_v1' },
    ],
    [{}, { tag: { key: 'undefined', value: 'undefined' } }],
    [{}, { description: 'undefined' }],
    [{ description: '' }, { description: 'null' }],
  ])('does not reuse cached history for different filters: %j / %j', (first, second) => {
    const firstKey = getStandaloneEvalCacheKey(first);
    const secondKey = getStandaloneEvalCacheKey(second);
    setCachedStandaloneEvals(firstKey, []);
    expect(getCachedStandaloneEvals(secondKey)).toBeUndefined();
    expect(firstKey).not.toBe(secondKey);
    expect(getCachedStandaloneEvals(firstKey)).toEqual([]);
  });

  it('shares keys for default options and explicit default limit', () => {
    expect(getStandaloneEvalCacheKey()).toBe(getStandaloneEvalCacheKey({ limit: 100 }));
  });

  it('keeps object construction order out of the cache identity', () => {
    const options = { tag: { key: 'team', value: 'blue' }, description: 'v1', limit: 25 };
    const reversed = { limit: 25, description: 'v1', tag: { value: 'blue', key: 'team' } };
    expect(getStandaloneEvalCacheKey(options)).toBe(getStandaloneEvalCacheKey(reversed));
  });

  it('keeps row limits separate', () => {
    expect(getStandaloneEvalCacheKey({ limit: 10 })).not.toBe(
      getStandaloneEvalCacheKey({ limit: 100 }),
    );
  });
});
