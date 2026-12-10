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
it.each([0, 1])('accepts a JSON number as candidate index %i', async (output) => {
  const grades = await compare({ output });
  expect(grades.map((g) => g.pass)).toEqual([output === 0, output === 1]);
});
it('does not select the first candidate on a provider error with a zero output', async () => {
  const grades = await compare({ error: 'offline', output: 0 });
  expect(grades.every((g) => !g.pass && g.reason === 'offline')).toBe(true);
});
it.each(['no verdict', '2', 2, -1, 0.5])(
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
