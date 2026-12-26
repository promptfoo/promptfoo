import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

import type { Assertion } from '../../src/types';

const loadDatabase = vi.hoisted(() => vi.fn());

vi.mock('natural', () => ({
  PorterStemmer: {
    stem(word: string) {
      const stems: Record<string, string> = { cats: 'cat', running: 'run' };
      return stems[word] ?? word;
    },
  },
  WordNet: class {
    constructor() {
      loadDatabase();
    }

    lookup(word: string, callback: (records: { synonyms: string[] }[]) => void) {
      const synonyms: Record<string, string[]> = {
        feline: ['cat', 'house_cat'],
        canine: ['dog'],
      };
      callback(synonyms[word] ? [{ synonyms: synonyms[word] }] : []);
    }
  },
}));

interface MeteorOptions {
  inverse?: boolean;
  threshold?: number;
  alpha?: number;
  beta?: number;
  gamma?: number;
}

function score(
  output: string,
  value: Assertion['value'],
  { inverse, ...parameters }: MeteorOptions = {},
) {
  return runAssertion({
    assertion: { type: inverse ? 'not-meteor' : 'meteor', value, ...parameters },
    test: {},
    providerResponse: { output },
  });
}

describe('METEOR matching', () => {
  // Prime the lazy mock before the multiple-reference case can import it concurrently.
  beforeAll(() => score('cat', 'cat'));
  beforeEach(() => loadDatabase.mockReset());
  afterEach(() => loadDatabase.mockReset());

  it('reports missing WordNet data when Natural loads but its constructor fails', async () => {
    loadDatabase.mockImplementationOnce(() => {
      throw new Error("Cannot find module 'wordnet-db'");
    });

    await expect(score('feline', 'cat')).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('npm install natural'),
    });
  });

  it.each([
    ['exact', 'CAT dog cAt.'],
    ['stem', 'cats dog cats'],
    ['synonym', 'feline dog feline'],
  ])('consumes each reference once and retains reverse %s matching order', async (_, output) => {
    const result = await score(output, 'Cat DoG.');

    // Two separate chunks give F-mean 20/21 with a fragmentation penalty of 1/2.
    expect(result.score).toBeCloseTo(10 / 21, 12);
    expect(result.pass).toBe(false);
    expect(result.reason).toBe('METEOR score 0.4762 did not meet threshold 0.5');
  });

  it('rejects an unknown word and a multiword WordNet synonym', async () => {
    const result = await score('unknown feline', 'house_cat');

    expect(result.score).toBe(0);
    expect(result.pass).toBe(false);
  });

  it('chooses the best reference after all matching stages', async () => {
    // Three consecutive matches from different stages form one chunk.
    const result = await score('cats running canine', ['unrelated', 'cat run dog', 'dog']);

    expect(result.score).toBeCloseTo(53 / 54, 12);
    expect(result.pass).toBe(true);
  });

  it('retains rightmost duplicate alignment when the word order differs', async () => {
    // The reverse greedy matches form four chunks, not a more favorable alignment.
    const result = await score('cat dog cat cat', 'cat cat dog cat');
    expect(result.score).toBe(0.5);
  });

  it('gives exact matches priority over stems with the same root', async () => {
    // Both words match exactly in reverse order, so stemming cannot join the chunks.
    const result = await score('cats cat', 'cat cats');
    expect(result.score).toBe(0.5);
  });

  it('preserves sparse original positions through all matching stages', async () => {
    // dog matches the last reference exactly, cats matches its stem, then canine
    // takes the remaining dog. Three matches in separate chunks give 15/31.
    const result = await score('feline cats dog canine', 'cat dog dog');
    expect(result.score).toBeCloseTo(15 / 31, 12);
  });

  it('keeps a shared suffix separate from reordered prefix matches', async () => {
    // All four words match, but the reversed prefix splits the alignment into three chunks.
    const result = await score('dog cat run cat', 'cat dog run cat');
    expect(result.score).toBe(101 / 128);
  });

  it('inverts the computed score and threshold result', async () => {
    const result = await score('cat dog', 'cat dog bird', { inverse: true, threshold: 0.7 });

    expect(result.score).toBeCloseTo(41 / 116, 12);
    expect(result.pass).toBe(true);
    expect(result.reason).toBe('METEOR assertion passed');
  });

  it.each([
    { parameters: {}, expected: 75 / 116 },
    { parameters: { alpha: 0 }, expected: 15 / 16 },
    { parameters: { beta: 0 }, expected: 10 / 29 },
    { parameters: { gamma: 0 }, expected: 20 / 29 },
    { parameters: { alpha: 0.25, beta: 2, gamma: 0.4 }, expected: 0.8 },
  ])('applies numeric scoring parameters $parameters', async ({ parameters, expected }) => {
    // Two consecutive matches give precision 1, recall 2/3, and fragmentation 1/2.
    const result = await score('cat dog', 'cat dog bird', parameters);

    expect(result.score).toBeCloseTo(expected, 12);
  });

  it.each([false, true])('handles threshold equality with inverse=%s', async (inverse) => {
    // A single exact match has F-mean 1 and fragmentation penalty 1/2.
    const result = await score('cat', 'cat', { inverse });

    expect(result.score).toBe(0.5);
    expect(result.pass).toBe(!inverse);
    // An inverse failure means the score reached the threshold, not that it missed it.
    expect(result.reason).toBe(
      inverse
        ? 'METEOR score 0.5000 is greater than or equal to threshold 0.5'
        : 'METEOR assertion passed',
    );
  });

  it.each([{ value: 42 }, { value: ['cat', 42] }])(
    'rejects non-string reference values: $value',
    async ({ value }) => {
      await expect(score('cat', value)).rejects.toThrow(
        '"meteor" assertion must have a string or array of strings value',
      );
    },
  );
});

describe('bounded METEOR reference scoring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [`cat${'.'.repeat(50_000)}`, 'cat', 0.5],
    ['cat', `cat${'.'.repeat(50_000)}`, 0.5],
    [`cat${'.'.repeat(50_000)}!`, 'cat!', 0],
  ] as const)(
    'handles long punctuation runs without stripping internal periods',
    async (candidate, reference, expected) => {
      expect((await score(candidate, reference)).score).toBe(expected);
    },
  );

  it('stops synonym lookups once all reference words are matched', async () => {
    const { WordNet } = await import('natural');
    const lookup = vi.spyOn(WordNet.prototype, 'lookup');
    await score('cat cat', 'cat');
    expect(lookup).not.toHaveBeenCalled();
    await score('dog feline', 'cat');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent WordNet lookups across references', async () => {
    const { WordNet } = await import('natural');
    let active = 0;
    let maximum = 0;
    const lookup = vi.spyOn(WordNet.prototype, 'lookup').mockImplementation((_word, callback) => {
      active++;
      maximum = Math.max(maximum, active);
      setImmediate(() => {
        active--;
        callback([]);
      });
    });
    const result = await score('candidate', Array<string>(100).fill('unrelated'));
    expect(result.score).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(100);
    expect(maximum).toBe(1);
  });

  it('finds the best reference beyond the JavaScript argument limit', async () => {
    const references = Array<string>(200_000).fill('cat');
    references[references.length - 1] = 'cat cat';
    const result = await score('cat cat', references);
    expect(result.pass).toBe(true);
    expect(result.score).toBe(0.9375);
  });
});
