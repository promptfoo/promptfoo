import { assertions, type GradingConfig } from 'promptfoo';

declare global {
  namespace jest {
    interface Matchers<R> {
      toMatchSemanticSimilarity(
        expected: string,
        threshold?: number,
        grading?: GradingConfig,
      ): Promise<Awaited<R>>;
      toPassLLMRubric(rubric: string, grading: GradingConfig): Promise<Awaited<R>>;
    }
  }
}

export function installJestMatchers() {
  expect.extend({
    async toMatchSemanticSimilarity(
      received: string,
      expected: string,
      threshold = 0.8,
      grading?: GradingConfig,
    ) {
      // Let Promptfoo negate the comparison so a provider error still fails.
      // Undo its inversion at the boundary because expect().not also inverts pass.
      const result = await assertions.matchesSimilarity(
        expected,
        received,
        threshold,
        this.isNot,
        grading,
      );
      return {
        pass: this.isNot ? !result.pass : result.pass,
        message: () => 'Similarity check failed',
      };
    },

    async toPassLLMRubric(received: string, rubric: string, grading: GradingConfig) {
      const result = await assertions.matchesLlmRubric(rubric, received, grading);
      if (result.metadata?.graderError) {
        throw new Error('Rubric grader failed');
      }
      return {
        pass: result.pass,
        message: () => 'Rubric check failed',
      };
    },
  });
}
