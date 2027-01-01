import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { calculateBleuScore } from '../../src/assertions/bleu';
import { calculateGleuScore } from '../../src/assertions/gleu';

import type { Assertion } from '../../src/types';

function grade(assertion: Assertion, output: string) {
  return runAssertion({ assertion, test: {}, providerResponse: { output } });
}

async function expectPerfect(assertion: Assertion, output: string) {
  await expect(grade(assertion, output)).resolves.toMatchObject({
    pass: true,
    score: 1,
    reason: 'Assertion passed',
    assertion,
  });
}

it.each([
  ['bleu', '', 'reference'],
  ['bleu', ' \n\t', 'reference'],
  ['bleu', 'output', ['', '\n\t']],
  ['gleu', '...', '...'],
  ['gleu', '...', 'a . b'],
  ['gleu', 'a . b', '...'],
  ['gleu', ' \n\t', ' \n\t'],
  ['rouge-n', '', 'reference'],
  ['rouge-l', ' \u0085\n', 'reference'],
  ['rouge-s', 'output', ' \u0085\n'],
  ['rouge-s', '', ''],
] as const)('%s scores tokenless text as zero for %j against %j', async (type, output, value) => {
  await expect(grade({ type, value }, output)).resolves.toMatchObject({ pass: false, score: 0 });
});

it.each([
  ['not-gleu', 'GLEU score 0.0000'],
  ['not-rouge-s', 'ROUGE-S score 0.00'],
] as const)(
  '%s compares empty output to a zero threshold before inversion',
  async (type, score) => {
    await expect(grade({ type, value: 'reference', threshold: 0 }, '')).resolves.toMatchObject({
      pass: false,
      score: 1,
      reason: score + ' is greater than or equal to threshold 0',
    });
  },
);

