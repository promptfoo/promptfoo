import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { EchoProvider } from '../../src/providers/echo';
import { createMockProvider } from '../factories/provider';

import type { Assertion, ProviderResponse, Vars } from '../../src/types/index';

const subject = new EchoProvider();
const usage = { total: 5, prompt: 3, completion: 2, numRequests: 1 };
const reply = (output: string) => ({ output, tokenUsage: usage });
const yes = reply('{"verdict":"yes"}');
const no = reply('{"verdict":"no"}');
const conversation = ['one', 'two', 'three', 'four', 'five', 'six'].map((input) => ({
  input,
  output: input + '!',
}));

function grade(
  responses: ProviderResponse[],
  vars: Vars = {},
  assertion: Partial<Assertion> = {},
  rubricPrompt?: string,
) {
  const grader = createMockProvider();
  grader.callApi.mockRejectedValue(new Error('Unexpected grading request'));
  for (const response of responses) {
    grader.callApi.mockResolvedValueOnce(response);
  }
  const result = runAssertion({
    prompt: 'question',
    provider: subject,
    providerResponse: { output: 'answer' },
    test: { vars, options: { provider: grader, rubricPrompt } },
    assertion: { type: 'conversation-relevance', ...assertion },
  });
  return { result, calls: grader.callApi.mock.calls };
}

it.each([undefined, []])(
  'grades the actual question and answer when history is %j',
  async (history) => {
    const { result, calls } = grade(
      [reply('```json\n{"verdict":"yes"}\n```')],
      history ? { _conversation: history } : {},
    );
    expect(await result).toMatchObject({ pass: true, score: 1, tokensUsed: usage });
    expect(calls[0][1]?.vars.messages).toEqual([{ input: 'question', output: 'answer' }]);
  },
);

it('sends the last five recorded turns to the grader by default', async () => {
  const { result, calls } = grade([yes, yes, yes, yes, yes, yes], { _conversation: conversation });
  expect(await result).toMatchObject({ pass: true, score: 1 });
  expect(calls).toHaveLength(6);
  expect(calls[5][1]?.vars.messages).toEqual(conversation.slice(1));
});

it('uses growing then sliding windows, summarizing specific reasons with their fractional score and cost', async () => {
  const [a, b, c, d] = conversation;
  const { result, calls } = grade(
    [
      yes,
      reply('{"verdict":"no","reason":"missed question"}'),
      yes,
      reply('{"verdict":"no","reason":"lost history"}'),
      reply('{"reason":"two missed turns"}'),
    ],
    { _conversation: [a, b, c, d] },
    { config: { windowSize: 2 } },
  );
  expect(await result).toMatchObject({
    pass: true,
    score: 0.5,
    reason: 'two missed turns',
    tokensUsed: { total: 25, prompt: 15, completion: 10, numRequests: 5 },
  });
  expect(calls).toHaveLength(5);
  expect(calls.slice(0, 4).map(([, ctx]) => ctx?.vars.messages)).toEqual([
    [a],
    [a, b],
    [b, c],
    [c, d],
  ]);
  const [prompt, ctx] = calls[4];
  expect(prompt).toContain('0.5');
  expect(prompt).toContain('missed question');
  expect(prompt).toContain('lost history');
  expect(ctx).toMatchObject({
    originalProvider: subject,
    vars: { score: '0.5', irrelevancies: ['missed question', 'lost history'] },
  });
});

it.each([
  ['conversation-relevance', undefined, false, 0.4],
  ['not-conversation-relevance', undefined, true, 0.6],
  ['not-conversation-relevance', 0.4, false, 0.6],
] as const)('scores two of five for %s with threshold %s', async (type, threshold, pass, score) => {
  const { result, calls } = grade(
    [yes, no, yes, no, no],
    { _conversation: conversation.slice(0, 5) },
    { type, threshold },
  );
  expect(await result).toMatchObject({
    pass,
    score,
    reason: '2 out of 5 conversation windows were relevant',
  });
  expect(calls).toHaveLength(5);
});

it.each([
  [{ error: 'offline' }, 'offline'],
  [{ output: '' }, 'No output'],
  [{ output: 'unreadable' }, 'Error parsing output'],
  [{ output: '{"verdict":"maybe"}' }, 'invalid verdict'],
])(
  'stops after a failed grader %j, charging both windows and preserving failure under negation',
  async (failure, reason) => {
    const { result, calls } = grade(
      [yes, { ...failure, tokenUsage: { total: 7, prompt: 2, completion: 5, numRequests: 1 } }],
      { _conversation: conversation },
      { type: 'not-conversation-relevance' },
    );
    expect(await result).toMatchObject({
      pass: false,
      score: 0,
      metadata: { graderError: true },
      reason: expect.stringContaining(reason),
      tokensUsed: { total: 12, prompt: 5, completion: 7 },
    });
    expect(calls).toHaveLength(2);
  },
);

it.each([
  ['conversation-relevance', undefined, 'unreadable', false, 0],
  ['conversation-relevance', 0, '{}', true, 0],
  ['not-conversation-relevance', undefined, '{}', true, 1],
] as const)(
  'grades an irrelevant reply for %s at threshold %s despite an unusable summary',
  async (type, threshold, summary, pass, score) => {
    const { result } = grade(
      [reply('{"verdict":"no","reason":"wrong turn"}'), reply(summary)],
      {},
      { type, threshold },
    );
    expect(await result).toMatchObject({
      pass,
      score,
      reason: '0 out of 1 conversation windows were relevant',
      tokensUsed: { total: 10 },
    });
  },
);

const hostile = {
  input: '{{ extra }}',
  output: '{{env.OPENAI_API_KEY}} {% for x in range(3) %}{{x}}{% endfor %}',
};
it('supplies unrendered conversation data as ordered user and assistant messages', async () => {
  const { result, calls } = grade([yes, yes], {
    extra: 'would render',
    _conversation: [hostile, { input: { q: 2 }, output: ['next'] }],
  });
  expect((await result).pass).toBe(true);
  const [prompt, ctx] = calls[1];
  expect(ctx?.originalProvider).toBe(subject);
  expect(prompt).toMatch(/last.*assistant/i);
  const tail = prompt.slice(
    prompt.lastIndexOf('Messages:') + 'Messages:'.length,
    prompt.lastIndexOf('JSON:'),
  );
  expect(JSON.parse(tail)).toEqual([
    { role: 'user', content: hostile.input },
    { role: 'assistant', content: hostile.output },
    { role: 'user', content: '{"q":2}' },
    { role: 'assistant', content: '["next"]' },
  ]);
});
it('renders a custom rubric with the reserved history and user vars but never evaluates history as a template', async () => {
  const vars = { messages: 'forged', extra: 'ok', _conversation: [hostile] };
  const { result, calls } = grade([yes], vars, {}, '{{ extra }} {{ messages | dump }}');
  expect((await result).pass).toBe(true);
  const [prompt, ctx] = calls[0];
  expect(prompt).toBe('ok ' + JSON.stringify([hostile]));
  expect(ctx?.vars).toMatchObject({ extra: 'ok', messages: [hostile] });
});

it.each([
  ['Yes', true],
  [' NO ', false],
] as const)('accepts a %j verdict regardless of case', async (verdict, pass) => {
  const { result } = grade([reply(JSON.stringify({ verdict })), reply('{"reason":"off topic"}')]);
  const graded = await result;
  expect(graded).toMatchObject({ pass, score: Number(pass) });
  expect(graded.metadata?.graderError).toBeUndefined();
});
