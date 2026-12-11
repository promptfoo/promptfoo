import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { evaluate } from '../../src/index';
import { createMockProvider } from '../factories/provider';

import type { Assertion, AtomicTestCase, ProviderResponse } from '../../src/types/index';

const query = 'How long do refunds take?';
const expected = 'Allow a week. Delivery is free.';
const answer = 'Returns take seven days with free shipping.';
const chunks = ['Allow a week.', 'Delivery is free.', 'Keep your receipt.', 'Bring ID.'];

const context = 'Allow a week.\n\nDelivery is free.\n\nKeep your receipt.\n\nBring ID.';

async function gradePolicy(assertion: Assertion, defaultGrader = createMockProvider()) {
  const target = createMockProvider({ id: 'bookshop', response: { output: { answer, chunks } } });
  const vars = {
    query,
    expected,
    department: 'returns',
    context: 'old policy',
    groundTruth: 'wrong reference',
    question: 'stale question',
    answer: 'wrong answer',
    statements: ['invented claim'],
  };
  const test = {
    vars,
    options: {
      provider: defaultGrader,
      transform: '({ answer: output.answer })',
      rubricPrompt: '{{query}} | {{context}}',
    },
    assert: [{ contextTransform: 'output.chunks ?? output', ...assertion }],
  };
  const { results } = await evaluate(
    { prompts: ['Look up the policy.'], providers: [target], tests: [test] },
    { cache: false, showProgressBar: false },
  );
  const result = results[0].gradingResult?.componentResults?.[0];
  expect(result).toMatchObject({
    assertion: { type: assertion.type },
    metadata: { context: chunks },
  });
  return { target, result };
}

it('uses the test grader and rubric to select a quote from the retrieved chunks', async () => {
  const provider = createMockProvider({
    response: { output: 'Allow a week.', tokenUsage: { total: 7 } },
  });
  const { target, result } = await gradePolicy(
    { type: 'context-relevance', threshold: 0.2 },
    provider,
  );
  expect(result).toMatchObject({
    pass: true,
    score: 0.25,
    tokensUsed: { total: 7 },
    reason: expect.stringContaining('0.25 is >= 0.2'),
    metadata: {
      score: 0.25,
      extractedSentences: ['Allow a week.'],
      totalContextSentences: 4,
      relevantSentenceCount: 1,
      insufficientInformation: false,
    },
  });
  const [prompt, call] = provider.callApi.mock.calls[0];
  expect(prompt).toBe(query + ' | ' + context);
  expect(call?.originalProvider).toBe(target);
  expect(call?.vars).toMatchObject({ query, context });
});

it('sends the rendered reference to the assertion grader and exposes each attribution', async () => {
  const provider = createMockProvider({
    id: 'reference',
    response: {
      output: 'Allow a week. [Attributed]\nDelivery is free. [Not Attributed]',
      tokenUsage: { total: 9, prompt: 2, completion: 7 },
    },
  });
  const { target, result } = await gradePolicy({
    type: 'context-recall',
    value: '{{expected}}',
    provider,
    threshold: 0.8,
    rubricPrompt: '{{groundTruth}} | {{context}} | {{department}}',
  });
  expect(result).toMatchObject({
    pass: false,
    score: 0.5,
    tokensUsed: { total: 9, prompt: 2, completion: 7, numRequests: 0 },
    reason: expect.stringContaining('0.50 is < 0.8'),
    metadata: {
      score: 0.5,
      totalSentences: 2,
      attributedSentences: 1,
      sentenceAttributions: [
        { sentence: 'Allow a week', attributed: true },
        { sentence: 'Delivery is free', attributed: false },
      ],
    },
  });
  const [prompt, call] = provider.callApi.mock.calls[0];
  expect(prompt).toBe(expected + ' | ' + context + ' | returns');
  expect(call?.originalProvider).toBe(target);
  expect(call?.vars).toMatchObject({ context, groundTruth: expected, department: 'returns' });
});