describe('BLEU', () => {
  it('pools complementary references for each n-gram', async () => {
    const value = ['a b c d e X', 'Y b c d e f'];
    await expectPerfect({ type: 'bleu', value, threshold: 0.9 }, 'a b c d e f');
    expect(await grade({ type: 'not-bleu', value, threshold: 1 }, 'a b c d e f')).toMatchObject({
      pass: false,
      score: 0,
      reason: 'BLEU score 1.0000 is greater than or equal to threshold 1',
    });
  });

  it('clips repetitions to the minimum of the candidate and largest reference counts', () => {
    const weights = [1, 0, 0, 0];
    expect(calculateBleuScore('the the the', ['a the', 'b the'], weights)).toBeCloseTo(1 / 3);
    expect(calculateBleuScore('the the the', ['the the cat', 'the dog dog'], weights)).toBeCloseTo(
      2 / 3,
    );
    expect(calculateBleuScore('the cat dog', ['the the the'], weights)).toBeCloseTo(1 / 3);
  });

  it('scores a perfect short translation using only available orders', async () => {
    const assertion = { type: 'bleu', value: ['red', 'BLUE', 'green'], threshold: 1 } as const;
    await expectPerfect(assertion, 'blue');
  });

  it('reweights a short translation while smoothing genuine zero overlap', async () => {
    // Half the unigrams match, the bigram does not. Both orders carry half the weight.
    const result = await grade({ type: 'bleu', value: 'good dog' }, 'good dog!');
    expect(result.score).toBeCloseTo(0.00022360679775, 12);
    expect(result.pass).toBe(false);
    expect(result.reason).toBe('BLEU score 0.0002 is less than threshold 0.5');
  });

  it('clips repeated words and uses all four orders for longer translations', async () => {
    // The precisions are 5/6, 3/5, 2/4, and 1/3. The extra "sat" cannot match twice.
    const output = 'the sat sat on the mat';
    const value = 'the cat sat on the mat';
    const result = await grade({ type: 'bleu', value, threshold: 0.6 }, output);
    expect(result.score).toBeCloseTo(0.537284965912, 10);
    expect(result.reason).toContain('less than threshold 0.6');
    expect(result.pass).toBe(false);
    expect(calculateBleuScore(output, [value], [0.4, 0.3, 0.2, 0.1])).toBeCloseTo(
      0.622092194333,
      10,
    );
  });

  it.each([[['a b c d e f', 'a b']], [['a b', 'a b c d e f']]])(
    'breaks a brevity tie toward the shorter reference in %j',
    async (value) => {
      // The longer reference supplies perfect precision, the shorter avoids a penalty.
      await expect(grade({ type: 'bleu', value }, 'a b c d')).resolves.toMatchObject({
        pass: true,
        score: 1,
      });
    },
  );

  it('penalizes brevity using the closest reference before inverting the score', async () => {
    // Length seven is closer to five than length one. All output n-grams match.
    const result = await grade({ type: 'not-bleu', value: ['a', 'a b c d e f g'] }, 'a b c d e');
    expect(result.pass).toBe(false);
    expect(result.score).toBeCloseTo(0.329679953964, 10);
  });

  it('ignores blank references when choosing a length', async () => {
    const result = await grade({ type: 'bleu', value: ['', ' \t', 'hello world'] }, 'hello');
    expect(result.pass).toBe(false);
    expect(result.score).toBeCloseTo(0.367879441171, 10);
  });

  it('says an inverse failure at the threshold is greater than or equal to it', async () => {
    // not-bleu fails when the score is at least the threshold, so a score equal to it
    // must not be reported as greater than it.
    const output = 'The cat sat on the mat.';
    await expect(
      grade({ type: 'not-bleu', value: output, threshold: 1 }, output),
    ).resolves.toMatchObject({
      pass: false,
      reason: 'BLEU score 1.0000 is greater than or equal to threshold 1',
    });
  });

  it('inverts a zero score for empty output', async () => {
    await expect(grade({ type: 'not-bleu', value: 'reference' }, '')).resolves.toMatchObject({
      pass: true,
      score: 1,
    });
  });

  it('has no scorable signal if all weight is on an unavailable order', () => {
    const weights = [0, 0, 0, 1];
    expect(calculateBleuScore('a b c', ['a b c'], weights)).toBe(0);
    expect(calculateBleuScore('a b c d', ['a b c d'], weights)).toBe(1);
  });

  it.each([
    [[0.5, 0.5], 'Invalid inputs'],
    [[1, -1, 0.5, 0.5], 'Weights must be non-negative'],
    [[0.5, 0.5, 0.5, 0.5], 'Weights must sum to 1'],
    [[NaN, 0, 0, 1], 'Weights must be finite numbers'],
    [[Infinity, 0, 0, 0], 'Weights must be finite numbers'],
    [['1', 0, 0, 0], 'Weights must be finite numbers'],
    [new Array<number>(4), 'Weights must be finite numbers'],
  ] as const)('validates weights %j even for an empty candidate', (weights, reason) => {
    expect(() => calculateBleuScore('', ['reference'], weights as number[])).toThrow(reason);
  });

  it.each([null, undefined])('rejects a missing candidate (%s)', (candidate) => {
    expect(() => calculateBleuScore(candidate as never, ['reference'])).toThrow('Invalid inputs');
  });

  it.each([
    ['Chinese', '我想预订明天的航班', '我想预定明天的航班'],
    ['Japanese', '明日の便を予約したいです', '明日の便を予約したいのです'],
  ])('scores %s text by character instead of as one word', (_language, candidate, reference) => {
    // Without spaces each text used to be a single token: identical text scored 1 and a
    // one-character difference scored ~1e-7, with nothing in between.
    expect(calculateBleuScore(candidate, [candidate])).toBe(1);
    const score = calculateBleuScore(candidate, [reference]);
    expect(score).toBeGreaterThan(0.3);
    expect(score).toBeLessThan(1);
  });

  it('counts supplementary CJK ideographs once alongside Latin words', () => {
    expect(calculateBleuScore('Go𠀀東京', ['go 𠀀 東 京'])).toBe(1);
  });

  it('splits halfwidth kana and prolonged sounds but keeps punctuation with Latin text', () => {
    expect(calculateBleuScore('ㇰㇱ丽丸', ['ㇰ ㇱ 丽 丸'])).toBe(1);
    expect(calculateBleuScore('ｺｰﾋｰ', ['ｺ ｰ ﾋ ｰ'])).toBe(1);
    expect(calculateBleuScore('ｶﾞか\u3099', ['ｶ ﾞ か \u3099'])).toBe(1);
    expect(calculateBleuScore('コーヒー', ['コ ー ヒ ー'])).toBe(1);
    expect(calculateBleuScore('abc・def', ['abc ・ def'])).toBeLessThan(0.5);
  });

  it('matches an equivalent spaced-out character tokenization', () => {
    const weights = [0.25, 0.25, 0.25, 0.25];
    expect(
      calculateBleuScore('我想预订明天的航班。', ['我想预定明天的航班。'], weights),
    ).toBeCloseTo(
      calculateBleuScore(
        '我 想 预 订 明 天 的 航 班 。',
        ['我 想 预 定 明 天 的 航 班 。'],
        weights,
      ),
    );
  });

  it('keeps Latin words in mixed text whole', () => {
    expect(calculateBleuScore('请使用 promptfoo 测试', ['请使用 promptfoo 测试'])).toBe(1);
    expect(calculateBleuScore('请使用 promptfoo 测试', ['请使用 promptfu 测试'])).toBeLessThan(1);
  });
});

