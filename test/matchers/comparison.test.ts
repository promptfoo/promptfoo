import { expect, it } from 'vitest';
import { runCompareAssertion } from '../../src/assertions';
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
      metadata: { cachedResponse: true, gradingProvider: 'test-provider' },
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
      metadata: { cachedResponse: true, gradingProvider: 'test-provider' },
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
    expect(results.map((result) => result.metadata?.gradingProvider)).toEqual([
      'test-provider',
      'test-provider',
    ]);
    expect(results).toMatchObject([{ tokensUsed: usage }, { tokensUsed: usage }]);
  },
);
const credentialJudgeId = 'https://user:pass@judge.example/grade?api_key=secret-token';
const sanitizedJudge = 'https://judge.example/grade (Judge)';

it('persists the sanitized select-best judge on success, invalid verdict, and transport error', async () => {
  const provider = (response: ProviderResponse) =>
    createMockProvider({ id: credentialJudgeId, label: 'Judge', response });

  const selected = await matchesSelectBest('clearest', ['one', 'two'], {
    provider: provider({ output: '0' }),
  });
  expect(selected.map((result) => result.metadata?.gradingProvider)).toEqual([
    sanitizedJudge,
    sanitizedJudge,
  ]);

  const invalid = await matchesSelectBest('clearest', ['one', 'two'], {
    provider: provider({ output: 'nope' }),
  });
  expect(invalid.every((result) => result.pass === false)).toBe(true);
  expect(invalid.map((result) => result.metadata?.gradingProvider)).toEqual([
    sanitizedJudge,
    sanitizedJudge,
  ]);

  const offline = await matchesSelectBest('clearest', ['one', 'two'], {
    provider: provider({ error: 'offline' }),
  });
  expect(offline.map((result) => result.metadata?.gradingProvider)).toEqual([
    sanitizedJudge,
    sanitizedJudge,
  ]);
  expect(JSON.stringify([selected, invalid, offline])).not.toContain('secret-token');
  expect(JSON.stringify([selected, invalid, offline])).not.toContain('user:pass');
});

it('keeps the sanitized judge after runCompareAssertion drops the assertion provider', async () => {
  const passed = await runCompareAssertion(
    {},
    {
      type: 'select-best',
      value: 'clearer',
      provider: createMockProvider({
        id: credentialJudgeId,
        label: 'Judge',
        response: { output: '1' },
      }),
    },
    ['first', 'second'],
  );
  expect(passed.map((result) => result.metadata?.gradingProvider)).toEqual([
    sanitizedJudge,
    sanitizedJudge,
  ]);
  expect(passed.every((result) => result.assertion?.provider === undefined)).toBe(true);

  const failed = await runCompareAssertion(
    {},
    {
      type: 'select-best',
      value: 'clearer',
      provider: createMockProvider({
        id: credentialJudgeId,
        label: 'Judge',
        response: { error: 'offline' },
      }),
    },
    ['first', 'second'],
  );
  expect(failed.every((result) => result.pass === false)).toBe(true);
  expect(failed.map((result) => result.metadata?.gradingProvider)).toEqual([
    sanitizedJudge,
    sanitizedJudge,
  ]);
  expect(JSON.stringify([passed, failed])).not.toContain('secret-token');
  expect(JSON.stringify([passed, failed])).not.toContain('user:pass');
});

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
