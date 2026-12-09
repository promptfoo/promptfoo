import { afterEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { matchesClosedQa, matchesFactuality } from '../../src/matchers/llmGrading';
import { DefaultGradingProvider } from '../../src/providers/openai/defaults';
import { createMockProvider } from '../factories/provider';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('sends escaped input, criteria and completion in the default JSON messages and reads the final verdict', async () => {
  const input = 'Question "nested" \\ example';
  const criteria = 'Criterion \\"quoted\\"';
  const output = 'Answer with "quotes"\nand a \\ path';
  const grader = vi
    .spyOn(DefaultGradingProvider, 'callApi')
    .mockResolvedValue({ output: 'N is unlikely\nY  ' });
  const result = await matchesClosedQa(input, criteria, output, {});
  expect(result).toMatchObject({
    pass: true,
    score: 1,
    reason: expect.stringContaining('N is unlikely'),
  });
  const messages: Array<{ content: string }> = JSON.parse(grader.mock.calls[0][0]);
  const rendered = messages.map((m) => m.content).join('\n');
  for (const value of [input, criteria, output]) {
    expect(rendered).toContain(value);
  }
});

it.each([
  ['factuality', 'ideal', '(A) OK', { pass: true }],
  [
    'model-graded-closedqa',
    'criteria',
    'Reason\nN  ',
    { pass: false, reason: expect.stringContaining('does not meet the criterion') },
  ],
] as const)(
  'renders %s rubric with reserved values and forwards the same variables to the grader',
  async (type, field, verdict, expected) => {
    vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
    const provider = createMockProvider({ response: { output: verdict } });
    const rubricPrompt = '{{ input }} / {{ ' + field + ' }} / {{ completion }} / {{ extra }}';
    const vars = { input: 'shadow', [field]: 'shadow', completion: 'shadow', extra: 'details' };
    const grade = await runAssertion({
      assertion: { type, value: 'reference' },
      prompt: 'question {{literal}}',
      providerResponse: { output: '{"answer":"Paris"}' },
      test: { vars, options: { provider, rubricPrompt } },
    });
    expect(grade).toMatchObject(expected);
    expect(grade.metadata?.graderError).not.toBe(true);
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(prompt).toBe('question {{literal}} / reference / {"answer":"Paris"} / details');
    expect(context?.vars).toMatchObject({
      input: 'question {{literal}}',
      [field]: 'reference',
      completion: { answer: 'Paris' },
      extra: 'details',
    });
  },
);

it('treats a missing closed-QA verdict as a grader failure even for a negated assertion', async () => {
  const provider = createMockProvider({ response: { output: undefined } });
  const grade = await runAssertion({
    assertion: { type: 'not-model-graded-closedqa', value: 'criterion' },
    prompt: 'question',
    providerResponse: { output: 'answer' },
    test: { options: { provider } },
  });
  expect(grade).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
});

it('rejects an absent question or a non-string criterion before calling the grader', async () => {
  const provider = createMockProvider();
  const base = { providerResponse: { output: 'answer' }, test: { options: { provider } } };
  const type = 'model-graded-closedqa' as const;
  await expect(
    runAssertion({ ...base, prompt: '', assertion: { type, value: 'criterion' } }),
  ).rejects.toThrow(/must have a prompt/);
  await expect(
    runAssertion({
      ...base,
      prompt: 'question',
      assertion: { type, value: { criterion: 'wrong' } },
    }),
  ).rejects.toThrow(/must have a string value/);
  expect(provider.callApi).not.toHaveBeenCalled();
});

it.each([matchesFactuality, matchesClosedQa])(
  'propagates a thrown transport error from %s',
  async (match) => {
    const error = new Error('transport failed');
    const provider = createMockProvider({
      callApi: async () => {
        throw error;
      },
    });
    await expect(match('question', 'criterion', 'answer', { provider })).rejects.toBe(error);
  },
);