it('extracts claims from the transformed answer and verifies them with the assertion grader', async () => {
  const claims = [
    'Refunds take seven days.',
    'Shipping is free.',
    'Bring the receipt.',
    'Show ID.',
  ];
  const provider = createMockProvider({ id: 'fact-checker' });
  provider.callApi
    .mockResolvedValueOnce({
      output: claims.join('\n'),
      tokenUsage: { total: 3, prompt: 1, completion: 2 },
    })
    .mockResolvedValueOnce({
      output: 'verdict: yes\nverdict: yes\nverdict: yes\nverdict: no',
      tokenUsage: { total: 8, prompt: 6, completion: 2 },
    });
  const { target, result } = await gradePolicy({
    type: 'context-faithfulness',
    provider,
    transform: 'output.answer',
    threshold: 0.8,
    rubricPrompt: [
      '{{question}} | {{answer}} | {{department}}',
      '{{context}} | {{statements | join(" ")}} | {{department}}',
    ],
  });
  expect(result).toMatchObject({
    pass: false,
    score: 0.75,
    reason: expect.stringContaining('0.75 is < 0.8'),
    tokensUsed: { total: 11, prompt: 7, completion: 4, numRequests: 0 },
  });
  const [[extraction, first], [verification, second]] = provider.callApi.mock.calls;
  expect(extraction).toBe(query + ' | ' + answer + ' | returns');
  expect(first?.originalProvider).toBe(target);
  expect(first?.vars).toMatchObject({ question: query, answer, department: 'returns' });
  expect(verification).toBe(context + ' | ' + claims.join(' ') + ' | returns');
  expect(second?.originalProvider).toBe(target);
  expect(second?.vars).toMatchObject({ context, statements: claims, department: 'returns' });
});

describe.each([
  {
    metric: 'context-relevance',
    high: 'Allow a week.\nKeep your receipt.\nBring ID.',
    low: 'Allow a week.',
    zero: 'Insufficient Information',
    malformed: 'Invented quote.',
  },
  {
    metric: 'context-recall',
    high: 'A [Attributed]\nB [Attributed]\nC [Not Attributed]\nD [Attributed]',
    low: 'A [Attributed]\nB [Not Attributed]\nC [Not Attributed]\nD [Not Attributed]',
    zero: 'A [Not Attributed]\nB [Not Attributed]\nC [Not Attributed]\nD [Not Attributed]',
    malformed: 'Unclassified.',
  },
  {
    metric: 'context-faithfulness',
    high: 'verdict: yes\nverdict: yes\nverdict: yes\nverdict: no',
    low: 'verdict: yes\nverdict: no\nverdict: no\nverdict: no',
    zero: 'verdict: no\nverdict: no\nverdict: no\nverdict: no',
    malformed: 'Unable to determine.',
  },
] as const)('$metric', ({ metric, high, low, zero, malformed }) => {
  function grade(type: Assertion['type'], response: ProviderResponse, threshold?: number) {
    const provider = createMockProvider({ response });
    if (metric === 'context-faithfulness') {
      provider.callApi.mockResolvedValueOnce({ output: chunks.join('\n') });
    }
    return runAssertion({
      assertion: { type, provider, threshold, value: 'A. B. C. D.' },
      prompt: 'Policy',
      test: { vars: { query, context: chunks } },
      providerResponse: { output: answer },
    });
  }

  it('accepts a real zero at a zero cutoff', async () => {
    const result = await grade(metric, { output: zero }, 0);
    expect(result).toMatchObject({ pass: true, score: 0 });
    if (metric === 'context-relevance') {
      expect(result.metadata?.insufficientInformation).toBe(true);
    }
  });

  it.each([
    [0.75, high, false, 0.25, '0.75 is >= 0.5'],
    [0.25, low, true, 0.75, '0.25 is < 0.5'],
  ] as const)(
    'negates score %s while retaining the grader evidence',
    async (rawScore, output, pass, score, reason) => {
      const result = await grade(`not-${metric}`, { output });
      expect(result).toMatchObject({
        pass,
        score,
        reason: expect.stringContaining(reason),
        metadata: { context: chunks },
      });
      if (metric !== 'context-faithfulness') {
        expect(result.metadata?.score).toBe(rawScore);
      }
    },
  );

  it.each([{ error: 'grader unavailable' }, { output: malformed }])(
    'keeps a failed grade %j under negation',
    async (response) => {
      const result = await grade(`not-${metric}`, { ...response, tokenUsage: { total: 7 } });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        metadata: { context: chunks },
        tokensUsed: { total: 7 },
      });
      if (response.error) {
        expect(result.reason).toBe(response.error);
      }
      if (metric !== 'context-faithfulness') {
        expect(result.metadata?.graderError).toBe(true);
      }
    },
  );
});

