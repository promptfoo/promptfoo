import { assertions, type GradingConfig } from 'promptfoo';

type Result = { pass: boolean; score: number; metadata?: { graderError?: boolean } };
type MatcherApi = Pick<typeof assertions, 'matchesSimilarity' | 'matchesLlmRubric'>;
type ExpectBinding = { extend(matchers: Record<string, (...args: any[]) => unknown>): void };

declare global {
  namespace jest {
    interface Matchers<R> {
      toMatchSemanticSimilarity(expected: string, threshold?: number): R;
      toPassLLMRubric(expected: string, gradingConfig: GradingConfig): R;
    }
  }
}

function checkedResult(result: Result, stage: string, rejectZero = false) {
  if (
    typeof result?.pass !== 'boolean' ||
    !Number.isFinite(result.score) ||
    result.metadata?.graderError === true ||
    (rejectZero && !result.pass && result.score === 0)
  ) {
    throw new Error(`${stage} could not be evaluated reliably`);
  }
  return {
    pass: result.pass,
    message: () => `expected the output ${result.pass ? 'not ' : ''}to meet the ${stage} criterion`,
  };
}

export function installJestMatchers(
  expectBinding: ExpectBinding = expect,
  api: MatcherApi = assertions,
) {
  expectBinding.extend({
    async toMatchSemanticSimilarity(received: string, expected: string, threshold = 0.8) {
      if (received === expected) return checkedResult({ pass: true, score: 1 }, 'similarity');
      let result;
      try {
        result = await api.matchesSimilarity(expected, received, threshold, false, {
          provider: 'openai:embedding:text-embedding-3-small',
        });
      } catch {
        throw new Error('Similarity grader could not be evaluated reliably');
      }
      // The public matcher does not distinguish a true zero score from some provider failures.
      // Reject both rather than letting Jest's .not turn an error into a pass.
      return checkedResult(result, 'similarity', true);
    },
    async toPassLLMRubric(received: string, expected: string, gradingConfig: GradingConfig) {
      let result;
      try {
        result = await api.matchesLlmRubric(
          expected,
          received,
          gradingConfig,
          undefined,
          undefined,
          {
            throwOnError: true,
          },
        );
      } catch {
        throw new Error('Rubric grader could not be evaluated reliably');
      }
      return checkedResult(result, 'rubric');
    },
  });
}
