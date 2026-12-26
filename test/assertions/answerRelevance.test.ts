import { aroundEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { createCompletedResponse } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { withCompletedCache } from '../providers/openai/shared';

import type { ApiProvider, Assertion } from '../../src/types';

const query = 'How long do refunds take?';
const answer = 'Allow a week for refunds.';
const target = createMockProvider({ id: 'bookshop' });
const textUsage = { total: 5, prompt: 2, completion: 3 };
const embeddingUsage = { total: 2, prompt: 2, completion: 0 };

function grade(provider: Assertion['provider'], threshold?: number, inverse = false) {
  return runAssertion({
    assertion: { type: inverse ? 'not-answer-relevance' : 'answer-relevance', provider, threshold },
    prompt: query,
    test: {},
    providerResponse: { output: answer },
  });
}

it('compares three questions generated from the answer to the query, charging the configured graders', async () => {
  const questions = ['When will I get my money back?', 'Where is the shop?', 'When do I pay?'];
  const text = createMockProvider();
  for (const [index, output] of questions.entries()) {
    text.callApi.mockResolvedValueOnce({
      output,
      tokenUsage: { ...textUsage, numRequests: [3, undefined, 1][index] },
    });
  }
  const vectors: Record<string, number[]> = {
    [query]: [2, 0],
    [questions[0]]: [1, 0],
    [questions[1]]: [0, 1],
    [questions[2]]: [3, 4],
  };
  const embedding = createMockProvider({
    supportsEmbeddingCancellation: true,
    callEmbeddingApi: async (input: string, context?: { originalProvider?: ApiProvider }) => {
      expect(context?.originalProvider).toBe(target);
      return { embedding: vectors[input], tokenUsage: { ...embeddingUsage, numRequests: 1 } };
    },
  });
  const assertion = { type: 'answer-relevance', threshold: 0.6 } as const;
  const result = await runAssertion({
    assertion,
    provider: target,
    prompt: 'Look up the policy.',
    test: {
      vars: { query },
      options: { provider: { text, embedding }, rubricPrompt: 'Write a question for {{answer}}' },
    },
    providerResponse: { output: answer },
  });
  expect(text.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(
    Array(3).fill('Write a question for ' + answer),
  );
  expect(result).toMatchObject({
    assertion,
    pass: false,
    score: expect.closeTo(0.533333, 5),
    reason: 'Relevance 0.53 is less than threshold 0.6',
    tokensUsed: {
      total: 23,
      prompt: 14,
      completion: 9,
      cached: 0,
      numRequests: 8,
      completionDetails: expect.any(Object),
    },
    metadata: {
      averageSimilarity: expect.closeTo(0.533333, 5),
      threshold: 0.6,
      generatedQuestions: [
        { question: questions[0], similarity: 1 },
        { question: questions[1], similarity: 0 },
        { question: questions[2], similarity: 0.6 },
      ],
    },
  });
});

describe('OpenAI cache isolation', () => {
  const send = mockHttp('OPENAI_');
  aroundEach(withCompletedCache);
  it.each([
    {
      samples: 'different',
      questions: [query, 'When will I get paid back?', 'Where is the shop?'],
      score: 2 / 3,
    },
    { samples: 'identical', questions: [query, query, query], score: 1 },
  ])(
    'replays three independent $samples OpenAI samples without new requests (#11628)',
    async ({ questions, score, samples }) => {
      vi.stubEnv('OPENAI_API_KEY', 'local-key');
      const sent: string[] = [];
      send.mockImplementation(async (request) => {
        const body = await request.json();
        if (request.url.endsWith('/responses')) {
          sent.push(JSON.stringify(body.input));
          return Response.json(createCompletedResponse(questions[sent.length - 1]));
        }
        if (request.url.endsWith('/embeddings')) {
          return Response.json({
            data: [{ embedding: body.input === 'Where is the shop?' ? [0, 1] : [1, 0] }],
            usage: { total_tokens: 2, prompt_tokens: 2 },
          });
        }
        return new Response(null, { status: 400 });
      });
      const output = answer + ' ' + samples;
      const run = () =>
        runAssertion({
          assertion: { type: 'answer-relevance' },
          prompt: query,
          test: {},
          providerResponse: { output },
        });
      const expected = {
        pass: true,
        score,
        metadata: { generatedQuestions: questions.map((question) => ({ question })) },
      };
      expect(await run()).toMatchObject(expected);
      expect(sent).toHaveLength(3);
      expect(sent.every((prompt) => prompt.includes(output))).toBe(true);
      send.mockClear();
      expect(await run()).toMatchObject(expected);
      expect(send).not.toHaveBeenCalled();
    },
  );
});

it.each([
  { vector: [-1, 0], score: -1, inverted: 1, pass: false, threshold: undefined },
  { vector: [0, 1], score: 0, inverted: 1, pass: false, threshold: undefined },
  { vector: [0, 1], score: 0, inverted: 1, pass: true, threshold: 0 },
  { vector: [1, 0], score: 1, inverted: 0, pass: true, threshold: undefined },
  { vector: [3, 4], score: 0.6, inverted: 0.4, pass: true, threshold: undefined },
])(
  'uses the prompt and bounds the inverse of $score at cutoff $threshold',
  async ({ vector, score, inverted, pass, threshold }) => {
    const provider = createMockProvider({
      response: { output: 'Generated question', tokenUsage: textUsage },
      callEmbeddingApi: async (input) => ({
        embedding: input === query ? [1, 0] : vector,
        tokenUsage: embeddingUsage,
      }),
    });
    const positive = await grade(provider, threshold);
    expect(positive).toMatchObject({
      score,
      pass,
      tokensUsed: { total: 23 },
      metadata: { averageSimilarity: score, threshold: threshold ?? 0.5 },
    });
    expect(await grade(provider, threshold, true)).toEqual({
      ...positive,
      score: inverted,
      pass: !pass,
      assertion: { ...positive.assertion, type: 'not-answer-relevance' },
    });
  },
);

it('stops at the second generation error, retaining charges without inverting the failure', async () => {
  const embed = vi.fn();
  const provider = createMockProvider({ callEmbeddingApi: embed });
  provider.callApi
    .mockResolvedValueOnce({ output: 'Generated question', tokenUsage: textUsage })
    .mockResolvedValueOnce({ error: 'generator unavailable', tokenUsage: embeddingUsage });
  expect(await grade(provider, 0, true)).toMatchObject({
    pass: false,
    score: 0,
    reason: 'generator unavailable',
    metadata: { graderError: true },
    tokensUsed: { total: 7 },
  });
  expect(provider.callApi).toHaveBeenCalledTimes(2);
  expect(embed).not.toHaveBeenCalled();
});

it.each([
  { failedText: query, total: 17 },
  { failedText: 'Generated question', total: 19 },
])('reports a failed embedding of "$failedText" with usage', async ({ failedText, total }) => {
  const provider = createMockProvider({
    response: { output: 'Generated question', tokenUsage: textUsage },
    callEmbeddingApi: async (text) =>
      text === failedText
        ? { error: 'embedding unavailable', tokenUsage: embeddingUsage }
        : { embedding: [1, 0], tokenUsage: embeddingUsage },
  });
  await expect(grade(provider, 0, true)).resolves.toMatchObject({
    pass: false,
    score: 0,
    reason: 'embedding unavailable',
    metadata: { graderError: true },
    tokensUsed: { total },
  });
});

it.each([
  { input: [], question: [], total: 17 },
  { input: [1, 0], question: [NaN, 0], total: 19 },
  { input: [1, 0], question: [1], total: 19 },
  { input: [1e200], question: [1e200], total: 19 },
])(
  'rejects invalid embeddings $input and $question without inverting errors',
  async ({ input, question, total }) => {
    const provider = createMockProvider({
      response: { output: 'Generated question', tokenUsage: textUsage },
      callEmbeddingApi: async (text) => ({
        embedding: text === query ? input : question,
        tokenUsage: embeddingUsage,
      }),
    });
    const failure = {
      pass: false,
      score: 0,
      metadata: { graderError: true },
      tokensUsed: { total },
    };
    expect(await grade(provider, 0)).toMatchObject(failure);
    expect(await grade(provider, undefined, true)).toMatchObject(failure);
  },
);

it.each([
  { prompt: undefined, output: answer, message: 'must have a prompt' },
  { prompt: query, output: { answer }, message: 'must evaluate a string output' },
])('$message', async ({ prompt, output, message }) => {
  await expect(
    runAssertion({
      assertion: { type: 'answer-relevance', provider: createMockProvider() },
      prompt,
      test: { vars: { query } },
      providerResponse: { output },
    }),
  ).rejects.toThrow(message);
});
