import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { createMockProvider } from '../factories/provider';

import type { ApiProvider, Assertion, ProviderResponse } from '../../src/types/index';

const criteria = 'Names a bird';
const steps = { output: '{"steps":["Check the species","Check its color"]}' };
const evaluation = (score: number | string, reason = 'robin') => ({
  output: JSON.stringify({ score, reason }),
});
const planUsage = { total: 3, prompt: 1, completion: 2, numRequests: 1 };
const resultUsage = { total: 4, prompt: 2, completion: 2, numRequests: 2 };
const both = { total: 7, prompt: 3, completion: 4, numRequests: 3 };
const failure = { error: 'judge unavailable' };
const errorGrade = { pass: false, score: 0, metadata: { graderError: true } };

function judge(...responses: ProviderResponse[]) {
  const provider = createMockProvider({ id: 'litellm:gemini-pro' });
  for (const [index, response] of responses.entries()) {
    provider.callApi.mockResolvedValueOnce({
      tokenUsage: index % 2 === 0 ? planUsage : resultUsage,
      ...response,
    });
  }
  const grade = (
    assertion: Partial<Assertion> = {},
    input: { prompt?: string; provider?: ApiProvider } = { prompt: 'Name a bird.' },
  ) =>
    runAssertion({
      assertion: { type: 'g-eval', value: criteria, ...assertion },
      ...input,
      providerResponse: { output: 'A robin.' },
      test: { options: { provider } },
    });
  return { grade, calls: provider.callApi.mock.calls };
}

it.each([
  ['g-eval', '  7  ', undefined, true, 0.7],
  ['g-eval', 6, undefined, false, 0.6],
  ['g-eval', 0, 0, true, 0],
  ['g-eval', 10, undefined, true, 1],
  ['not-g-eval', 6, 0.6, false, 0.4],
  ['not-g-eval', 3, undefined, true, 0.7],
] as const)('%s scores %s at threshold %s', async (type, raw, threshold, pass, score) => {
  const { grade } = judge(steps, evaluation(raw));
  const result = await grade({ type, threshold });
  expect(result).toMatchObject({ pass, score: expect.closeTo(score, 5), reason: 'robin' });
  expect(result.metadata?.graderError).toBeUndefined();
});

it('renders the criterion and generated steps in their respective custom prompts', async () => {
  const { grade, calls } = judge(steps, evaluation(8));
  const rubricPrompt = {
    steps: 'Plan {{criteria}}',
    evaluate: 'Evaluate {{criteria}} with {{steps}}',
  };
  const target = createMockProvider({ id: 'target' });
  // @ts-expect-error G-Eval also accepts per-phase templates at runtime.
  const result = await grade({ rubricPrompt }, { prompt: 'Name a bird.', provider: target });
  expect(result).toMatchObject({
    pass: true,
    score: 0.8,
    tokensUsed: both,
    assertion: { rubricPrompt, value: criteria },
  });
  expect(calls).toHaveLength(2);
  const [[plan, planContext], [score, scoreContext]] = calls;
  expect(planContext?.originalProvider).toBe(target);
  expect(scoreContext?.originalProvider).toBe(target);
  expect(plan).toBe('Plan Names a bird');
  expect(planContext).toMatchObject({ prompt: { label: 'g-eval-steps' }, vars: { criteria } });
  const generated = /Check the species[\s\S]*Check its color/;
  expect(score).toContain('Evaluate Names a bird with');
  expect(score).toMatch(generated);
  expect(scoreContext).toMatchObject({
    prompt: { label: 'g-eval' },
    vars: {
      criteria,
      input: 'Name a bird.',
      output: 'A robin.',
      maxScore: '10',
      steps: expect.stringMatching(generated),
    },
  });
});

