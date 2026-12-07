import { assertions } from 'promptfoo';
import { installJestMatchers } from './matchers';

installJestMatchers(expect);

describe('custom matcher wiring', () => {
  it('accepts identical synthetic strings without an embedding request', async () => {
    await expect('FIXTURE_OK').toMatchSemanticSimilarity('FIXTURE_OK');
  });

  it('does not let .not pass a failed similarity grader', async () => {
    installJestMatchers(expect, {
      ...assertions,
      matchesSimilarity: async () => ({ pass: false, score: 0, reason: 'PRIVATE_SENTINEL' }),
    });
    try {
      await expect(expect('fixture-a').not.toMatchSemanticSimilarity('fixture-b')).rejects.toThrow(
        'similarity could not be evaluated reliably',
      );
    } finally {
      installJestMatchers(expect);
    }
  });

  it('does not let .not pass a failed rubric grader', async () => {
    installJestMatchers(expect, {
      ...assertions,
      matchesLlmRubric: async () => ({
        pass: false,
        score: 0,
        reason: 'PRIVATE_SENTINEL',
        metadata: { graderError: true },
      }),
    });
    try {
      await expect(
        expect('fixture').not.toPassLLMRubric('fixture rule', { provider: 'openai:gpt-6-luna' }),
      ).rejects.toThrow('rubric could not be evaluated reliably');
    } finally {
      installJestMatchers(expect);
    }
  });

  if (process.env.PROMPTFOO_RUN_LIVE_EXAMPLE_TESTS === '1') {
    it('opt-in: sends two strings to OpenAI for embeddings', async () => {
      await expect('The quick brown fox').toMatchSemanticSimilarity('A fast brown fox');
    });

    it('opt-in: sends output and rubric to OpenAI for grading', async () => {
      await expect('FIXTURE_OK').toPassLLMRubric('Contains FIXTURE_OK', {
        provider: 'openai:gpt-6-luna',
      });
    });
  }
});
