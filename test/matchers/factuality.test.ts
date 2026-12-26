import { afterEach, describe, expect, it, vi } from 'vitest';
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

describe('legacy letter parsing', () => {
  const gradeLegacyReply = (output: string) =>
    matchesFactuality('Input text', 'Expected output', 'Sample output', {
      provider: createMockProvider({
        response: { output, tokenUsage: { total: 10, prompt: 5, completion: 5 } },
      }),
    });

  it('takes the reason from the option that determined the score', async () => {
    const result = await gradeLegacyReply('(see above) (D) The dates disagree.');
    expect(result).toMatchObject({ pass: false, score: 0, reason: 'The dates disagree.' });
  });

  it.each([
    [
      'a word ending in a-e before a closing parenthesis',
      'The submission gives the wrong year (see above), so it disagrees with the expert answer: (D)',
    ],
    [
      'a snake_case label before the verdict',
      'I considered (option_a), but the submission disagrees with the expert: (D)',
    ],
    [
      'a decomposed Unicode word before the verdict',
      'The citation (e\u0301a) supports the reference, so the verdict is (D)',
    ],
    [
      'a parenthesised name before the verdict',
      'The submission contradicts the reference (Wikipedia) on the year.\n(D) There is a disagreement.',
    ],
  ])('should not read the category from %s', async (_label, output) => {
    const result = await gradeLegacyReply(output);

    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.metadata?.graderError).toBeUndefined();
  });

  it.each([
    ['A', true],
    ['(A)', true],
    [' D ', false],
  ])('should read the documented single-letter reply %j', async (output, pass) => {
    const result = await gradeLegacyReply(output);

    expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
    expect(result.metadata?.graderError).toBeUndefined();
  });

  it.each([
    ['(a) The submitted answer is a subset.', true],
    ['D) There is a disagreement.', false],
    ['**(D)** There is a disagreement.', false],
    ['Verdict: D) The claims disagree.', false],
    ['(D) There is a disagreement, unlike (A).', false],
    ['1. The expert gives 1969 (July).\n2. The submission gives 1968.\n(D)', false],
    ['The years differ, so the answer is (d)', false],
  ])('should keep reading the standalone option in %j', async (output, pass) => {
    const result = await gradeLegacyReply(output);

    expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
    expect(result.metadata?.graderError).toBeUndefined();
  });
});
