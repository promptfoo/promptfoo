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
  { output: '(D) contradiction', pass: false, score: 0, reason: 'contradiction' },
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
  {
    // A grader with a JSON schema response format returns the parsed object.
    output: { category: 'D', reason: 'contradiction' },
    pass: false,
    score: 0,
    reason: 'contradiction',
  },
  {
    output: { category: 'B', reason: 'more details' },
    pass: true,
    score: 0.9,
    reason: 'more details',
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
it('reports an invalid JSON category without accepting a legacy marker in the explanation', async () => {
  const provider = createMockProvider({
    response: { output: '{"category":"Z","reason":"(A)"}', tokenUsage },
  });
  expect(await matchesFactuality('question', 'reference', 'answer', { provider })).toMatchObject({
    pass: false,
    score: 0,
    reason: expect.stringContaining('category value: Z'),
    metadata: { graderError: true },
    tokensUsed: tokenUsage,
  });
});

it.each([
  { output: [{ category: 'A' }, { category: 'D' }] },
  { output: '[{"category":"A"},{"category":"D"}]' },
  { output: '{"reason":"Not (A): the answer contradicts the reference"}' },
  { output: { verdict: 'same' } },
  // "(A)" is the legacy text format, and must not be read out of another field.
  { output: { reason: 'Not (A): the answer contradicts the reference' } },
])('reports the malformed structured reply $output as a grader error', async ({ output }) => {
  const provider = createMockProvider({ response: { output, tokenUsage } });
  expect(await matchesFactuality('question', 'reference', 'answer', { provider })).toMatchObject({
    pass: false,
    score: 0,
    reason: expect.stringContaining('did not match expected format'),
    metadata: { graderError: true },
    tokensUsed: tokenUsage,
  });
});
