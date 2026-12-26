import type { TestCase } from './index';

/** Values from --model-outputs are literal data, even after a saved config is reloaded. */
export function recordedOutputKeys(test: Pick<TestCase, 'metadata'>): string[] | undefined {
  return test.metadata?.__promptfoo?.standaloneModelOutput === true
    ? ['output', 'tags']
    : undefined;
}
