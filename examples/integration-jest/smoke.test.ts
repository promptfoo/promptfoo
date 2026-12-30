import { installJestMatchers } from './matchers';

// Exercise the public package and both async matchers without contacting a provider.
installJestMatchers({
  async matchesSimilarity(expected, output, threshold) {
    expect([expected, output, threshold]).toEqual(['quick', 'fast', 0.8]);
    return { pass: true, score: 1, reason: 'Similar' };
  },
  async matchesLlmRubric(expected, output, config) {
    expect([expected, output, config]).toEqual(['Long answer', 'fast', {}]);
    return { pass: false, score: 0, reason: 'Too short' };
  },
});

it('registers async matchers and supports negation', async () => {
  await expect('same').toMatchSemanticSimilarity('same');
  await expect('fast').toMatchSemanticSimilarity('quick');
  await expect('fast').not.toPassLLMRubric('Long answer', {});
});
