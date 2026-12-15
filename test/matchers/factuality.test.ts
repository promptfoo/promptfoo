import { afterEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { matchesFactuality } from '../../src/matchers/llmGrading';
import { DefaultGradingProvider } from '../../src/providers/openai/defaults';
import { createMockProvider } from '../factories/provider';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const tokenUsage = { total: 11, prompt: 4, completion: 7 };

it.each([
  { output: '(A) partial agreement', pass: true, score: 0.8, reason: 'partial agreement' },
  {
    output: '{"category":"D","reason":"final"} {"reason":"diagnostics"}',
    pass: false,
    score: 0,
    reason: 'final',
  },
  { output: '(A) Both include {"n":1}.', pass: true, score: 0.8, reason: 'Both include {"n":1}.' },
  {
    output: 'Compared {"n":1} with {"n":1}.\n(C) Both answers agree.',
    pass: false,
    score: 0,
    reason: 'Both answers agree.',
  },
  { output: '{"example":"(A)"}\n(B) More detail.', pass: true, score: 0.9, reason: 'More detail.' },
  { output: '(D) contradiction', pass: false, score: 0, reason: 'contradiction' },
  { output: '  b) More detail.', pass: true, score: 0.9, reason: 'More detail.' },
  {
    output: 'analysis: {"category":" b ","reason":"more details"}',
    pass: true,
    score: 0.9,
    reason: 'more details',
  },
  {
    output: '{"category":"C","reason":"same answer"}',
    pass: false,
    score: 0,
    reason: 'same answer',
  },
  {
    output: '{"category":"E","reason":"stylistic difference"}',
    pass: true,
    score: 0.7,
    reason: 'stylistic difference',
  },
])('grades $output with the configured category score', async ({ output, pass, score, reason }) => {
  const provider = createMockProvider({ response: { output, tokenUsage } });
  const assert = { type: 'factuality' as const, value: 'reference' };
  const grade = await runAssertion({
    assertion: assert,
    prompt: 'question',
    providerResponse: { output: 'answer' },
    test: {
      options: {
        provider,
        factuality: { subset: 0.8, superset: 0.9, agree: 0, differButFactual: 0.7 },
      },
    },
  });
  expect(grade).toMatchObject({ pass, score, reason, assertion: assert, tokensUsed: tokenUsage });
});

it('uses the default grader and fills a missing explanation from the category', async () => {
  const grader = vi
    .spyOn(DefaultGradingProvider, 'callApi')
    .mockResolvedValue({ output: '{"category":"A"}' });
  const result = await matchesFactuality('question text', 'reference text', 'answer text', {});
  expect(result).toMatchObject({
    pass: true,
    score: 1,
    reason: expect.stringMatching(/Category A:.*subset/),
  });
  const messages = JSON.parse(grader.mock.calls[0][0]);
  const request = JSON.stringify(messages);
  for (const text of ['question text', 'reference text', 'answer text']) {
    expect(request).toContain(text);
  }
});
it.each([
  '{"category":"Z","reason":"(A)"}',
  '{"category":null,"reason":"(A)"}',
  '{"reason":"(A)"}',
  'Evidence: {"example":"(D)"}\nThe answer is incorrect. The candidate wrote "(A)".',
  'The candidate wrote:\n(A) Partial agreement.',
  '(A) Partial agreement.\n(D) Contradiction.',
  '(D) Contradiction.\n(A) Partial agreement.',
  '(D) Contradiction.\nVerdict: {"category":"A"}',
  '{"category":,"reason":"(A)"}',
  '{"category":"D"} {"category":null,"reason":"(A)"}',
  '{"category":"A"} {"category":"D"}',
  '{"category":"D"} {"category":"A"}',
])('rejects ambiguous or invalid factuality judgments (%s)', async (output) => {
  const provider = createMockProvider({ response: { output, tokenUsage } });
  expect(await matchesFactuality('question', 'reference', 'answer', { provider })).toMatchObject({
    pass: false,
    score: 0,
    reason: expect.stringMatching(
      /Invalid category value|single, complete grading verdict|did not match expected format/,
    ),
    metadata: { graderError: true },
    tokensUsed: tokenUsage,
  });
});