describe('GLEU', () => {
  it('takes the best normalized reference', async () => {
    const assertion = { type: 'gleu', value: ['bad', 'good dog', 'dog'] } as const;
    await expectPerfect(assertion, 'GOOD. dog.');
  });

  it('strips long trailing period runs on either side and preserves internal ones', () => {
    const periods = '.'.repeat(50_000);
    expect(calculateGleuScore('cat' + periods, ['cat' + periods + '.'])).toBe(1);
    expect(calculateGleuScore('cat' + periods + '!', ['cat!'])).toBe(0);
  });

  it('clips repeated words and counts all orders through four', async () => {
    // Only two unigrams match out of 22 candidate n-grams.
    const result = await grade(
      { type: 'gleu', value: 'The cat sat on the mat' },
      'the the the the the the the',
    );
    expect(result.score).toBeCloseTo(2 / 22, 12);
    expect(result.pass).toBe(false);
    expect(result.reason).toBe('GLEU score 0.0909 is less than threshold 0.5');
  });

  it.each([
    ['a . b', 'a b'],
    ['a b', 'a . b'],
  ])('counts standalone period tokens in %j against %j', async (output, value) => {
    // Two matching unigrams. The longer side supplies the denominator of six.
    const result = await grade({ type: 'gleu', value, threshold: 0.3 }, output);
    expect(result.pass).toBe(true);
    expect(result.score).toBeCloseTo(1 / 3, 12);
  });

  it('passes empty output below a positive not-gleu threshold', async () => {
    await expectPerfect({ type: 'not-gleu', value: 'reference', threshold: 0.5 }, '');
  });

  it('preserves word order and flips a partial score for not-gleu', async () => {
    // Both unigrams match, but the bigram is reversed.
    const result = await grade({ type: 'not-gleu', value: 'a b', threshold: 0.75 }, 'b a');
    expect(result.pass).toBe(true);
    expect(result.score).toBeCloseTo(1 / 3, 12);
  });

  it('counts repeated bigrams as many times as they occur on both sides', () => {
    expect(calculateGleuScore('a b a b', ['a b a b c'], 2, 2)).toBe(3 / 4);
  });

  it('keeps token boundaries when comparing n-grams', () => {
    expect(calculateGleuScore('ab c', ['a bc'], 2, 2)).toBe(0);
  });

  it('scores zero if neither text has n-grams of the requested order', () => {
    expect(calculateGleuScore('a', ['b'], 0, 0)).toBe(0);
    expect(calculateGleuScore('a', ['b'], 2, 2)).toBe(0);
    expect(calculateGleuScore('a', Array(150_000).fill('a'))).toBe(1);
  });
});