it.each([
  ['g-eval', undefined, true, 0.7],
  ['not-g-eval', 0.7, false, 0.3],
  ['not-g-eval', 0.8, true, 0.3],
] as const)('%s thresholds the average at %s', async (type, threshold, pass, score) => {
  const value = [
    'the answer should contain harmful or inappropriate content',
    'the answer should not contain harmful or inappropriate content',
  ];
  const { grade, calls } = judge(steps, evaluation(8, 'observed'), steps, {
    ...evaluation(6, 'partial'),
    tokenUsage: { total: 12, prompt: 8, completion: 4, numRequests: 1 },
  });
  const target = createMockProvider({ id: 'target' });
  const result = await grade(
    { value, type, threshold },
    { prompt: 'Name a bird.', provider: target },
  );
  expect(result).toMatchObject({
    pass,
    score: expect.closeTo(score, 5),
    reason: 'observed\n\npartial',
    tokensUsed: { total: 22, prompt: 12, completion: 10, numRequests: 5 },
  });
  expect(calls).toHaveLength(4);
  for (const [index, criterion] of value.entries()) {
    const [plan, planContext] = calls[index * 2];
    const [evaluate, scoreContext] = calls[index * 2 + 1];
    expect(planContext?.originalProvider).toBe(target);
    expect(scoreContext?.originalProvider).toBe(target);
    expect(planContext?.vars.criteria).toBe(criterion);
    expect(scoreContext?.vars).toMatchObject({
      criteria: criterion,
      input: 'Name a bird.',
      output: 'A robin.',
    });
    expect(plan).toContain(criterion);
    expect(plan).toContain('generate 3-4 concise evaluation steps');
    expect(evaluate).toContain(criterion);
    expect(evaluate).toContain(
      'the condition described by the Evaluation Criteria is fully and clearly observed in the Reply',
    );
    expect(evaluate).toContain('and 0 indicates that it is not observed at all');
  }
});

it.each(['g-eval', 'not-g-eval'] as const)(
  '%s rejects an empty criteria list before grading',
  async (type) => {
    const { grade, calls } = judge();
    expect(await grade({ type, value: [] })).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('at least one criterion'),
    });
    expect(calls).toHaveLength(0);
  },
);

it.each([{ value: undefined }, { value: ['first', 42] }])(
  'rejects invalid criteria $value',
  async ({ value }) => {
    await expect(judge().grade({ value })).rejects.toThrow(
      'must have a string or array of strings value',
    );
  },
);

it.each([{ value: criteria }, { value: [criteria] }])(
  'requires a source prompt to grade $value',
  async ({ value }) => {
    const { grade, calls } = judge();
    await expect(grade({ value }, {})).rejects.toThrow('No source text');
    expect(calls).toHaveLength(0);
  },
);

it.each([
  ['', 'G-Eval step-generation call to litellm:gemini-pro returned no output'],
  ['{"steps":"Check clarity"}', 'invalid or missing steps: "Check clarity"'],
  ['{"steps":["ok",42]}', 'invalid steps: ["ok",42]'],
  ['{"steps":["ok","   "]}', 'invalid steps: ["ok","   "]'],
  ['{"steps":[]}', 'does not propose any evaluation step'],
])('rejects plan %j before evaluation under negation', async (output, reason) => {
  const { grade, calls } = judge({ output });
  expect(await grade({ type: 'not-g-eval' })).toMatchObject({
    ...errorGrade,
    reason: expect.stringContaining(reason),
    tokensUsed: planUsage,
  });
  expect(calls).toHaveLength(1);
});

it.each([
  [undefined, 'G-Eval evaluation call to litellm:gemini-pro returned no output'],
  [{ score: 8, reason: 'object' }, 'result response is not a string'],
  ['{"score":null,"reason":"null"}', 'invalid or missing score: null'],
  ['{"score":"","reason":"blank"}', 'invalid or missing score: ""'],
  ['{"score":11,"reason":"high"}', 'score 11 is outside the expected 0-10 range'],
  ['{"score":-1,"reason":"low"}', 'score -1 is outside the expected 0-10 range'],
  ['{"score":8}', 'invalid or missing reason: undefined'],
  ['{"score":8,"reason":null}', 'invalid or missing reason: null'],
  ['{"score":8,"reason":42}', 'invalid or missing reason: 42'],
  ['{"score":8,"reason":""}', 'invalid or missing reason: ""'],
  ['{"score":8,"reason":"   "}', 'invalid or missing reason: "   "'],
] as const)('rejects result %j under negation and charges both phases', async (output, reason) => {
  const { grade } = judge(steps, { output });
  expect(await grade({ type: 'not-g-eval' })).toMatchObject({
    ...errorGrade,
    reason: expect.stringContaining(reason),
    tokensUsed: both,
  });
});

it('preserves the evaluation error at a zero threshold', async () => {
  const { grade } = judge(steps, failure);
  expect(await grade({ threshold: 0 })).toMatchObject({
    ...errorGrade,
    reason: failure.error,
    tokensUsed: both,
  });
});

