import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import * as llmGrading from '../../src/matchers/llmGrading';

import type { GradingResult } from '../../src/types';

vi.mock('promptfoo', async () => ({
  assertions: (await import('../../src/assertions/index')).default,
}));
const { default: grade } = await import(path.resolve('examples/gated-grading/grader.mjs'));
const context = {
  vars: { question: 'Capital of France?' },
  test: { options: { provider: 'openai:gpt-6-sol' } },
};

afterEach(() => vi.restoreAllMocks());

it.each(['not JSON', '{}', '{"answer":""}', '{"answer":1}', '{"answer":"Paris","extra":true}'])(
  'does not call the judge for invalid output %s',
  async (output) => {
    const judge = vi
      .spyOn(llmGrading, 'matchesLlmRubric')
      .mockRejectedValue(new Error('unexpected'));
    const result = await grade(output, context);
    expect(judge).not.toHaveBeenCalled();
    expect(result).toMatchObject({ pass: false, componentResults: [{ pass: false }] });
  },
);

it('keeps judge failures and usage alongside the successful shape check', async () => {
  const judgment: GradingResult = {
    pass: false,
    score: 0,
    reason: 'Could not parse judge response',
    metadata: { graderError: true },
    tokensUsed: { total: 15, prompt: 10, completion: 5 },
  };
  const judge = vi.spyOn(llmGrading, 'matchesLlmRubric').mockResolvedValue(judgment);
  const result = await grade('{"answer":"Paris"}', context);
  expect(judge).toHaveBeenCalledOnce();
  expect(judge.mock.calls[0][0]).toContain(context.vars.question);
  expect(result).toMatchObject({
    ...judgment,
    componentResults: [{ pass: true }, judgment],
  });
});
