import { expect, it } from 'vitest';
import { evaluate } from '../../src/index';

it('grades with a function supplied in defaultTest.options.provider (#3784)', async () => {
  const grade = async (prompt: string) => ({
    output: JSON.stringify({ pass: prompt.includes('the target answer'), reason: 'custom grader' }),
  });
  const result = await evaluate(
    {
      prompts: ['the target answer'],
      providers: ['echo'],
      defaultTest: { options: { provider: grade } },
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Answers the question' }] }],
    },
    { cache: false },
  );

  const expected = [{ pass: true, reason: 'custom grader' }];
  expect(result.results[0].gradingResult?.componentResults).toMatchObject(expected);
});
