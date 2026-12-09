import { describe, expect, it } from 'vitest';
import { runAssertion, runCompareAssertion } from '../../src/assertions/index';
import { createMockProvider } from '../factories/provider';

import type { Assertion } from '../../src/types/index';

describe('target provider in model grading (#5973)', () => {
  const prompt = 'Can I return a book?';
  const answer = 'Yes, within a week.';
  const expected = 'Gives a deadline';
  const department = 'returns';
  const steps = '{"steps":["Read the policy"]}';
  const evaluation = '{"score":7,"reason":"deadline given"}';

  it.each([
    {
      type: 'llm-rubric',
      value: expected,
      replies: ['{"pass":true,"reason":"deadline given"}'],
      vars: { rubric: expected, output: answer, department },
    },
    {
      type: 'factuality',
      value: expected,
      replies: ['{"category":"C"}'],
      vars: { input: prompt, ideal: expected, completion: answer, department },
    },
    {
      type: 'model-graded-closedqa',
      value: expected,
      replies: ['Y'],
      vars: { input: prompt, criteria: expected, completion: answer, department },
    },
    {
      type: 'g-eval',
      value: expected,
      replies: [steps, evaluation],
      vars: { input: prompt, criteria: expected, output: answer },
    },
    {
      type: 'g-eval',
      value: ['Allows returns', expected],
      replies: [steps, evaluation, steps, evaluation],
      vars: { input: prompt, criteria: expected, output: answer },
    },
  ] satisfies Array<{
    type: Assertion['type'];
    value: string | string[];
    replies: string[];
    vars: Record<string, string>;
  }>)(
    'sends the original provider to every $type grader for $value',
    async ({ type, value, replies, vars }) => {
      const target = createMockProvider({ id: 'bookshop' });
      const provider = createMockProvider();
      for (const output of replies) {
        provider.callApi.mockResolvedValueOnce({ output });
      }

      await expect(
        runAssertion({
          assertion: { type, value },
          provider: target,
          prompt,
          test: { vars: { department }, options: { provider } },
          providerResponse: { output: answer },
        }),
      ).resolves.toMatchObject({ pass: true });

      expect(provider.callApi).toHaveBeenCalledTimes(replies.length);
      for (const [, context] of provider.callApi.mock.calls) {
        expect(context?.originalProvider).toBe(target);
      }
      expect(provider.callApi.mock.calls.at(-1)?.[1]?.vars).toMatchObject(vars);
    },
  );

  it.each([true, false])(
    'selects the winner with the original provider when available (%s)',
    async (hasTarget) => {
      const target = hasTarget ? createMockProvider({ id: 'bookshop' }) : undefined;
      const provider = createMockProvider({ response: { output: '1' } });
      const results = await runCompareAssertion(
        { vars: { department }, options: { provider } },
        { type: 'select-best', value: expected },
        ['Maybe', answer],
        target && {
          prompt: { raw: prompt, label: 'book returns' },
          vars: {},
          originalProvider: target,
        },
      );
      const [, context] = provider.callApi.mock.calls[0];
      expect(context?.originalProvider).toBe(target);
      expect(context?.vars).toMatchObject({
        department,
        criteria: expected,
        outputs: ['Maybe', answer],
      });
      expect(results.map((result) => result.pass)).toEqual([false, true]);
    },
  );
});
