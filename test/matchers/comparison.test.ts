import { expect, it } from 'vitest';
import { matchesSelectBest } from '../../src/matchers/comparison';
import { createMockProvider } from '../factories/provider';

import type { ProviderResponse } from '../../src/types';

const tokenUsage = { total: 30, prompt: 18, completion: 12, numRequests: 1 };
const compare = (response: ProviderResponse, outputs = ['one', 'two']) =>
  matchesSelectBest('clearest', outputs, { provider: createMockProvider({ response }) });
it('accepts a multi-digit verdict and keeps cached usage on every candidate', async () => {
  const grades = await compare(
    { output: '10', cached: true, tokenUsage },
    Array.from({ length: 12 }, (_, i) => String(i)),
  );
  expect(grades).toHaveLength(12);
  expect(grades[10]).toMatchObject({
    pass: true,
    score: 1,
    reason: expect.stringContaining('clearest'),
  });
  expect(grades.filter((g) => g.pass)).toHaveLength(1);
  for (const grade of grades) {
    expect(grade).toMatchObject({
      metadata: { cachedResponse: true },
      tokensUsed: { ...tokenUsage, cached: 30 },
    });
  }
});
it.each(['no verdict', '2'])(
  'produces independent failed grades for %s with cached usage',
  async (output) => {
    const [one, two] = await compare({ output, cached: true, tokenUsage });
    expect(one).toEqual(two);
    expect(one).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Invalid select-best verdict'),
      metadata: { cachedResponse: true },
      tokensUsed: { ...tokenUsage, cached: 30 },
    });
    one.reason = 'reviewed';
    expect(two.reason).not.toBe('reviewed');
  },
);

it.each([{ output: '0' }, { output: 'invalid' }, { error: 'offline' }])(
  'carries partial cache and incurred usage for %j',
  async (response) => {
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
    const results = await compare({ ...response, tokenUsage: structuredClone(usage) });
    expect(results).toMatchObject([{ tokensUsed: usage }, { tokensUsed: usage }]);
  },
);
it('grades the actual criteria and parsed outputs even when user vars collide', async () => {
  const provider = createMockProvider({ response: { output: '1' } });
  await matchesSelectBest(
    'clearest',
    ['A', '{"answer":"B"}'],
    {
      provider,
      rubricPrompt: '{{ criteria }} / {{ outputs[0] }} / {{ outputs[1] }} / {{ extra }}',
    },
    { criteria: 'shadow', outputs: 'shadow', extra: 'details' },
  );
  const [prompt, context] = provider.callApi.mock.calls[0];
  expect(prompt).toBe('clearest / A / {"answer":"B"} / details');
  expect(context?.vars).toMatchObject({
    criteria: 'clearest',
    outputs: ['A', { answer: 'B' }],
    extra: 'details',
  });
});

it.each([
  '2',
  '**2**',
  '_2_',
  '__2__',
  'Text 2',
  '<Text index="2"> fits best.',
  'Text 2 is best. I choose 2.',
  'Text 2 is best for the 2025 criteria.',
  'Text 2 is best for 2025 criteria.',
  'Comparing all 3 texts, I choose 2.',
  'Confidence 0.9: text 2 is best.',
  'Rubric v1: text 2 is best.',
])('selects the only distinct output index in %j', async (output) => {
  const result = await compare({ output }, ['A', 'B', 'C']);

  expect(result.map(({ pass }) => pass)).toEqual([false, false, true]);
  expect(result.map(({ score }) => score)).toEqual([0, 0, 1]);
});

it.each([
  '-1',
  '+1',
  '−1',
  '0.9',
  '.9',
  '1e2',
  'v1',
  '0,1',
  '0-2',
  'name_1_',
  '_1_name',
  'a_1_b',
  '_2__',
  'a\u03011',
  '1\u203Fword',
])('does not read a numeric fragment in %j as an output index', async (output) => {
  const result = await compare({ output }, ['A', 'B', 'C']);

  expect(result.every(({ pass, score }) => !pass && score === 0)).toBe(true);
  expect(result[0].reason).toMatch(/^Invalid select-best verdict:/);
});

it.each([
  [2, '_1_ is best. Text 0 is too long.'],
  [2, '_0_,_1_'],
  [2, '_0_,1'],
  [2, '0,_1_'],
  [2, 'Text 0 is too long,1 wins.'],
  [2, '0- best. 1 - weak.'],
  [3, 'Text 0 is too long and text 1 is vague, so the best fit is 2.'],
  [3, 'Text 1 repeats the question; text 2 answers it. Best: 2'],
  [3, 'The best fit is 2. Text 0 and text 1 miss the tone.'],
  [3, 'Text 0 covers 2 of the 3 requested points; text 1 covers all of them. Best: 1'],
  [3, "Output 1 wins, scoring 9/10 against output 0's 7/10."],
  [3, 'Using the 2 criteria, text 0 wins.'],
  [12, 'Output 10 is best; output 2 is second.'],
  [3, 'After eliminating 0 and 2, the winner is 1.'],
  [3, 'Text 0 says "I have 2 dogs", which is irrelevant; text 1 answers the question. Best: 1'],
] as const)(
  'rejects multiple candidate indexes among %i outputs in %j',
  async (outputCount, output) => {
    const outputs = Array.from({ length: outputCount }, (_value, index) => 'Output ' + index);
    const result = await compare({ output }, outputs);

    expect(result).toHaveLength(outputCount);
    for (const grade of result) {
      expect(grade).toMatchObject({
        pass: false,
        score: 0,
        reason: 'Ambiguous select-best verdict: multiple output indexes',
      });
    }
  },
);

it('preserves the documented limitation for a lone incidental index without a verdict', async () => {
  const result = await compare({ output: "Text 2's opening is strong." }, ['A', 'B', 'C']);

  expect(result.map(({ pass }) => pass)).toEqual([false, false, true]);
  expect(result.map(({ score }) => score)).toEqual([0, 0, 1]);
});

it('preserves cache provenance and independent results for an ambiguous verdict', async () => {
  const result = await compare({
    output: 'Text 0 is too long. Text 1 is best.',
    cached: true,
    tokenUsage,
  });

  expect(result[0]).not.toBe(result[1]);
  for (const grade of result) {
    expect(grade).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Ambiguous select-best verdict: multiple output indexes',
      metadata: { cachedResponse: true },
      tokensUsed: { ...tokenUsage, cached: 30 },
    });
  }
});

it.each([
  'Text 2 is best. Text 0 is incorrect.',
  'Output 2 wins. Output 1 loses.',
  'Text 0 is poor. Answer: 7',
  'Text 0 is poor. Answer: -1',
  'Text 0 is poor. Answer:9',
  'Text 0 is poor. Answer: 0.5',
  'Text **2** wins. Text 0 loses.',
  'Text 2 criteria met. Text 0 rejected.',
  'Text 2 texts the right number. Text 0 loses.',
  '<Text index="2"> wins. Text 0 loses.',
  'Answer: 2. Losing text ends in 0.',
  '2. A better choice than text 0',
  '**Answer: 2** (reject 0)',
  'Best: 0 then Answer: 2',
])('does not promote a different output for an invalid reference in %j', async (output) => {
  const results = await compare({ output });
  expect(results.every((grade) => !grade.pass && grade.score === 0)).toBe(true);
  expect(results[0].reason).toMatch(/^(Invalid|Ambiguous) select-best verdict:/);
});
