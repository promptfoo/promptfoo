import { assertions } from 'promptfoo';
import type { GradingConfig } from 'promptfoo';

declare global {
  namespace jest {
    interface Matchers<R> {
      toMatchSemanticSimilarity(expected: string, threshold?: number): R;
      toPassLLMRubric(expected: string, gradingConfig: GradingConfig): R;
    }
  }
}

function result(pass: boolean, reason: string): jest.CustomMatcherResult {
  return { pass, message: () => (pass ? `Unexpected match. ${reason}` : reason) };
}

export function installJestMatchers(
  graders: Pick<typeof assertions, 'matchesSimilarity' | 'matchesLlmRubric'> = assertions,
) {
  expect.extend({
    async toMatchSemanticSimilarity(received: string, expected: string, threshold = 0.8) {
      if (received === expected) {
        return result(true, 'The strings are identical.');
      }
      const grade = await graders.matchesSimilarity(expected, received, threshold);
      return result(grade.pass, grade.reason);
    },

    async toPassLLMRubric(received: string, expected: string, gradingConfig: GradingConfig) {
      const grade = await graders.matchesLlmRubric(expected, received, gradingConfig);
      return result(grade.pass, grade.reason);
    },
  });
}
