import { expect, it } from 'vitest';
import {
  normalizeMatcherTokenUsage,
  splitIntoSentences,
  splitTextIntoSentences,
} from '../../src/matchers/shared';

it('derives missing totals while respecting explicit zero and fully replayed requests', () => {
  const counts = { prompt: 7, completion: 3 };
  expect(normalizeMatcherTokenUsage(counts)).toMatchObject({
    total: 10,
    prompt: 7,
    completion: 3,
    numRequests: 0,
  });
  expect(normalizeMatcherTokenUsage({ ...counts, total: 0 }).total).toBe(0);
  const cached = { ...counts, cached: 10 };
  expect(normalizeMatcherTokenUsage(cached).total).toBe(10);
  expect(normalizeMatcherTokenUsage({ ...cached, numRequests: 0 })).toMatchObject({
    total: 0,
    cached: 10,
    numRequests: 0,
  });
  expect(normalizeMatcherTokenUsage({ ...counts, numRequests: 0, cached: 9 }).total).toBe(10);
});

it('keeps historical and incurred usage distinct and omits unavailable accounting', () => {
  const usage = {
    total: 100,
    prompt: 70,
    completion: 30,
    cached: 70,
    numRequests: 2,
    completionDetails: { reasoning: 9 },
    incurredTokenUsage: {
      total: 30,
      prompt: 20,
      completion: 10,
      numRequests: 1,
      completionDetails: { reasoning: 4 },
    },
  };
  const expected = structuredClone(usage);
  expect(normalizeMatcherTokenUsage(usage)).toMatchObject(expected);
  expect(normalizeMatcherTokenUsage({ total: 30, numRequests: 1 })).not.toHaveProperty(
    'incurredTokenUsage',
  );
});

it('treats multiline grader output as one unit per nonempty line', () => {
  const first = '1. Dr. Shaw. One fact!';
  const second = '2. A second fact.';
  for (const split of [splitIntoSentences, splitTextIntoSentences]) {
    expect(split(first + '\n \n' + second)).toEqual([first, second]);
    expect(split(' \n ')).toEqual([]);
  }
});

it('segments prose for context relevance but retains one line for statement graders', () => {
  const prose = '1. Pi is 3.14. 2. Ready? Yes! There are 42 items. Cost 2.50';
  expect(splitIntoSentences(prose)).toEqual([prose]);
  expect(splitTextIntoSentences('\n ' + prose + ' \n')).toEqual([
    'Pi is 3.14.',
    'Ready?',
    'Yes!',
    'There are 42 items.',
    'Cost 2.50',
  ]);
  expect(splitTextIntoSentences('1)\nActual claim')).toEqual(['Actual claim']);
});

it('segments Chinese and Japanese prose at full-width sentence ends', () => {
  expect(splitTextIntoSentences('巴黎是法国的首都。法国在欧洲！比萨饼来自意大利？')).toEqual([
    '巴黎是法国的首都。',
    '法国在欧洲！',
    '比萨饼来自意大利？',
  ]);
  expect(splitTextIntoSentences('本当！？「はい！！」と言った。')).toEqual([
    '本当！？',
    '「はい！！」と言った。',
  ]);
  expect(splitTextIntoSentences('甲！?乙。')).toEqual(['甲！?', '乙。']);
  expect(splitTextIntoSentences('甲！... 乙！... 丙。')).toEqual(['甲！...', '乙！...', '丙。']);
  expect(splitTextIntoSentences('甲【好。】乙。')).toEqual(['甲【好。】乙。']);
  expect(splitTextIntoSentences('他说:"好。"然后走了。')).toEqual(['他说:"好。"然后走了。']);
  // A full stop inside closing quotes does not end the sentence.
  expect(splitTextIntoSentences('彼は「はい。」と言った。 東京は晴れ。')).toEqual([
    '彼は「はい。」と言った。',
    '東京は晴れ。',
  ]);
  expect(splitTextIntoSentences('他说：“好。”然后走了。')).toEqual(['他说：“好。”然后走了。']);
});