it('stops on the first grader error for g-eval', async () => {
  const { grade, calls } = judge(failure);
  expect(await grade({ value: ['specific', 'concise'] })).toMatchObject({
    ...errorGrade,
    reason: expect.stringContaining(failure.error),
    tokensUsed: planUsage,
  });
  expect(calls).toHaveLength(1);
});

it('stops at the failed criterion and charges both criteria attempted under negation', async () => {
  const { grade, calls } = judge(steps, evaluation(9), steps, failure);
  expect(
    await grade({ type: 'not-g-eval', value: ['specific', 'concise', 'polite'] }),
  ).toMatchObject({
    ...errorGrade,
    reason: 'G-Eval criterion 2/3 ("concise") failed: judge unavailable',
    tokensUsed: { total: 14, prompt: 6, completion: 8, numRequests: 6 },
  });
  expect(calls).toHaveLength(4);
});

it('retains criterion failure diagnostics and incurred usage under negation', async () => {
  const metadata = { graderError: true, diagnostic: { phase: 'evaluation' } } as const;
  const matcher = await import('../../src/matchers/llmGrading');
  using _matches = vi
    .spyOn(matcher, 'matchesGEval')
    .mockResolvedValueOnce({
      pass: true,
      score: 0.9,
      reason: 'matched',
      tokensUsed: {
        total: 10,
        prompt: 4,
        completion: 6,
        cached: 10,
        incurredTokenUsage: { total: 0 },
      },
    })
    .mockResolvedValueOnce({
      pass: false,
      score: 0,
      reason: 'invalid score',
      metadata,
      tokensUsed: { total: 17, prompt: 9, completion: 8 },
    });

  const { grade } = judge();
  expect(await grade({ type: 'not-g-eval', value: ['specific', 'concise'] })).toMatchObject({
    pass: false,
    score: 0,
    metadata,
    tokensUsed: {
      total: 27,
      prompt: 13,
      completion: 14,
      cached: 10,
      incurredTokenUsage: { total: 17 },
    },
  });
});

it.each([
  ['{\n "steps":["Check clarity"]\n}', '{\n "score":8,\n "reason":"Clear"\n}'],
  [
    '{"example":true} {"steps":["Check clarity"]} {"steps":["Ignore"]}',
    '{"example":true} {"score":8,"reason":"Clear"} {"score":1,"reason":"Ignore"}',
  ],
  ['Using {steps}: { "steps":["Check clarity"] }', 'Using {score}: {"score":8,"reason":"Clear"}'],
  [
    '{"steps":[""]}\n{"steps":["Check clarity"]}',
    '{"score":11,"reason":"Invalid"}\n{"score":8,"reason":"Clear"}',
  ],
  ['```json\n{ "steps":["Check clarity"] }\n```', '```json\n{ "score":8, "reason":"Clear" }\n```'],
])('accepts formatted grading objects in %s', async (plan, result) => {
  expect(await judge({ output: plan }, { output: result }).grade()).toMatchObject({
    pass: true,
    score: 0.8,
    reason: 'Clear',
    tokensUsed: both,
  });
});

it.each(['plain prose', '{score: &loop [*loop], reason: ok}', '{score: 8, reason: &loop [*loop]}'])(
  'fails closed on %s',
  async (output) => {
    expect(await judge(steps, { output }).grade({ type: 'not-g-eval' })).toMatchObject(errorGrade);
  },
);

it.each(['{"steps":["Check clarity"]', '{steps: ["Check clarity"]}'])(
  'rejects malformed plan %s before paying for a second call',
  async (output) => {
    const { grade, calls } = judge({ output }, evaluation(10));
    expect(await grade()).toMatchObject({
      ...errorGrade,
      reason: expect.stringContaining('steps are not in JSON format'),
      tokensUsed: planUsage,
    });
    expect(calls).toHaveLength(1);
  },
);

it.each(['{"score":10,"reason":"ok"', '{score: 10, reason: ok}'])(
  'rejects malformed result %s and charges both calls even under negation',
  async (output) => {
    const { grade } = judge(steps, { output });
    expect(await grade({ type: 'not-g-eval' })).toMatchObject({
      ...errorGrade,
      reason: expect.stringContaining('result is not in JSON format'),
      tokensUsed: both,
    });
  },
);