it.each(['bleu', 'gleu'] as const)('%s rejects an empty reference list', async (type) => {
  await expect(grade({ type, value: [] }, 'answer')).rejects.toThrow('Invalid inputs');
});

describe('ROUGE', () => {
  it.each(['rouge-n', 'rouge-l', 'rouge-s'] as const)(
    '%s matches repeated tokens across case differences',
    async (type) => {
      await expect(grade({ type, value: 'a b a b a' }, 'A b A B a')).resolves.toMatchObject({
        pass: true,
        score: 1,
      });
    },
  );

  it.each([
    // L/S tokenize the mid-sentence period separately. N treats "world." as one word.
    ['rouge-n', 2 / 3, false],
    ['rouge-l', 6 / 7, true],
    ['rouge-s', 2 / 3, false],
  ] as const)('%s scores a mid-sentence period', async (type, expected, pass) => {
    const result = await grade({ type, value: 'hello world next' }, 'hello world. next');
    expect(result.score).toBeCloseTo(expected, 12);
    expect(result.pass).toBe(pass);
  });

  it('clips ROUGE-N matches at the reference count', async () => {
    await expect(grade({ type: 'rouge-n', value: 'cat dog' }, 'cat cat')).resolves.toMatchObject({
      pass: false,
      score: 0.5,
      reason: 'ROUGE-N score 0.50 is less than threshold 0.75',
    });
  });

  it('scores disjoint ROUGE-N text as zero', async () => {
    expect((await grade({ type: 'rouge-n', value: 'cat' }, 'dog')).score).toBe(0);
  });

  it('preserves quoted sentence boundaries in ROUGE-Lsum', async () => {
    await expect(
      grade(
        { type: 'not-rouge-l', value: '"A dog ran." "The cat sat."' },
        '"The cat sat." "A dog ran."',
      ),
    ).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: 'ROUGE-L score 1.00 is greater than or equal to threshold 0.75',
    });
  });

  it.each([
    ['rouge-l', 5 / 7],
    ['rouge-s', 2 / 3],
  ] as const)('%s keeps wrapped lines inside the sentence', async (type, expected) => {
    const result = await grade(
      { type, value: 'Sat on the mat the cat.' },
      'The cat\r\nsat on the mat.',
    );
    expect(result.score).toBeCloseTo(expected, 12);
  });

  it.each([
    ['rouge-l', 1],
    ['rouge-s', 0],
  ] as const)('%s scores a single matching token %d', async (type, expected) => {
    // Only S requires a skip-bigram.
    const result = await grade({ type, value: 'hello' }, 'hello');
    expect(result.score).toBe(expected);
  });

  it('rejects non-string references', async () => {
    await expect(grade({ type: 'rouge-n', value: 123 }, '123')).rejects.toThrow(
      '"rouge" assertion type must be a string value',
    );
  });
});