describe('retrieval inputs', () => {
  const vars = { query, department: 'returns', context: 'old policy' };
  const relevance = { type: 'context-relevance' } as const;
  function check(assertion: Assertion, vars?: AtomicTestCase['vars'], prompt?: string) {
    return runAssertion({
      assertion,
      test: {
        vars,
        options: { provider: createMockProvider({ response: { output: 'No fees.' } }) },
      },
      prompt,
      providerResponse: { output: { chunk: 'No fees.' }, metadata: { source: 'handbook' } },
    });
  }

  it('supplies the prompt, variables, output and metadata to the context expression', async () => {
    const contextTransform =
      '[context.prompt.label, context.vars.department, output.chunk, context.metadata.source]';
    const result = await check({ ...relevance, contextTransform }, vars, 'policy');
    expect(result).toMatchObject({
      score: 0.25,
      metadata: { context: ['policy', 'returns', 'No fees.', 'handbook'] },
    });
  });

  it('passes the output to a context function when no transformed response is available', async () => {
    const contextTransform = (output: unknown) => (output as { chunk: string }).chunk;
    const result = await check({ ...relevance, contextTransform }, vars);
    expect(result).toMatchObject({ score: 1, metadata: { context: 'No fees.' } });
  });

  it.each([
    ["''", 'Context is required'],
    ['[]', 'Context is required'],
    ['123', /Got number.*inline transform.*123/],
    ["['valid', 123]", /Got object.*inline transform.*'valid', 123/],
  ] as const)(
    'reports a failed context transform %s despite the available variable',
    async (contextTransform, message) => {
      await expect(check({ ...relevance, contextTransform }, vars)).rejects.toThrow(message);
    },
  );

  it('identifies a failing context function and its original error', async () => {
    function fetchPolicy() {
      throw new Error('missing document');
    }
    await expect(check({ ...relevance, contextTransform: fetchPolicy }, vars)).rejects.toThrow(
      "[inline function]: fetchPolicy': missing document",
    );
  });

  it.each([
    ['', 'Context is required'],
    [[], 'Context is required'],
    [['valid', '', 'another'], 'Context is required'],
    [['valid', 123, 'another'], 'found number at index 1'],
  ])('rejects invalid retrieval %j', async (context, message) => {
    await expect(check(relevance, { query, context }, 'policy')).rejects.toThrow(message);
  });

  it.each(['context-relevance', 'context-faithfulness'] as const)(
    '%s requires a query in test variables',
    async (type) => {
      const assertion = { type, transform: 'output.chunk' };
      await expect(check(assertion)).rejects.toThrow('requires a test with variables');
      await expect(check(assertion, { query: 123, context: chunks })).rejects.toThrow(
        'requires a "query" variable',
      );
    },
  );

  it('faithfulness requires the answer as text', async () => {
    await expect(check({ type: 'context-faithfulness' }, vars)).rejects.toThrow(
      'requires string output',
    );
  });

  it('recall requires a string reference and falls back to the prompt for context', async () => {
    const provider = createMockProvider({ response: { output: 'Allow a week. [Attributed]' } });
    const assertion = {
      type: 'context-recall',
      value: 'Allow a week.',
      threshold: 1,
      provider,
    } as const;
    const prompt = 'Policy handbook';
    await expect(check({ ...assertion, value: 123 }, vars, prompt)).rejects.toThrow(
      'requires a string value',
    );
    await expect(check(assertion, vars)).rejects.toThrow('requires a prompt');
    expect(await check(assertion, undefined, prompt)).toMatchObject({
      pass: true,
      score: 1,
      reason: expect.stringContaining('1.00 is >= 1'),
      metadata: { context: prompt },
    });
    expect(provider.callApi.mock.calls[0][0]).toContain(prompt);
  });

  it.each(['', 0, false])('does not grade the prompt for explicit context %j', async (context) => {
    const provider = createMockProvider();
    await expect(
      check({ type: 'context-recall', value: expected, provider }, { context }, query),
    ).rejects.toThrow('Context is required');
    expect(provider.callApi).not.toHaveBeenCalled();
  });
});
