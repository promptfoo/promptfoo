import { installJestMatchers } from './matchers';

installJestMatchers();

const provider = {
  id: () => 'local-grader',
  callSimilarityApi: async (a: string, b: string) => ({ similarity: a === b ? 1 : 0 }),
  callApi: async () => ({ output: '{"pass":true,"score":1,"reason":"Local fixture"}' }),
};

it('checks both a match and zero similarity', async () => {
  await expect('one').toMatchSemanticSimilarity('one', 0.8, { provider });
  await expect('one').not.toMatchSemanticSimilarity('two', 0.8, { provider });
});

it('checks a rubric result', async () => {
  await expect('one').toPassLLMRubric('Contains a number', { provider });
});

it('rejects grader errors even with .not', async () => {
  const error = async () => ({ error: 'Grader unavailable' });
  const grading = { provider: { ...provider, callSimilarityApi: error, callApi: error } };
  await expect(expect('one').not.toMatchSemanticSimilarity('two', 0.8, grading)).rejects.toThrow();
  await expect(expect('one').not.toPassLLMRubric('Contains a number', grading)).rejects.toThrow();
});

if (process.env.PROMPTFOO_RUN_LIVE_EXAMPLE_TESTS === '1') {
  it('uses OpenAI embeddings and a model grader', async () => {
    await expect('The quick brown fox').toMatchSemanticSimilarity('A fast brown fox', 0.8, {
      provider: 'openai:embedding:text-embedding-3-small',
    });
    await expect('The quick brown fox').toPassLLMRubric('Describes an animal', {
      provider: 'openai:gpt-6-luna',
    });
  });
}
