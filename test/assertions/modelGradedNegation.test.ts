import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { createMockProvider } from '../factories/provider';

import type { Assertion, ProviderResponse } from '../../src/types/index';

const tokenUsage = { total: 11, prompt: 5, completion: 6 };

function grade(type: Assertion['type'], response: ProviderResponse) {
  const provider = createMockProvider({ response: { ...response, tokenUsage } });
  return runAssertion({
    assertion: { type, value: 'The reference answer' },
    prompt: 'The question',
    providerResponse: { output: 'The submitted answer' },
    test: { options: { provider, factuality: { subset: 0.75 } } },
  });
}

it.each([
  ['not-factuality', '{"category":"A","reason":"partial"}', false, 0.25, 'partial'],
  ['not-factuality', '{"category":"D"}', true, 1, 'Category D'],
  ['model-graded-factuality', '{"category":"A"}', true, 0.75, 'Category A'],
  ['not-model-graded-factuality', '{"category":"A"}', false, 0.25, 'Category A'],
  ['model-graded-closedqa', 'Y', true, 1, 'meets the criterion'],
  ['not-model-graded-closedqa', 'Y', false, 0, 'meets the criterion'],
  ['not-model-graded-closedqa', 'N', true, 1, 'does not meet the criterion'],
] as const)(
  '%s grades %s without reversing the explanation',
  async (type, output, pass, score, reason) => {
    const result = await grade(type, { output });
    expect(result).toMatchObject({
      pass,
      score,
      reason: expect.stringContaining(reason),
      tokensUsed: tokenUsage,
      assertion: { type, value: 'The reference answer' },
    });
    expect(result.metadata?.graderError).not.toBe(true);
  },
);

it.each([
  ['factuality', { error: 'Grader unavailable', output: '{"category":"A"}' }],
  ['factuality', { output: undefined }],
  ['factuality', { output: 'I cannot grade this answer.' }],
  ['model-graded-factuality', { error: 'Grader unavailable', output: '(A) Partial' }],
  ['model-graded-factuality', { output: undefined }],
  ['model-graded-factuality', { output: '{"category":"Z","reason":"(A)"}' }],
  ['not-factuality', { error: 'Grader unavailable' }],
  ['not-factuality', { output: '' }],
  ['not-model-graded-factuality', { output: 'I cannot grade this answer.' }],
  ['not-model-graded-closedqa', { error: 'Grader unavailable' }],
  ['not-model-graded-closedqa', { output: '' }],
  ['not-model-graded-closedqa', { output: undefined }],
  ['not-model-graded-closedqa', { output: 'I cannot grade this answer.' }],
] as const)('%s reports a grader error for %j', async (type, response) => {
  expect(await grade(type, response)).toMatchObject({
    pass: false,
    score: 0,
    metadata: { graderError: true },
    tokensUsed: tokenUsage,
  });
});
