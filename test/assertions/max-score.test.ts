import { expect, it } from 'vitest';
import { runAssertions } from '../../src/assertions';

it('defers comparisons while retaining the ordinary grading result', async () => {
  const result = await runAssertions({
    prompt: 'question',
    providerResponse: { output: 'answer' },
    test: {
      assert: [
        { type: 'max-score' },
        { type: 'contains', value: 'answer' },
        { type: 'select-best', value: 'clear' },
      ],
    },
  });
  expect(result.componentResults).toMatchObject([{ pass: true, assertion: { type: 'contains' } }]);
});