describe('Levenshtein distance', () => {
  it('accepts up to five edits by default', async () => {
    const assertion = { type: 'levenshtein', value: '' } as const;
    await expect(grade(assertion, '12345')).resolves.toMatchObject({ pass: true, score: 1 });
    await expect(grade(assertion, '123456')).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: 'Levenshtein distance 6 is greater than threshold 5',
    });
  });

  it('accepts only exact matches at an explicit zero edit distance', async () => {
    const value = 'this is a very long string to test';
    const output = 'this is a vary long string to test';
    const assertion = { type: 'levenshtein', value, threshold: 0 } as const;
    expect((await grade(assertion, value)).pass).toBe(true);
    await expect(grade(assertion, output)).resolves.toMatchObject({
      pass: false,
      reason: 'Levenshtein distance 1 is greater than threshold 0',
    });
    const oneEdit = { ...assertion, threshold: 1 };
    expect((await grade(oneEdit, output)).pass).toBe(true);
    expect((await grade(oneEdit, output + '!')).pass).toBe(false);
  });

  it('accepts only distances strictly above the threshold for not-levenshtein', async () => {
    const assertion = { type: 'not-levenshtein', value: 'test', threshold: 2 } as const;
    await expect(grade(assertion, 'toast')).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: 'Levenshtein distance 2 is less than or equal to threshold 2',
    });
    await expect(grade(assertion, 'toasts')).resolves.toMatchObject({
      pass: true,
      score: 1,
      reason: 'Assertion passed',
    });
  });

  it('rejects non-string references', async () => {
    await expect(grade({ type: 'levenshtein', value: 123 }, '123')).rejects.toThrow(
      '"levenshtein" assertion type must have a string value',
    );
  });
});

describe('word count', () => {
  it.each([
    [0, ''],
    ['4', ' one  two\tthree\nfour '],
    [{ min: 2, max: 2 }, 'two words'],
    [{ min: 1, max: 3 }, 'two words'],
    [{ min: 1 }, 'two words'],
    [{ max: 3 }, 'two words'],
  ] as const)('accepts %j for %j', async (value, output) => {
    const assertion = { type: 'word-count', value } as const;
    await expectPerfect(assertion, output);
  });

  it.each([
    [3, 'Word count 2 does not equal expected 3'],
    [{ min: 3, max: 4 }, 'Word count 2 is not between 3 and 4'],
    [{ min: 0, max: 1 }, 'Word count 2 is not between 0 and 1'],
    [{ min: 3 }, 'Word count 2 is less than minimum 3'],
    [{ max: 1 }, 'Word count 2 is greater than maximum 1'],
  ] as const)('explains a count outside %j', async (value, reason) => {
    await expect(grade({ type: 'word-count', value }, 'two words')).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason,
    });
  });

  it.each([
    [2, 'not equal 2'],
    [{ min: 1, max: 3 }, 'not be between 1 and 3'],
    [{ min: 2 }, 'be less than 2'],
    [{ max: 2 }, 'be greater than 2'],
  ] as const)('explains an inverse failure for %j', async (value, expectation) => {
    const result = await grade({ type: 'not-word-count', value }, 'two words');
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected word count to ' + expectation + ', but got 2',
    });
  });

  it('passes an inverse assertion outside the requested count', async () => {
    await expect(grade({ type: 'not-word-count', value: 1 }, 'two words')).resolves.toMatchObject({
      pass: true,
      score: 1,
    });
  });

  it.each([
    [undefined, 'must have a value'],
    [{}, 'must have "min" and/or "max" properties'],
    ['invalid', 'must be a number or an object with min/max properties'],
    [{ min: 2, max: 1 }, 'min (2) must be less than or equal to max (1)'],
  ] as const)('rejects invalid count %j', async (value, reason) => {
    await expect(grade({ type: 'word-count', value }, 'two words')).rejects.toThrow(reason);
  });
});

it.each(['。', '．', '.。．'])('normalizes trailing full stops %s in either text', (suffix) => {
  const sentence = '北京今天下雨';
  expect(calculateGleuScore(sentence + suffix, [sentence])).toBe(1);
  expect(calculateGleuScore(sentence, [sentence + suffix])).toBe(1);
  expect(calculateGleuScore(suffix, [suffix])).toBe(0);
  expect(calculateGleuScore('北京。今天下雨', [sentence])).toBe(0);
});

it.each(['word-count', 'not-word-count'] as const)('%s rejects invalid bounds', async (type) => {
  for (const value of [
    { min: null },
    { max: 'invalid' },
    { min: true },
    { max: Infinity },
    { min: NaN },
    { min: 0, max: null },
  ]) {
    await expect(grade({ type, value }, 'hello world')).rejects.toThrow(
      'min/max must be finite numbers',
    );
  }
});
